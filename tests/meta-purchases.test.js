import test from 'node:test';
import assert from 'node:assert/strict';
import { metaPurchaseConfigured, reportPendingPurchases } from '../lib/metaPurchases.js';

process.env.META_PIXEL_ID ||= '1063264713385866';
process.env.PAYTM_RECEIPTS_USE_ORDER_DB = 'true';

test('payment checkout requires both a private Meta token and a valid Pixel ID',()=>{
  assert.equal(metaPurchaseConfigured({META_CAPI_ACCESS_TOKEN:'token',META_PIXEL_ID:'1063264713385866'}),true);
  assert.equal(metaPurchaseConfigured({META_CAPI_ACCESS_TOKEN:'',META_PIXEL_ID:'1063264713385866'}),false);
  assert.equal(metaPurchaseConfigured({META_CAPI_ACCESS_TOKEN:'token',META_PIXEL_ID:'not-a-pixel'}),false);
});

function getPath(target, path) {
  return path.split('.').reduce((current, key) => current?.[key], target);
}

const comparisons = {
  $exists: (actual, expected) => (actual !== undefined) === expected,
  $ne: (actual, expected) => actual !== expected,
  $nin: (actual, expected) => !expected.includes(actual),
  $in: (actual, expected) => expected.includes(actual),
  $lte: (actual, expected) => actual <= expected,
  $gte: (actual, expected) => actual >= expected,
  $gt: (actual, expected) => actual > expected,
  $regex: (actual, expected) => typeof actual === 'string' && expected.test(actual),
  $type: (actual, expected) => expected === 'date' && actual instanceof Date,
};

function matches(document, filter) {
  return Object.entries(filter).every(([path, expected]) => {
    if (path === '$or') return expected.some(branch => matches(document, branch));
    if (path === '$and') return expected.every(branch => matches(document, branch));
    if (path === '$expr') return Math.round(Number(document.amount) * 100) === expected.$eq[1];
    const actual = getPath(document, path);
    if (expected instanceof Date) return actual instanceof Date && +actual === +expected;
    if (expected instanceof RegExp) return typeof actual === 'string' && expected.test(actual);
    if (expected === null) return actual == null;
    if (typeof expected === 'object') {
      return Object.entries(expected).every(([operator, value]) => comparisons[operator](actual, value));
    }
    return actual === expected;
  });
}

function setPath(target,path,value){
  const parts=path.split('.'),key=parts.pop();let current=target;
  for(const part of parts)current=current[part]||={};
  current[key]=value;
}
function unsetPath(target,path){
  const parts=path.split('.'),key=parts.pop();let current=target;
  for(const part of parts){current=current?.[part];if(!current)return}
  delete current[key];
}
function applyUpdate(target,update){
  for(const [path,value] of Object.entries(update.$set||{}))setPath(target,path,value);
  for(const [path,value] of Object.entries(update.$inc||{})){
    const existing=path.split('.').reduce((current,key)=>current?.[key],target)||0;
    setPath(target,path,Number(existing)+value);
  }
  for(const [path,value] of Object.entries(update.$max||{})){
    const existing=path.split('.').reduce((current,key)=>current?.[key],target);
    if(existing===undefined||existing<value)setPath(target,path,value);
  }
  for(const path of Object.keys(update.$unset||{}))unsetPath(target,path);
}
function createTransactions(transaction,initiallyAvailable=true){
  let available=initiallyAvailable;
  return {
    transaction,
    setAvailable(value){available=value},
    find(filter){return{limit:()=>({toArray:async()=>available && matches(transaction, filter)?[structuredClone(transaction)]:[]})}},
    async findOneAndUpdate(filter,update){
      if(!available || !matches(transaction, filter))return null;
      if(Array.isArray(update)){transaction.verifiedOrderId=update[0].$set.verifiedOrderId;transaction.verifiedAt||=new Date()}
      else applyUpdate(transaction,update);
      return structuredClone(transaction);
    },
    async updateOne(filter,update){
      if(!available || !matches(transaction, filter))return{matchedCount:0,modifiedCount:0};
      applyUpdate(transaction,update);return{matchedCount:1,modifiedCount:1};
    },
  };
}
function createOrders(order){
  return {
    order,
    async findOneAndUpdate(filter,update){
      if(!matches(order, filter))return null;applyUpdate(order,update);return structuredClone(order);
    },
    async updateOne(filter,update){
      if(!matches(order, filter))return{matchedCount:0,modifiedCount:0};
      applyUpdate(order,update);return{matchedCount:1,modifiedCount:1};
    },
  };
}
function fixture(now,transactionAvailable=true,metaPurchase){
  const order={_id:'12345',amount:279,state:'pending',attemptCount:0,userData:{fbp:'fb.1.1234567890.test'},sourceUrl:'https://example.com/PaymentConfirmation',createdAt:new Date(now),nextCheckAt:new Date(now),expiresAt:new Date(now.getTime()+7*86_400_000),retentionVersion:2};
  const transaction={_id:'mongo-transaction-1',status:'SUCCESS',amount:279,comment:'12345',orderCreatedTime:new Date(now),...(metaPurchase?{metaPurchase}:{})};
  const checkout = { _id: 'checkout-1', txnid: order._id, amount: order.amount, createdAt: new Date(now), status: 'pending' };
  const checkouts = {
    async findOne(filter) { return matches(checkout, filter) ? structuredClone(checkout) : null; },
    async updateOne(filter, update) {
      if (!matches(checkout, filter)) return { matchedCount: 0 };
      applyUpdate(checkout, update);
      return { matchedCount: 1 };
    },
  };
  return { orders: createOrders(order), transactions: createTransactions(transaction, transactionAvailable), checkout, checkouts };
}
const accepted=async()=>({ok:true,status:200,json:async()=>({events_received:1})});
const options=(state,fetch)=>({orders:state.orders,transactions:state.transactions,loadCheckouts:async()=>state.checkouts,fetch,now:()=>new Date(state.now),ensureIndexes:false,runMaintenance:false,maxOrders:1});

test('Meta Purchase waits for a late receipt and then sends it once',async()=>{
  const now=new Date('2026-11-15T10:00:00.000Z');const state={...fixture(now,false),now};let calls=0;
  const fetch=async(...args)=>{
    assert.equal(state.checkout.status,'paid');
    assert.equal(state.checkout.verifiedReceiptId,state.transactions.transaction._id);
    calls++;return accepted(...args);
  };
  const waiting=await reportPendingPurchases('token',options(state,fetch));
  assert.equal(waiting.pending,1);assert.equal(calls,0);assert.equal(state.orders.order.state,'pending');
  state.transactions.setAvailable(true);state.now=new Date(now.getTime()+121_000);
  const delivered=await reportPendingPurchases('token',options(state,fetch));
  assert.equal(delivered.sent,1);assert.equal(calls,1);assert.equal(state.transactions.transaction.metaPurchase.state,'sent');assert.equal(state.orders.order.state,'sent');
});

test('a confirmed Meta rejection retries with the same event ID and payment time',async()=>{
  const now=new Date('2026-11-15T11:00:00.000Z');const state={...fixture(now),now};const payloads=[];
  const fetch=async(_url,request)=>{payloads.push(JSON.parse(request.body));return payloads.length===1?{ok:false,status:500,json:async()=>({events_received:0,error:{code:2}})}:accepted()};
  const failed=await reportPendingPurchases('token',options(state,fetch));
  assert.equal(failed.failed,1);assert.equal(state.transactions.transaction.metaPurchase.state,'failed');
  assert.equal(state.transactions.transaction.metaPurchase.rejectionConfirmed,true);
  state.now=new Date(now.getTime()+121_000);
  const retried=await reportPendingPurchases('token',options(state,fetch));
  assert.equal(retried.sent,1);assert.equal(payloads.length,2);assert.equal(payloads[0].data[0].event_id,payloads[1].data[0].event_id);assert.equal(payloads[0].data[0].event_time,payloads[1].data[0].event_time);
});

test('ambiguous 5xx enters delivery review without a second Meta request', async () => {
  const now = new Date('2026-11-15T11:15:00.000Z');
  const state = { ...fixture(now), now };
  let calls = 0;
  const opts = options(state, async () => {
    calls++;
    return { ok: false, status: 502, json: async () => ({ error: { code: 2 } }) };
  });
  const first = await reportPendingPurchases('token', opts);
  assert.equal(first.deliveryUnknown, 1);
  assert.equal(state.orders.order.state, 'delivery_unknown');
  assert.equal(state.transactions.transaction.metaPurchase.state, 'delivery_unknown');
  assert.equal(state.orders.order.nextCheckAt, undefined);
  state.now = new Date(+now + 121_000);
  assert.equal((await reportPendingPurchases('token', opts)).sent, 0);
  assert.equal(calls, 1);
});

test('an already-sent transaction is deduplicated without a second Meta call',async()=>{
  const now=new Date('2026-11-15T12:00:00.000Z'),sentAt=new Date(now.getTime()-5_000);
  const state={...fixture(now,true,{state:'sent',eventId:'12345',sentAt,attemptCount:1}),now};let calls=0;
  const result=await reportPendingPurchases('token',options(state,async()=>{calls++;return accepted()}));
  assert.equal(result.deduplicated,1);assert.equal(calls,0);assert.equal(state.orders.order.state,'sent');
});

test('an acceptance timestamp on a receipt prevents another dispatch even if the state is stale', async () => {
  const now = new Date('2026-11-15T12:15:00.000Z');
  const lastAcceptedAt = new Date(+now - 5_000);
  const state = { ...fixture(now, true, { state: 'processing', lastAcceptedAt, destinationPixelId: '123456789' }), now };
  const result = await reportPendingPurchases('token', options(state, () => assert.fail('Accepted Purchase was repeated')));
  assert.equal(result.deduplicated, 1);
  assert.deepEqual(state.orders.order.sentAt, lastAcceptedAt);
  assert.equal(state.orders.order.sentToPixelId, '123456789');
});

test('the other Jackie queue can acknowledge the exact same checkout without a second dispatch', async () => {
  const now = new Date('2026-11-15T12:30:00.000Z');
  const state = { ...fixture(now), now };
  const previous = {
    _id: state.orders.order._id,
    amount: state.orders.order.amount,
    sourceUrl: state.orders.order.sourceUrl,
    sentAt: new Date(+now - 5_000),
    sentToPixelId: '123456789',
  };
  let queried = false;
  const otherQueue = { async findOne(filter) {
    queried = true;
    assert.deepEqual(filter, { _id: previous._id, amount: previous.amount, sourceUrl: previous.sourceUrl, sentAt: { $type: 'date' } });
    return matches(previous, filter) ? previous : null;
  } };
  const result = await reportPendingPurchases('token', {
    ...options(state, () => assert.fail('Purchase was already accepted from the other Jackie queue')),
    otherQueue,
  });
  assert.equal(queried, true);
  assert.equal(result.deduplicated, 1);
  assert.deepEqual(state.orders.order.sentAt, previous.sentAt);
  assert.equal(state.orders.order.sentToPixelId, previous.sentToPixelId);
});

test('the priority scan uses actual provider time within 24 hours before a pending retry is due', async () => {
  const now = new Date('2026-11-15T14:00:00.000Z');
  const day = 86_400_000;
  for (const [age, expectedSent] of [[day - 1_000, 1], [day + 1_000, 0]]) {
    const state = { ...fixture(now), now };
    const paymentTime = new Date(+now - age);
    state.checkout.createdAt = new Date(+paymentTime - 60_000);
    state.transactions.transaction.orderCreatedTime = paymentTime;
    state.orders.order.nextCheckAt = new Date(+now + 60_000);
    let scanned = false;
    state.transactions.aggregate = pipeline => ({
      async toArray() {
        scanned = true;
        assert.equal(pipeline[0].$match._id, undefined);
        assert.equal(pipeline[0].$match['metaPurchase.sentAt'], null);
        assert.match(JSON.stringify(pipeline[1].$project.paymentTime), /\$orderCreatedTime/);
        assert.doesNotMatch(JSON.stringify(pipeline[1].$project.paymentTime), /\$createdAt/);
        const match = pipeline[2].$match;
        assert.deepEqual(match.paymentTime, { $gte: new Date(+now - day), $lte: now });
        const ref = state.transactions.transaction.comment;
        return matches({ ref, paymentTime }, match) ? [{ _id: ref }] : [];
      },
    });
    let calls = 0;
    const fetch = async (_url, request) => {
      calls++;
      assert.equal(state.checkout.status, 'paid');
      assert.equal(JSON.parse(request.body).data[0].event_time, +paymentTime / 1_000);
      return accepted();
    };
    const result = await reportPendingPurchases('token', { ...options(state, fetch), prioritizeRecentPaid: true });
    assert.equal(scanned, true);
    assert.equal(result.recentAttempted, expectedSent);
    assert.equal(result.sent, expectedSent);
    assert.equal(calls, expectedSent);
  }
});

test('legacy reporting only sends orders for the configured storefront',async()=>{
  const now=new Date('2026-11-15T13:00:00.000Z');
  const state={...fixture(now),now};
  let calls=0;
  const opts=options(state,async()=>{calls++;return accepted()});
  const other=await reportPendingPurchases('token',{...opts,legacySourceUrl:'https://other.example/PaymentConfirmation'});
  assert.equal(other.sent,0);
  assert.equal(calls,0);
  const own=await reportPendingPurchases('token',{...opts,legacySourceUrl:state.orders.order.sourceUrl});
  assert.equal(own.sent,1);
  assert.equal(calls,1);
  assert.equal(state.orders.order.sentToPixelId,process.env.META_PIXEL_ID);
});
