import { MongoClient } from 'mongodb';
let pending;
let receiptPending;
export async function mongoDb() {
  const url = process.env.MONGODB_URI;
  if (!url?.trim()) throw Object.assign(new Error('MongoDB verification is not configured'), {code:'MONGODB_NOT_CONFIGURED'});
  if (!pending) {
    const client = new MongoClient(url, { serverSelectionTimeoutMS: 5000, maxPoolSize: 5 });
    pending = client.connect().catch(err => { pending = undefined; throw err; });
  }
  return (await pending).db('paytm_db');
}

export function usesSeparateReceiptDatabase() {
  return process.env.PAYTM_RECEIPTS_USE_ORDER_DB !== 'true' &&
    Boolean(process.env.PAYTM_RECEIPTS_MONGODB_URI?.trim());
}

export async function receiptMongoDb() {
  if (!usesSeparateReceiptDatabase()) return mongoDb();
  const url = process.env.PAYTM_RECEIPTS_MONGODB_URI.trim();
  if (!receiptPending) {
    const client = new MongoClient(url, { serverSelectionTimeoutMS: 5000, maxPoolSize: 5 });
    receiptPending = client.connect().catch(error => { receiptPending = undefined; throw error; });
  }
  return (await receiptPending).db('paytm_db');
}
