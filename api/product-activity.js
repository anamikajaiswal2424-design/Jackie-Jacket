import { createHash } from 'node:crypto';
import { mongoDb } from '../lib/mongo.js';
import { fetchCatalog } from '../lib/catalog.js';

const FIVE_MINUTES = 5 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
let indexPromise;
const validHandle = x => typeof x === 'string' && /^[a-z0-9][a-z0-9_-]{0,139}$/i.test(x);

async function ensureViewIndexes(collection) {
  if (!indexPromise) {
    indexPromise = Promise.all([
      collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      collection.createIndex({ handle: 1, lastSeen: 1 })
    ]).catch(error => { indexPromise = undefined; throw error; });
  }
  await indexPromise;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const handle = req.body?.handle;
  const sessionId = req.body?.sessionId;
  if (!validHandle(handle) || typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(sessionId)) {
    return res.status(400).json({ error: 'Invalid product or session' });
  }
  try {
    const catalog = await fetchCatalog();
    if (!catalog.some(p => p.handle === handle)) return res.status(404).json({ error: 'Product not found' });
    const db = await mongoDb();
    const views = db.collection('product_view_sessions');
    await ensureViewIndexes(views);
    const now = new Date();
    const id = createHash('sha256').update(handle + ':' + sessionId).digest('hex');
    await views.updateOne({ _id: id }, {
      $set: { handle, lastSeen: now, expiresAt: new Date(now.getTime() + FIVE_MINUTES) }
    }, { upsert: true });
    const [activeSessions, recentPurchase] = await Promise.all([
      views.countDocuments({ handle, lastSeen: { $gte: new Date(now.getTime() - FIVE_MINUTES) } }),
      db.collection('store_orders').findOne({
        status: 'paid', 'lines.handle': handle,
        paidAt: { $gte: new Date(now.getTime() - DAY) }
      }, { projection: { paidAt: 1, _id: 0 }, sort: { paidAt: -1 } })
    ]);
    return res.status(200).json({
      activeSessions,
      windowMinutes: 5,
      recentPurchaseAt: recentPurchase?.paidAt instanceof Date ? recentPurchase.paidAt.toISOString() : null
    });
  } catch (error) {
    console.error('product-activity', error?.name || 'Error', error?.code || '');
    return res.status(503).json({
      error: 'Live activity unavailable'
    });
  }
}
