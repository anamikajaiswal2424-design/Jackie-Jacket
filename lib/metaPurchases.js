import { createHash } from 'node:crypto';
import { checkoutOrderCollection, settleCheckoutPayment } from './checkoutPayments.js';
import { mongoDb, usesSeparateReceiptDatabase } from './mongo.js';
import {
  checkMongoPayment,
  markMetaPurchaseDeliveryUnknown,
  markMetaPurchaseFailed,
  markMetaPurchaseProcessing,
  markMetaPurchaseSent,
  mirrorAcceptedReceipt,
  PROVIDER_PAYMENT_TIME_FIELDS,
  transactionsCollection,
} from './paymentDatabase.js';

const minute = 60_000;
const day = 24 * 60 * minute;
const dispatchLeaseMs = 2 * minute;
const terminalStates = ['sent', 'expired', 'delivery_unknown'];
const retentionDays = 7;
const legacyRetentionDays = 2;
const indexes = new Map();

class MetaPurchaseRejected extends Error {}

function definiteRejection(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

async function purchaseOrders(legacy = false) {
  return (await mongoDb()).collection(legacy ? 'meta_purchase_orders' : 'jackie_meta_purchase_orders');
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function metaPurchaseConfigured(env = process.env) {
  return Boolean(
    String(env.META_CAPI_ACCESS_TOKEN || '').trim()
    && /^\d{5,30}$/.test(String(env.META_PIXEL_ID || '').trim())
  );
}

function cookieValues(header) {
  const result = {};
  for (const part of String(header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    result[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return result;
}

export function confirmationUrl(req) {
  const productionHost = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const configured = process.env.PUBLIC_BASE_URL?.trim() || (productionHost ? `https://${productionHost}` : '');
  const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const base = configured || (forwardedHost ? `https://${forwardedHost}` : '');
  if (!base) throw new Error('PUBLIC_BASE_URL is required for Meta Purchase reporting');
  const parsed = new URL(base);
  if (parsed.protocol !== 'https:' && !['localhost','127.0.0.1'].includes(parsed.hostname)) {
    throw new Error('PUBLIC_BASE_URL must use HTTPS');
  }
  return new URL('/PaymentConfirmation', parsed).href;
}

export async function recordPurchaseOrder(orderId, amount, req) {
  if (!metaPurchaseConfigured() || process.env.VERCEL_ENV === 'preview') return;

  const cookies = cookieValues(req.headers.cookie);
  const userData = {};
  for (const key of ['fbc','fbp']) {
    const value = cookies[`_${key}`];
    if (value && /^fb\.\d+\.\d+\.[\w-]{1,512}$/.test(value)) userData[key] = value;
  }

  const address = req.body?.address || {};
  const email = String(address.email || req.body?.email || '').trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) userData.em = [hash(email)];
  const phone = String(address.phone || req.body?.phone || '').replace(/\D/g, '');
  if (phone.length === 10) userData.ph = [hash(`91${phone}`)];
  else if (/^91\d{10}$/.test(phone)) userData.ph = [hash(phone)];
  const ip = String(req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (ip) userData.client_ip_address = ip;
  if (req.headers['user-agent']) userData.client_user_agent = String(req.headers['user-agent']).slice(0, 500);

  const now = new Date();
  await (await purchaseOrders()).insertOne({
    _id: orderId,
    amount,
    state: 'pending',
    attemptCount: 0,
    userData,
    sourceUrl: confirmationUrl(req),
    createdAt: now,
    nextCheckAt: now,
    expiresAt: new Date(now.getTime() + retentionDays * day),
    retentionVersion: 2,
  });
}

async function sendPurchase(order, eventTime, token, fetchImpl = fetch) {
  const pixelId = String(process.env.META_PIXEL_ID || '').trim();
  if (!/^\d{5,30}$/.test(pixelId)) throw new MetaPurchaseRejected('META_PIXEL_ID is not configured');
  const apiVersion = /^v\d+\.\d+$/.test(process.env.META_GRAPH_API_VERSION || '')
    ? process.env.META_GRAPH_API_VERSION
    : 'v25.0';
  const response = await fetchImpl(`https://graph.facebook.com/${apiVersion}/${pixelId}/events`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: [{
      event_name: 'Purchase',
      event_id: order._id,
      event_time: eventTime,
      action_source: 'website',
      event_source_url: order.sourceUrl,
      user_data: order.userData,
      custom_data: { currency: 'INR', value: order.amount, order_id: order._id },
    }] }),
    signal: AbortSignal.timeout(5_000),
  });
  const result = await response.json();
  if (response.ok && result?.events_received === 1) return pixelId;
  if (result?.events_received === 0 || (definiteRejection(response.status) && result?.error && result.events_received == null)) {
    throw new MetaPurchaseRejected(`Meta Purchase rejected (HTTP ${response.status}, code ${result.error?.code ?? 'unknown'})`);
  }
  throw new Error('Meta response did not confirm delivery');
}

async function migrateLegacyRetention(orders, scope) {
  const legacyCreatedAt = {
    $cond: [
      { $eq: [{ $type: '$createdAt' }, 'date'] },
      '$createdAt',
      { $cond: [
        { $eq: [{ $type: '$expiresAt' }, 'date'] },
        { $subtract: ['$expiresAt', legacyRetentionDays * day] },
        '$$NOW',
      ] },
    ],
  };
  await orders.updateMany(
    { ...scope, retentionVersion: { $ne: 2 } },
    [{ $set: {
      createdAt: legacyCreatedAt,
      expiresAt: { $add: [legacyCreatedAt, retentionDays * day] },
      retentionVersion: 2,
      state: { $ifNull: ['$state', { $cond: [{ $eq: [{ $type: '$sentAt' }, 'date'] }, 'sent', 'pending'] }] },
    } }]
  );
}

async function backfillSentPurchaseStates(orders, transactions, verifyCheckout, now, scope, deadline) {
  const sentOrders = await orders.find({
    ...scope,
    sentAt: { $gte: new Date(+now - day), $lte: now },
    checkoutStatusBackfilledAt: { $exists: false },
  }).sort({ sentAt: -1 }).limit(25).toArray();
  let backfilled = 0;
  for (const order of sentOrders) {
    if (Date.now() >= deadline) break;
    const payment = await verifyCheckout(order);
    if (payment.status !== 'success') continue;
    if (!storedAcceptance(payment.metaPurchase, now)) {
      const result = await markMetaPurchaseSent(payment.transactionId, {
        eventId: order._id,
        amount: order.amount,
        eventTime: order.eventTime || payment.eventTime,
        acceptedAt: order.sentAt,
        pixelId: order.sentToPixelId,
      }, transactions);
      if (!result.matchedCount) continue;
    }
    await orders.updateOne(
      { _id: order._id, checkoutStatusBackfilledAt: { $exists: false } },
      { $set: { checkoutStatusBackfilledAt: now, transactionStatusBackfilledAt: now } }
    );
    backfilled++;
  }
  return backfilled;
}

async function finishOrder(orders, lease, acceptedAt, deduplicated = false, pixelId) {
  return orders.updateOne(lease, {
    $set: { state: 'sent', sentAt: acceptedAt, ...(pixelId ? { sentToPixelId: pixelId } : {}), ...(deduplicated ? { deduplicatedAt: new Date() } : {}) },
    $unset: { nextCheckAt: '', userData: '', lastError: '', failedAt: '' },
  });
}

function providerDateExpression(field) {
  const value = `$${field}`;
  return { $let: {
    vars: { numeric: { $convert: { input: value, to: 'double', onError: null, onNull: null } } },
    in: { $let: {
      vars: { parsed: { $convert: {
        input: { $cond: [
          { $gt: ['$$numeric', 0] },
          { $cond: [{ $gte: ['$$numeric', 10_000_000_000] }, '$$numeric', { $multiply: ['$$numeric', 1_000] }] },
          value,
        ] },
        to: 'date', onError: null, onNull: null,
      } } },
      in: { $cond: [{ $gt: ['$$parsed', new Date(0)] }, '$$parsed', null] },
    } },
  } };
}

async function recentPaidReferences(transactions, now) {
  const receipts = await transactions.aggregate([
    { $match: { status: /^SUCCESS$/i, 'metaPurchase.state': { $nin: ['sent', 'delivery_unknown'] },
      'metaPurchase.sentAt': null, 'metaPurchase.lastAcceptedAt': null } },
    { $project: {
      ref: { $cond: [{ $eq: [{ $ifNull: ['$comment', ''] }, ''] }, '$remark', '$comment'] },
      paymentTime: { $ifNull: [...PROVIDER_PAYMENT_TIME_FIELDS.map(providerDateExpression), null] },
    } },
    { $match: { ref: /^\d{5}$/, paymentTime: { $gte: new Date(+now - day), $lte: now } } },
    { $group: { _id: '$ref', paymentTime: { $min: '$paymentTime' } } },
    { $sort: { paymentTime: 1, _id: 1 } },
    { $limit: 500 },
  ], { maxTimeMS: 2000 }).toArray();
  return receipts.map(receipt => receipt._id);
}

function storedAcceptance(purchase, fallback) {
  return purchase?.lastAcceptedAt || purchase?.sentAt || (purchase?.state === 'sent' ? fallback : null);
}

function deliveryIsUnknown(purchase) {
  if (['processing', 'delivery_unknown'].includes(purchase?.state)) return true;
  if (purchase?.state !== 'failed' || purchase.rejectionConfirmed === true) return false;
  const status = /^Meta Purchase rejected \(HTTP (\d{3}), code (?:\d+|unknown)\)$/.exec(purchase.lastError || '')?.[1];
  return !definiteRejection(Number(status)) && purchase.lastError !== 'META_PIXEL_ID is not configured';
}

async function holdPurchase(orders, transactions, lease, transactionId, now) {
  const error = 'Meta delivery could not be confirmed. Review before replaying.';
  await orders.updateOne(lease, {
    $set: { state: 'delivery_unknown', lastError: error, failedAt: now },
    $unset: { nextCheckAt: '' },
  });
  await markMetaPurchaseDeliveryUnknown(transactionId, { eventId: lease._id, error, failedAt: now }, transactions);
}

export async function reportPendingPurchases(token, options = {}) {
  const scope = options.legacySourceUrl ? { sourceUrl: options.legacySourceUrl } : {};
  const orders = options.orders || await purchaseOrders(Boolean(options.legacySourceUrl));
  const otherQueue = options.otherQueue || (options.orders ? null : await purchaseOrders(!options.legacySourceUrl));
  const transactions = options.transactions || await transactionsCollection();
  const fetchImpl = options.fetch || fetch;
  const nowProvider = options.now || (() => new Date());
  const loadCheckouts = options.loadCheckouts || checkoutOrderCollection;
  const checkReceipt = options.checkReceipt || checkMongoPayment;
  const deadline = Date.now() + (options.timeLimitMs ?? 20_000);

  async function verifyCheckout(order) {
    const checkouts = await loadCheckouts();
    const checkout = await checkouts.findOne({ txnid: order._id, amount: order.amount, status: { $in: ['pending', 'paid'] } });
    if (!checkout) return { status: 'pending' };
    return settleCheckoutPayment(checkout, {
      check: (txnid, amount, _, createdAt) => checkReceipt(txnid, amount, transactions, createdAt),
      loadOrders: () => checkouts,
      now: nowProvider,
    });
  }

  async function reuseAcceptance(order, lease, payment, now) {
    const received = storedAcceptance(payment.metaPurchase, now);
    if (received) {
      await finishOrder(orders, lease, received, true, payment.metaPurchase.destinationPixelId);
      return true;
    }
    const previous = await otherQueue?.findOne({
      _id: order._id, amount: order.amount, sourceUrl: order.sourceUrl, sentAt: { $type: 'date' },
    }, { projection: { sentAt: 1, sentToPixelId: 1 } });
    if (!previous?.sentAt) return false;
    await finishOrder(orders, lease, previous.sentAt, true, previous.sentToPixelId);
    return true;
  }

  if (options.ensureIndexes !== false) {
    const name = orders.collectionName;
    if (!indexes.has(name)) {
      indexes.set(name, orders.createIndexes([
        { key: { nextCheckAt: 1 } },
        { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
      ]).catch(error => { indexes.delete(name); throw error; }));
    }
    await indexes.get(name);
  }

  let backfilled = 0;
  if (options.runMaintenance !== false) {
    await migrateLegacyRetention(orders, scope);
    backfilled = await backfillSentPurchaseStates(orders, transactions, verifyCheckout, nowProvider(), scope, Math.min(deadline, Date.now() + 3_000));
  }

  if (options.runMaintenance !== false && usesSeparateReceiptDatabase()) {
    const receipts = (await mongoDb()).collection('transactions');
    const accepted = await orders.find({
      ...scope, state: 'sent', sentToPixelId: process.env.META_PIXEL_ID?.trim(),
      transactionId: { $exists: true }, receiptMirroredAt: { $exists: false },
    }).limit(5).toArray();
    await Promise.all(accepted.map(async order => {
      try {
        if (await mirrorAcceptedReceipt(order, transactions, receipts)) {
          await orders.updateOne({ _id: order._id }, { $set: { receiptMirroredAt: nowProvider() } });
        }
      } catch (error) {
        console.warn('Jackie receipt mirror pending', error.name, error.code || '');
      }
    }));
  }

  const maximumOrders = options.maxOrders ?? 100;
  const summary = { sent: 0, deduplicated: 0, pending: 0, failed: 0, backfilled, recentAttempted: 0, deliveryUnknown: 0, expired: 0 };
  let references = [];
  if ((options.prioritizeRecentPaid ?? options.runMaintenance !== false) && typeof transactions.aggregate === 'function') {
    try {
      references = await recentPaidReferences(transactions, nowProvider());
    } catch (error) {
      console.warn('Purchase receipt prioritization unavailable', error.name);
    }
  }
  let processed = 0;

  while (Date.now() < deadline && processed < maximumOrders) {
    const now = nowProvider();
    const leaseUntil = new Date(+now + dispatchLeaseMs);
    const due = { nextCheckAt: { $lte: now } };
    const selection = references.length
      ? { _id: { $in: references }, $or: [due, { state: 'pending' }] }
      : due;
    const order = await orders.findOneAndUpdate(
      { ...scope, ...selection, state: { $nin: terminalStates }, sentAt: null, expiresAt: { $gt: now } },
      { $set: { nextCheckAt: leaseUntil, state: 'processing', lastAttemptAt: now }, $inc: { attemptCount: 1 } },
      { sort: { nextCheckAt: 1 }, returnDocument: 'after', includeResultMetadata: false }
    );
    if (!order && references.length) {
      references = [];
      continue;
    }
    if (!order) break;
    if (references.length) {
      references = references.filter(reference => reference !== order._id);
      summary.recentAttempted++;
    }
    processed++;

    const lease = { _id: order._id, nextCheckAt: leaseUntil };
    let payment;
    let dispatchStarted = false;
    try {
      payment = await verifyCheckout(order);
      if (payment.status !== 'success') {
        await orders.updateOne(lease, { $set: { state: 'pending', lastCheckedAt: now } });
        summary.pending++;
        continue;
      }

      const eventTime = order.eventTime || payment.eventTime;
      const transactionId = payment.transactionId;
      const saved = await orders.updateOne(lease, { $set: { eventTime, transactionId, lastCheckedAt: now } });
      if (!saved.matchedCount) continue;

      if (await reuseAcceptance(order, lease, payment, now)) {
        summary.deduplicated++;
        continue;
      }
      if (deliveryIsUnknown(payment.metaPurchase)) {
        const active = payment.metaPurchase.state === 'processing' &&
          +new Date(payment.metaPurchase.lastAttemptAt) > +now - dispatchLeaseMs;
        if (active) {
          await orders.updateOne(lease, { $set: { state: 'pending' } });
          summary.pending++;
        } else {
          await holdPurchase(orders, transactions, lease, transactionId, now);
          summary.deliveryUnknown++;
        }
        continue;
      }

      if (!Number.isSafeInteger(eventTime) || eventTime <= 0 || eventTime * 1_000 > +now) {
        throw new Error('Verified Paytm payment time is unavailable');
      }
      if (+now - eventTime * 1_000 > retentionDays * day) {
        await orders.updateOne(lease, {
          $set: { state: 'expired' },
          $unset: { nextCheckAt: '', userData: '' },
        });
        summary.expired++;
        continue;
      }

      const processing = await markMetaPurchaseProcessing(transactionId, {
        eventId: order._id,
        amount: order.amount,
        eventTime,
        now,
      }, transactions);
      if (!processing) {
        await orders.updateOne(lease, { $set: { state: 'pending' } });
        summary.pending++;
        continue;
      }

      dispatchStarted = true;
      const pixelId = await sendPurchase(order, eventTime, token, fetchImpl);
      const acceptedAt = nowProvider();
      const acknowledgements = await Promise.allSettled([
        markMetaPurchaseSent(transactionId, { eventId: order._id, amount: order.amount, eventTime, acceptedAt, pixelId }, transactions),
        finishOrder(orders, lease, acceptedAt, false, pixelId),
      ]);
      const recorded = acknowledgements.filter(result => result.status === 'fulfilled' && result.value.matchedCount).length;
      if (!recorded) throw new Error('Meta accepted Purchase but the acknowledgement could not be saved');
      if (recorded === 1) console.warn('Jackie Purchase acknowledgement will be repaired by reconciliation');
      summary.sent++;
    } catch (error) {
      if (dispatchStarted && !(error instanceof MetaPurchaseRejected)) {
        await holdPurchase(orders, transactions, lease, payment.transactionId, nowProvider());
        console.warn('Jackie Purchase delivery needs review', { orderId: order._id });
        summary.deliveryUnknown++;
        continue;
      }
      console.error('Purchase reporting failed', { orderId: order._id, error: error.message });
      await orders.updateOne(lease, {
        $set: { state: 'failed', lastError: String(error.message).slice(0, 500), failedAt: nowProvider() },
      });
      if (dispatchStarted && payment?.transactionId) {
        try {
          await markMetaPurchaseFailed(payment.transactionId, {
            eventId: order._id,
            error: error.message,
            failedAt: nowProvider(),
            nextRetryAt: leaseUntil,
          }, transactions);
        } catch (statusError) {
          console.error('Meta Purchase failure status could not be saved', { orderId: order._id, error: statusError.message });
        }
      }
      summary.failed++;
    }
  }
  return summary;
}
