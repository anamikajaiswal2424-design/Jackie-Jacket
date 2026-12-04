import { mongoDb, receiptMongoDb, usesSeparateReceiptDatabase } from './mongo.js';
import { paymentVerificationQuery } from './paymentVerification.js';

const checkoutWindowMs = 24 * 60 * 60 * 1_000;
export const PROVIDER_PAYMENT_TIME_FIELDS = Object.freeze([
  'paymentTime', 'paidAt', 'transactionDate', 'txnDate', 'completedAt', 'orderCompletedTime', 'orderCreatedTime',
]);

export async function transactionsCollection() {
  return (await receiptMongoDb()).collection('transactions');
}

export function providerPaymentTimeMilliseconds(receipt) {
  for (const field of PROVIDER_PAYMENT_TIME_FIELDS) {
    const value = receipt?.[field];
    let milliseconds;
    if (value instanceof Date) {
      milliseconds = value.getTime();
    } else if (typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()))) {
      const timestamp = Number(value);
      milliseconds = timestamp < 10_000_000_000 ? timestamp * 1_000 : timestamp;
    } else if (typeof value === 'string') {
      milliseconds = Date.parse(value);
    }
    if (Number.isFinite(milliseconds) && milliseconds > 0 && milliseconds <= 8_640_000_000_000_000) return milliseconds;
  }
  return undefined;
}

// EXACT SUCCESS + matching comment (remark fallback) + matching amount.
// A candidate is atomically claimed so the same receipt cannot pay two orders.
export async function checkMongoPayment(orderId, expectedAmount, collectionOverride, orderCreatedAt) {
  const { query, claimId } = paymentVerificationQuery({ orderId, expectedAmount });
  const collection = collectionOverride || await transactionsCollection();
  const candidates = await collection.find(query).limit(2).toArray();
  if (candidates.length !== 1) return { status: 'pending' };
  const paidAt = providerPaymentTimeMilliseconds(candidates[0]);
  const separateReceipts = usesSeparateReceiptDatabase();
  if (orderCreatedAt !== undefined || separateReceipts) {
    const createdAt = new Date(orderCreatedAt).getTime();
    if (!(createdAt > 0 && paidAt >= createdAt && paidAt < createdAt + checkoutWindowMs && paidAt <= Date.now())) {
      return { status: 'pending' };
    }
  }
  if (separateReceipts) {
    // Separate applications historically issued overlapping five-digit references.
    const receiptDb = await receiptMongoDb();
    const paymentWindow = {
      amount: Number(expectedAmount),
      createdAt: { $gte: new Date(paidAt - checkoutWindowMs), $lte: new Date(paidAt) },
      expiresAt: { $gt: new Date(paidAt) },
    };
    const projection = { projection: { _id: 1 } };
    const [competingCheckout, competingPurchase] = await Promise.all([
      receiptDb.collection('store_orders').findOne({ txnid: claimId, ...paymentWindow }, projection),
      receiptDb.collection('meta_purchase_orders').findOne({ _id: claimId, ...paymentWindow }, projection),
    ]);
    if (competingCheckout || competingPurchase) return { status: 'pending' };
  }
  const match = await collection.findOneAndUpdate(
    { ...query, _id: candidates[0]._id },
    [{ $set: { verifiedOrderId: claimId, verifiedAt: { $ifNull: ['$verifiedAt', '$$NOW'] } } }],
    { returnDocument: 'after', includeResultMetadata: false }
  );
  if (!match) return { status: 'pending' };
  return {
    status: 'success',
    amount: Number(expectedAmount),
    utr: String(match.utrNo || match.utr || match.bankTxnId || ''),
    transactionId: match._id,
    eventTime: paidAt === undefined ? undefined : Math.floor(paidAt / 1_000),
    paymentTime: paidAt === undefined ? undefined : new Date(paidAt),
    metaPurchase: match.metaPurchase,
  };
}

function verifiedTransactionFilter(transactionId, eventId) {
  return {
    _id: transactionId,
    status: { $regex: /^SUCCESS$/i },
    verifiedOrderId: String(eventId).trim().toLowerCase(),
  };
}

export async function markMetaPurchaseProcessing(transactionId, details, collectionOverride) {
  const collection = collectionOverride || await transactionsCollection();
  const now = details.now || new Date();
  return collection.findOneAndUpdate(
    {
      ...verifiedTransactionFilter(transactionId, details.eventId),
      'metaPurchase.state': { $nin: ['sent', 'processing', 'delivery_unknown'] },
      'metaPurchase.sentAt': null,
      'metaPurchase.lastAcceptedAt': null,
    },
    {
      $set: {
        'metaPurchase.state': 'processing',
        'metaPurchase.eventId': String(details.eventId),
        'metaPurchase.amount': Number(details.amount),
        'metaPurchase.currency': 'INR',
        'metaPurchase.source': 'server',
        'metaPurchase.eventTime': new Date(details.eventTime * 1_000),
        'metaPurchase.lastAttemptAt': now,
      },
      $inc: { 'metaPurchase.attemptCount': 1 },
      $unset: { 'metaPurchase.lastError': '', 'metaPurchase.failedAt': '', 'metaPurchase.nextRetryAt': '', 'metaPurchase.rejectionConfirmed': '' },
    },
    { returnDocument: 'after', includeResultMetadata: false }
  );
}

export async function markMetaPurchaseSent(transactionId, details, collectionOverride) {
  const collection = collectionOverride || await transactionsCollection();
  const acceptedAt = details.acceptedAt || new Date();
  return collection.updateOne(
    verifiedTransactionFilter(transactionId, details.eventId),
    {
      $set: {
        'metaPurchase.state': 'sent',
        'metaPurchase.eventId': String(details.eventId),
        'metaPurchase.amount': Number(details.amount),
        'metaPurchase.currency': 'INR',
        'metaPurchase.source': 'server',
        'metaPurchase.eventTime': new Date(details.eventTime * 1_000),
        'metaPurchase.sentAt': acceptedAt,
        'metaPurchase.lastAcceptedAt': acceptedAt,
        ...(details.pixelId ? { 'metaPurchase.destinationPixelId': details.pixelId } : {}),
      },
      $max: { 'metaPurchase.attemptCount': 1 },
      $unset: { 'metaPurchase.lastError': '', 'metaPurchase.failedAt': '', 'metaPurchase.nextRetryAt': '', 'metaPurchase.rejectionConfirmed': '' },
    }
  );
}

export async function mirrorAcceptedReceipt(order, source, target) {
  const reference = String(order._id);
  const receipt = await source.findOne({
    ...verifiedTransactionFilter(order.transactionId, reference),
    'metaPurchase.state': 'sent',
    'metaPurchase.eventId': reference,
  });
  const paidAt = providerPaymentTimeMilliseconds(receipt);
  const createdAt = new Date(order.createdAt).getTime();
  if (!(createdAt > 0 && paidAt >= createdAt && paidAt < createdAt + checkoutWindowMs && paidAt <= Date.now()) ||
      !receipt?.metaPurchase.sentAt ||
      Number(receipt.amount ?? receipt.totalAmount ?? receipt.value) !== Number(order.amount) ||
      String(receipt.comment || receipt.remark) !== reference) return false;

  // Keep the original Paytm identities and acceptance timestamp, without copying customer data.
  const fields = ['orderId','bizOrderId','comment','remark','amount','totalAmount','value',
    ...PROVIDER_PAYMENT_TIME_FIELDS,'createdAt','updatedAt','status','payMode',
    'merchantTransId','verifiedAt'];
  const details = Object.fromEntries(fields.filter(field => receipt[field] !== undefined)
    .map(field => [field, receipt[field]]));
  await target.updateOne({ _id: receipt._id, verifiedOrderId: reference }, {
    $setOnInsert: { ...details, source: 'jackie_paytm_receipt_import', importedAt: new Date() },
    $set: { verifiedOrderId: reference, metaPurchase: {
      ...receipt.metaPurchase,
      ...(order.sentToPixelId ? { destinationPixelId: order.sentToPixelId } : {}),
    } },
  }, { upsert: true });
  return true;
}

export async function markMetaPurchaseFailed(transactionId, details, collectionOverride) {
  const collection = collectionOverride || await transactionsCollection();
  return collection.updateOne(
    { ...verifiedTransactionFilter(transactionId, details.eventId), 'metaPurchase.state': { $ne: 'sent' } },
    {
      $set: {
        'metaPurchase.state': 'failed',
        'metaPurchase.lastError': String(details.error || 'Unknown Meta error').slice(0, 500),
        'metaPurchase.failedAt': details.failedAt || new Date(),
        'metaPurchase.nextRetryAt': details.nextRetryAt,
        'metaPurchase.rejectionConfirmed': true,
      },
    }
  );
}

export async function markMetaPurchaseDeliveryUnknown(transactionId, details, collectionOverride) {
  const collection = collectionOverride || await transactionsCollection();
  return collection.updateOne(
    { ...verifiedTransactionFilter(transactionId, details.eventId), 'metaPurchase.state': { $ne: 'sent' } },
    {
      $set: {
        'metaPurchase.state': 'delivery_unknown',
        'metaPurchase.lastError': String(details.error || 'Meta Purchase delivery could not be confirmed').slice(0, 500),
        'metaPurchase.failedAt': details.failedAt || new Date(),
      },
      $unset: { 'metaPurchase.nextRetryAt': '', 'metaPurchase.rejectionConfirmed': '' },
    }
  );
}

// Index creation is idempotent. Never accept ambiguous store order references.
let indexesReady;
export async function ensurePaymentIndexes(db){
  if(!indexesReady){
    indexesReady=Promise.all([
      db.collection('store_orders').createIndex({txnid:1},{unique:true,name:'unique_payment_reference'}),
      db.collection('store_orders').createIndex({'address.phone':1,createdAt:1},{name:'checkout_rate_limit'})
    ]).catch(err=>{indexesReady=undefined;throw err});
  }
  return indexesReady;
}

// Source ZIP's non-reusable 5-digit payment note reservation.
export async function reservePaymentOrderId(dbOverride) {
  const db = dbOverride || await mongoDb();
  const receiptDb = usesSeparateReceiptDatabase() ? await receiptMongoDb() : db;
  const counters = receiptDb.collection('payment_comment_counters');
  const receipts = receiptDb.collection('transactions');
  for (;;) {
    let counter;
    try {
      counter = await counters.findOneAndUpdate(
        { _id: 'five_digit_payment_comment', sequence: { $lt: 90000 } },
        { $inc: { sequence: 1 } },
        { upsert: true, returnDocument: 'after', includeResultMetadata: false }
      );
    } catch (error) {
      if (error.code === 11000) {
        const current = await counters.findOne({ _id: 'five_digit_payment_comment' });
        if (current?.sequence >= 90000) throw new Error('All unique five-digit payment comments are exhausted. Please contact support.');
        continue;
      }
      throw error;
    }
    if (!Number.isInteger(counter?.sequence) || counter.sequence < 1 || counter.sequence > 90000) {
      throw new Error('Could not allocate a unique 5-digit payment comment');
    }
    const code = String(9999 + counter.sequence);
    const exact = new RegExp('^' + code + '$');
    const exists = await receipts.findOne({ $or: [{ comment: exact }, { remark: exact }, { verifiedOrderId: code }] });
    const alreadyOrdered = await db.collection('store_orders').findOne({txnid:code});
    if (exists || alreadyOrdered) continue;
    if (receiptDb !== db && await receiptDb.collection('store_orders').findOne({txnid:code})) continue;
    return code;
  }
}
