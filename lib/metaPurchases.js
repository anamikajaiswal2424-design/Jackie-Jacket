import { createHash } from 'node:crypto';
import { mongoDb, usesSeparateReceiptDatabase } from './mongo.js';
import {
  checkMongoPayment,
  markMetaPurchaseFailed,
  markMetaPurchaseProcessing,
  markMetaPurchaseSent,
  mirrorAcceptedReceipt,
  transactionsCollection,
} from './paymentDatabase.js';

const minute = 60_000;
const day = 24 * 60 * minute;
const retentionDays = 7;
const legacyRetentionDays = 2;
const indexes = new Map();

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
  if (!/^\d{5,30}$/.test(pixelId)) throw new Error('META_PIXEL_ID is not configured');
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
  if (!response.ok || result.events_received !== 1) {
    throw new Error(`Meta Purchase rejected (HTTP ${response.status}, code ${result.error?.code ?? 'unknown'})`);
  }
  return pixelId;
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

async function backfillSentPurchaseStates(orders, transactions, now, scope) {
  const sentOrders = await orders.find({
    ...scope,
    sentAt: { $exists: true },
    transactionStatusBackfilledAt: { $exists: false },
  }).limit(25).toArray();
  let backfilled = 0;
  for (const order of sentOrders) {
    const payment = await checkMongoPayment(order._id, order.amount, transactions, order.createdAt);
    if (payment.status !== 'success') continue;
    const result = await markMetaPurchaseSent(payment.transactionId, {
      eventId: order._id,
      amount: order.amount,
      eventTime: order.eventTime || payment.eventTime,
      acceptedAt: order.sentAt,
    }, transactions);
    if (!result.matchedCount) continue;
    await orders.updateOne(
      { _id: order._id, transactionStatusBackfilledAt: { $exists: false } },
      { $set: { transactionStatusBackfilledAt: now } }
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

// Prioritize recent imported receipts ahead of abandoned checkouts. The normal
// queue below also covers legacy receipt IDs and older orders.
async function recentPaidReferences(transactions, now) {
  const istOffset = 330 * minute;
  const midnight = Math.floor((now.getTime() + istOffset) / day) * day - istOffset;
  // Include yesterday so a restart just after midnight still catches late receipts.
  const { ObjectId } = await import('mongodb');
  const lowerBound = ObjectId.createFromTime(Math.floor((midnight - day) / 1000));
  const receipts = await transactions.aggregate([
    { $match: { _id: { $gte: lowerBound }, status: /^SUCCESS$/i, 'metaPurchase.state': { $ne: 'sent' } } },
    { $project: { ref: { $cond: [
      { $in: [{ $ifNull: ['$comment', ''] }, ['']] }, '$remark', '$comment'
    ] } } },
    { $match: { ref: /^\d{5}$/ } },
    { $group: { _id: '$ref' } }
  ], { maxTimeMS: 2000 }).toArray();
  return receipts.map(receipt => receipt._id);
}

export async function reportPendingPurchases(token, options = {}) {
  const scope = options.legacySourceUrl ? { sourceUrl: options.legacySourceUrl } : {};
  const orders = options.orders || await purchaseOrders(Boolean(options.legacySourceUrl));
  const transactions = options.transactions || await transactionsCollection();
  const fetchImpl = options.fetch || fetch;
  const nowProvider = options.now || (() => new Date());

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
    backfilled = await backfillSentPurchaseStates(orders, transactions, nowProvider(), scope);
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

  const deadline = Date.now() + (options.timeLimitMs ?? 20_000);
  const maximumOrders = options.maxOrders ?? 100;
  const summary = { sent: 0, deduplicated: 0, pending: 0, failed: 0, backfilled };
  let references = [];
  if (options.runMaintenance !== false && typeof transactions.aggregate === 'function') {
    try {
      references = await recentPaidReferences(transactions, nowProvider());
    } catch (error) {
      console.warn('Purchase receipt prioritization unavailable', error.name);
    }
  }
  let processed = 0;

  while (Date.now() < deadline && processed < maximumOrders) {
    const now = nowProvider();
    const leaseUntil = new Date(now.getTime() + minute);
    const order = await orders.findOneAndUpdate(
      { ...scope, nextCheckAt: { $lte: now }, expiresAt: { $gt: now }, ...(references.length ? { _id: { $in: references } } : {}) },
      { $set: { nextCheckAt: leaseUntil, state: 'processing', lastAttemptAt: now }, $inc: { attemptCount: 1 } },
      { sort: { nextCheckAt: 1 }, returnDocument: 'after', includeResultMetadata: false }
    );
    if (!order && references.length) {
      references = [];
      continue;
    }
    if (!order) break;
    processed++;

    const lease = { _id: order._id, nextCheckAt: leaseUntil };
    let payment;
    try {
      payment = await checkMongoPayment(order._id, order.amount, transactions, order.createdAt);
      if (payment.status !== 'success') {
        await orders.updateOne(lease, { $set: { state: 'pending', lastCheckedAt: now } });
        summary.pending++;
        continue;
      }

      const eventTime = order.eventTime || payment.eventTime;
      const transactionId = payment.transactionId;
      const saved = await orders.updateOne(lease, { $set: { eventTime, transactionId, lastCheckedAt: now } });
      if (!saved.matchedCount) continue;

      if (payment.metaPurchase?.state === 'sent') {
        await finishOrder(orders, lease, payment.metaPurchase.sentAt || now, true);
        summary.deduplicated++;
        continue;
      }

      const processing = await markMetaPurchaseProcessing(transactionId, {
        eventId: order._id,
        amount: order.amount,
        eventTime,
        now,
      }, transactions);
      if (!processing) {
        const current = await checkMongoPayment(order._id, order.amount, transactions, order.createdAt);
        if (current.metaPurchase?.state === 'sent') {
          await finishOrder(orders, lease, current.metaPurchase.sentAt || now, true);
          summary.deduplicated++;
          continue;
        }
        throw new Error('Verified transaction could not be reserved for Meta Purchase');
      }

      const pixelId = await sendPurchase(order, eventTime, token, fetchImpl);
      const acceptedAt = nowProvider();
      const marked = await markMetaPurchaseSent(transactionId, {
        eventId: order._id,
        amount: order.amount,
        eventTime,
        acceptedAt,
      }, transactions);
      if (!marked.matchedCount) throw new Error('Meta accepted Purchase but transaction status could not be saved');

      await finishOrder(orders, lease, acceptedAt, false, pixelId);
      summary.sent++;
    } catch (error) {
      console.error('Purchase reporting failed', { orderId: order._id, error: error.message });
      await orders.updateOne(lease, {
        $set: { state: 'failed', lastError: String(error.message).slice(0, 500), failedAt: nowProvider() },
      });
      if (payment?.transactionId) {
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
