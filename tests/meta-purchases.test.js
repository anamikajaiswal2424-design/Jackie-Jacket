import test from 'node:test';
import assert from 'node:assert/strict';
import { metaPurchaseConfigured, reportPendingPurchases } from '../lib/metaPurchases.js';

process.env.META_PIXEL_ID ||= '1063264713385866';

test('payment checkout requires both a private Meta token and a valid Pixel ID',()=>{
  assert.equal(metaPurchaseConfigured({META_CAPI_ACCESS_TOKEN:'token',META_PIXEL_ID:'1063264713385866'}),true);
  assert.equal(metaPurchaseConfigured({META_CAPI_ACCESS_TOKEN:'',META_PIXEL_ID:'1063264713385866'}),false);
  assert.equal(metaPurchaseConfigured({META_CAPI_ACCESS_TOKEN:'token',META_PIXEL_ID:'not-a-pixel'}),false);
});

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
    find(){return{limit:()=>({toArray:async()=>available?[transaction]:[]})}},
    async findOneAndUpdate(filter,update){
      if(!available||filter._id!==transaction._id)return null;
      if(Array.isArray(update)){transaction.verifiedOrderId=update[0].$set.verifiedOrderId;transaction.verifiedAt||=new Date()}
      else {if(filter['metaPurchase.state']?.$ne==='sent'&&transaction.metaPurchase?.state==='sent')return null;applyUpdate(transaction,update)}
      return structuredClone(transaction);
    },
    async updateOne(filter,update){
      if(!available||filter._id!==transaction._id)return{matchedCount:0,modifiedCount:0};
      if(filter.verifiedOrderId&&filter.verifiedOrderId!==transaction.verifiedOrderId)return{matchedCount:0,modifiedCount:0};
      if(filter['metaPurchase.state']?.$ne==='sent'&&transaction.metaPurchase?.state==='sent')return{matchedCount:0,modifiedCount:0};
      applyUpdate(transaction,update);return{matchedCount:1,modifiedCount:1};
    },
  };
}
function createOrders(order){
  return {
    order,
    async findOneAndUpdate(filter,update){
      const due=order.nextCheckAt&&order.nextCheckAt<=filter.nextCheckAt.$lte;
      const live=order.expiresAt>filter.expiresAt.$gt;
      if(!due||!live||(filter.sourceUrl&&filter.sourceUrl!==order.sourceUrl))return null;applyUpdate(order,update);return structuredClone(order);
    },
    async updateOne(filter,update){
      const sameLease=!filter.nextCheckAt||order.nextCheckAt?.getTime()===filter.nextCheckAt.getTime();
      if(filter._id!==order._id||!sameLease)return{matchedCount:0,modifiedCount:0};
      applyUpdate(order,update);return{matchedCount:1,modifiedCount:1};
    },
  };
}
function fixture(now,transactionAvailable=true,metaPurchase){
  const order={_id:'12345',amount:279,state:'pending',attemptCount:0,userData:{fbp:'fb.1.1234567890.test'},sourceUrl:'https://example.com/PaymentConfirmation',createdAt:new Date(now),nextCheckAt:new Date(now),expiresAt:new Date(now.getTime()+7*86_400_000),retentionVersion:2};
  const transaction={_id:'mongo-transaction-1',status:'SUCCESS',amount:279,comment:'12345',createdAt:new Date(now),...(metaPurchase?{metaPurchase}:{})};
  return{orders:createOrders(order),transactions:createTransactions(transaction,transactionAvailable)};
}
const accepted=async()=>({ok:true,status:200,json:async()=>({events_received:1})});
const options=(state,fetch)=>({orders:state.orders,transactions:state.transactions,fetch,now:()=>new Date(state.now),ensureIndexes:false,runMaintenance:false,maxOrders:1});

test('Meta Purchase waits for a late receipt and then sends it once',async()=>{
  const now=new Date('2026-11-15T10:00:00.000Z');const state={...fixture(now,false),now};let calls=0;
  const fetch=async(...args)=>{calls++;return accepted(...args)};
  const waiting=await reportPendingPurchases('token',options(state,fetch));
  assert.equal(waiting.pending,1);assert.equal(calls,0);assert.equal(state.orders.order.state,'pending');
  state.transactions.setAvailable(true);state.now=new Date(now.getTime()+61_000);
  const delivered=await reportPendingPurchases('token',options(state,fetch));
  assert.equal(delivered.sent,1);assert.equal(calls,1);assert.equal(state.transactions.transaction.metaPurchase.state,'sent');assert.equal(state.orders.order.state,'sent');
});

test('a rejected Meta request retries with the same event ID',async()=>{
  const now=new Date('2026-11-15T11:00:00.000Z');const state={...fixture(now),now};const payloads=[];
  const fetch=async(_url,request)=>{payloads.push(JSON.parse(request.body));return payloads.length===1?{ok:false,status:500,json:async()=>({error:{code:2}})}:accepted()};
  const failed=await reportPendingPurchases('token',options(state,fetch));
  assert.equal(failed.failed,1);assert.equal(state.transactions.transaction.metaPurchase.state,'failed');
  state.now=new Date(now.getTime()+61_000);
  const retried=await reportPendingPurchases('token',options(state,fetch));
  assert.equal(retried.sent,1);assert.equal(payloads.length,2);assert.equal(payloads[0].data[0].event_id,payloads[1].data[0].event_id);assert.equal(payloads[0].data[0].event_time,payloads[1].data[0].event_time);
});

test('an already-sent transaction is deduplicated without a second Meta call',async()=>{
  const now=new Date('2026-11-15T12:00:00.000Z'),sentAt=new Date(now.getTime()-5_000);
  const state={...fixture(now,true,{state:'sent',eventId:'12345',sentAt,attemptCount:1}),now};let calls=0;
  const result=await reportPendingPurchases('token',options(state,async()=>{calls++;return accepted()}));
  assert.equal(result.deduplicated,1);assert.equal(calls,0);assert.equal(state.orders.order.state,'sent');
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
