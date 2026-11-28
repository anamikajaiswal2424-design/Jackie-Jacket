import { createHash, randomBytes } from 'node:crypto';

export const OFFER_DURATION_MS = 60 * 60 * 1000;
const OFFER_COOKIE = 'winteraura_offer';
const COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
const SESSION_RETENTION_MS = COOKIE_MAX_AGE_SECONDS * 1000;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export function offerTokenFromCookie(header = '') {
  for (const part of String(header).split(';')) {
    const [name, ...valueParts] = part.trim().split('=');
    if (name !== OFFER_COOKIE) continue;
    const value = valueParts.join('=');
    return TOKEN_PATTERN.test(value) ? value : '';
  }
  return '';
}

const tokenHash = token => createHash('sha256').update(token).digest('hex');

export function createOfferSessionRecord(token, now = new Date()) {
  const startedAt = new Date(now);
  return {
    _id: tokenHash(token),
    startedAt,
    offerEndsAt: new Date(startedAt.getTime() + OFFER_DURATION_MS),
    deleteAfter: new Date(startedAt.getTime() + SESSION_RETENTION_MS),
  };
}

export function offerSessionActive(session, now = Date.now()) {
  const end = new Date(session?.offerEndsAt).getTime();
  return Number.isFinite(end) && Number(now) < end;
}

function cookieValue(token) {
  const secure = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  return `${OFFER_COOKIE}=${token}; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

let indexesReady;
export async function ensureOfferSessionIndexes(db) {
  if (!indexesReady) {
    indexesReady = db.collection('offer_sessions')
      .createIndex({ deleteAfter: 1 }, { expireAfterSeconds: 0, name: 'expire_anonymous_offer_sessions' })
      .catch(error => { indexesReady = undefined; throw error; });
  }
  await indexesReady;
}

export async function findOfferSession(db, req) {
  const token = offerTokenFromCookie(req?.headers?.cookie);
  if (!token) return null;
  return db.collection('offer_sessions').findOne({ _id: tokenHash(token) });
}

export async function getOrCreateOfferSession(db, req, res, now = new Date()) {
  await ensureOfferSessionIndexes(db);
  let token = offerTokenFromCookie(req?.headers?.cookie);
  let session = token ? await db.collection('offer_sessions').findOne({ _id: tokenHash(token) }) : null;
  if (!session || !offerSessionActive(session, now.getTime())) {
    token = randomBytes(32).toString('hex');
    session = createOfferSessionRecord(token, now);
    await db.collection('offer_sessions').insertOne(session);
    res.setHeader('Set-Cookie', cookieValue(token));
  }
  return session;
}
