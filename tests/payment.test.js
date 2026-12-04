import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentVerificationQuery } from '../lib/paymentVerification.js';
import { buildUpiUrl,buildPaytmIntent,buildPhonepeIntent,buildQrCodeUrl } from '../lib/paymentLinks.js';
import { chargeableQuantity,fetchCatalog,pricedCart,validateAddress } from '../lib/catalog.js';
import {
 checkMongoPayment,
 markMetaPurchaseDeliveryUnknown,
 markMetaPurchaseFailed,
 markMetaPurchaseProcessing,
 markMetaPurchaseSent,
 mirrorAcceptedReceipt,
 providerPaymentTimeMilliseconds,
} from '../lib/paymentDatabase.js';
const id='12345';
test('all methods preserve exact 5 digit comment and amount',()=>{
 const upi=buildUpiUrl(299,id,'test@paytm','Store'),paytm=buildPaytmIntent(299,id,'test@paytm','Store');
 for(const link of [upi,paytm]){const q=new URL(link).searchParams;assert.equal(q.get('tn'),id);assert.equal(q.get('tr'),id);assert.equal(q.get('am'),'299')}
 const phone=new URL(buildPhonepeIntent(299,id,'test@paytm','Store'));
 const json=JSON.parse(Buffer.from(phone.searchParams.get('data'),'base64').toString());
 assert.equal(json.p2pPaymentCheckoutParams.note.message,id);
 assert.equal(json.p2pPaymentCheckoutParams.initialAmount,29900);
 assert.equal(new URL(buildQrCodeUrl(upi)).searchParams.get('data'),upi);
});
test('verify matches unique successful imported receipt exact amount and comment',()=>{
 const {query}=paymentVerificationQuery({orderId:id,expectedAmount:299});
 assert.equal(query.$and[0].$or[0].comment.test(id),true);
 assert.equal(query.$and[0].$or[0].comment.test('123456'),false);
 assert.equal(query.$expr.$eq[1],29900);
 assert.equal(query.status.$regex.test('PENDING'),false);
});

test('provider time preserves real receipt dates in Date, ISO, seconds or milliseconds form', () => {
 const payment = new Date('2026-01-01T10:02:00.000Z');
 for (const value of [payment, payment.toISOString(), +payment, +payment / 1_000, String(+payment)]) {
  assert.equal(providerPaymentTimeMilliseconds({ paymentTime: value }), +payment);
 }
 assert.equal(providerPaymentTimeMilliseconds({ paymentTime: 'invalid', orderCompletedTime: payment }), +payment);
 assert.equal(providerPaymentTimeMilliseconds({ paidAt: true, createdAt: payment, updatedAt: payment }), undefined);
});

test('same-database receipt verification requires a real timestamp in the original checkout window', async t => {
 const previous = process.env.PAYTM_RECEIPTS_USE_ORDER_DB;
 process.env.PAYTM_RECEIPTS_USE_ORDER_DB = 'true';
 t.after(() => {
  if (previous === undefined) delete process.env.PAYTM_RECEIPTS_USE_ORDER_DB;
  else process.env.PAYTM_RECEIPTS_USE_ORDER_DB = previous;
 });

 const now = Date.now();
 const created = new Date(now - 60_000);
 const receipt = { _id: 'fixture-receipt', status: 'SUCCESS', amount: 299, comment: id, createdAt: created };
 let claims = 0;
 const transactions = {
  find: () => ({ limit: () => ({ toArray: async () => [receipt] }) }),
  async findOneAndUpdate() { claims++; return receipt; },
 };
 for (const paymentTime of [undefined, +created - 1, now + 30_000]) {
  receipt.paymentTime = paymentTime;
  assert.deepEqual(await checkMongoPayment(id, 299, transactions, created), { status: 'pending' });
 }
 const earlierCheckout = new Date(now - 2 * 86_400_000);
 receipt.paymentTime = +earlierCheckout + 86_400_000;
 assert.deepEqual(await checkMongoPayment(id, 299, transactions, earlierCheckout), { status: 'pending' });
 assert.equal(claims, 0);

 receipt.orderCompletedTime = new Date(+created + 1_000);
 delete receipt.paymentTime;
 const verified = await checkMongoPayment(id, 299, transactions, created);
 assert.equal(verified.status, 'success');
 assert.equal(verified.eventTime, Math.floor(+receipt.orderCompletedTime / 1_000));
 assert.deepEqual(verified.paymentTime, receipt.orderCompletedTime);

 delete receipt.orderCompletedTime;
 assert.equal((await checkMongoPayment(id, 299, transactions)).eventTime, undefined);
});

test('Meta receipt states protect accepted and uncertain deliveries and preserve the destination Pixel', async () => {
 const writes = [];
 const transactions = {
  async findOneAndUpdate(filter, update) { writes.push({ filter, update }); },
  async updateOne(filter, update) { writes.push({ filter, update }); },
 };
 const failedAt = new Date('2026-01-01T10:03:00.000Z');
 const purchase = { eventId: id, amount: 299, eventTime: 1767261720, pixelId: '123456789', failedAt };
 await markMetaPurchaseProcessing('receipt', purchase, transactions);
 await markMetaPurchaseFailed('receipt', purchase, transactions);
 await markMetaPurchaseDeliveryUnknown('receipt', { ...purchase, error: 'X'.repeat(501) }, transactions);
 await markMetaPurchaseSent('receipt', purchase, transactions);

 const [processing, failed, unknown, sent] = writes;
 assert.deepEqual(processing.filter['metaPurchase.state'], { $nin: ['sent', 'processing', 'delivery_unknown'] });
 assert.equal(processing.filter['metaPurchase.sentAt'], null);
 assert.equal(processing.filter['metaPurchase.lastAcceptedAt'], null);
 assert.equal(processing.update.$unset['metaPurchase.rejectionConfirmed'], '');
 assert.equal(failed.update.$set['metaPurchase.rejectionConfirmed'], true);
 assert.deepEqual(unknown.filter['metaPurchase.state'], { $ne: 'sent' });
 assert.equal(unknown.update.$set['metaPurchase.state'], 'delivery_unknown');
 assert.equal(unknown.update.$set['metaPurchase.lastError'].length, 500);
 assert.equal(unknown.update.$set['metaPurchase.failedAt'], failedAt);
 assert.equal(unknown.update.$unset['metaPurchase.nextRetryAt'], '');
 assert.equal(unknown.update.$unset['metaPurchase.rejectionConfirmed'], '');
 assert.equal(sent.update.$set['metaPurchase.destinationPixelId'], purchase.pixelId);
 assert.equal(sent.update.$unset['metaPurchase.rejectionConfirmed'], '');
});

test('an accepted Track03 receipt keeps its provider time and Pixel when mirrored', async () => {
 const createdAt = new Date('2026-01-01T10:00:00.000Z');
 const orderCompletedTime = new Date(+createdAt + 120_000);
 const sentAt = new Date(+orderCompletedTime + 60_000);
 const receipt = { _id: 'receipt', status: 'SUCCESS', comment: id, amount: 299, orderCompletedTime,
  metaPurchase: { state: 'sent', eventId: id, sentAt, destinationPixelId: '123456789' } };
 const acceptedOrder = { _id: id, amount: 299, transactionId: receipt._id, createdAt };
 const source = { async findOne() { return receipt; } };
 const target = { async updateOne(filter, update) {
  assert.deepEqual(filter, { _id: 'receipt', verifiedOrderId: id });
  assert.equal(update.$setOnInsert.orderCompletedTime, orderCompletedTime);
  assert.equal(update.$set.metaPurchase.sentAt, sentAt);
  assert.equal(update.$set.metaPurchase.destinationPixelId, '123456789');
 } };
 assert.equal(await mirrorAcceptedReceipt(acceptedOrder, source, target), true);
});
test('server rejects manipulated cart prices and unavailable sizes',()=>{
 const catalog=[{handle:'jacket',title:'Jacket',variants:[{id:1,option1:'S',price:'299',available:true}]}];
 assert.deepEqual(pricedCart([{handle:'jacket',size:'S',qty:2,price:1}],catalog).amount,598);
 assert.throws(()=>pricedCart([{handle:'jacket',size:'XL',qty:1}],catalog),/unavailable/);
 assert.throws(()=>pricedCart([{handle:'jacket',size:'S',qty:99}],catalog),/quantity/);
});
test('bundle offers apply across mixed products and make the cheapest eligible items free',()=>{
 const catalog=[
  {handle:'jacket',title:'Jacket',variants:[{id:1,color:'Black',size:'M',price:300,available:true},{id:2,color:'Blue',size:'M',price:300,available:true}]},
  {handle:'hoodie',title:'Hoodie',variants:[{id:3,color:'Brown',size:'L',price:250,available:true}]},
  {handle:'sweater',title:'Sweater',variants:[{id:4,color:'Cream',size:'S',price:200,available:true}]}
 ];
 assert.equal(chargeableQuantity(3),2);
 assert.equal(chargeableQuantity(5),3);
 assert.deepEqual(pricedCart([{handle:'jacket',color:'Black',size:'M',qty:5}],catalog),{
  lines:[{handle:'jacket',color:'Black',size:'M',qty:5,paidQty:3,title:'Jacket',variantId:'1',unitPrice:300,lineAmount:900,offerSavings:600,image:''}],
  subtotal:1500,offerSavings:600,amount:900
 });
 assert.deepEqual(pricedCart([{handle:'jacket',color:'Black',size:'M',qty:5}],catalog,{offerActive:false}),{
  lines:[{handle:'jacket',color:'Black',size:'M',qty:5,paidQty:5,title:'Jacket',variantId:'1',unitPrice:300,lineAmount:1500,offerSavings:0,image:''}],
  subtotal:1500,offerSavings:0,amount:1500
 });
 assert.deepEqual(pricedCart([
  {handle:'jacket',color:'Black',size:'M',qty:1},
  {handle:'hoodie',color:'Brown',size:'L',qty:1},
  {handle:'sweater',color:'Cream',size:'S',qty:1}
 ],catalog),{
  lines:[
   {handle:'jacket',color:'Black',size:'M',qty:1,paidQty:1,title:'Jacket',variantId:'1',unitPrice:300,lineAmount:300,offerSavings:0,image:''},
   {handle:'hoodie',color:'Brown',size:'L',qty:1,paidQty:1,title:'Hoodie',variantId:'3',unitPrice:250,lineAmount:250,offerSavings:0,image:''},
   {handle:'sweater',color:'Cream',size:'S',qty:1,paidQty:0,title:'Sweater',variantId:'4',unitPrice:200,lineAmount:0,offerSavings:200,image:''}
  ],
  subtotal:750,offerSavings:200,amount:550
 });
 assert.equal(pricedCart([
  {handle:'jacket',color:'Black',size:'M',qty:2},
  {handle:'hoodie',color:'Brown',size:'L',qty:2},
  {handle:'sweater',color:'Cream',size:'S',qty:1}
 ],catalog).offerSavings,450);
 assert.throws(()=>pricedCart([{handle:'jacket',color:'Red',size:'M',qty:3}],catalog),/unavailable/);
});
test('merchant imports provide two complete product categories',async()=>{
 const catalog=await fetchCatalog();
 assert.equal(catalog.length,39);
 assert.deepEqual([...new Set(catalog.map(product=>product.collection.title))],['Premium Jackets','Classic Winterwear']);
 assert.ok(catalog.every(product=>product.variants.length>0&&product.images.length>0));
});
test('all product prices are permanent rupee values ending in 9',async()=>{
 const first=await fetchCatalog(),second=await fetchCatalog();
 const firstPrices=Object.fromEntries(first.map(product=>[product.handle,product.variants[0].price]));
 const secondPrices=Object.fromEntries(second.map(product=>[product.handle,product.variants[0].price]));
 assert.deepEqual(secondPrices,firstPrices);
 assert.equal(Object.keys(firstPrices).length,39);
 assert.ok(Object.values(firstPrices).every(price=>Number.isInteger(price)&&price>=239&&price<=299&&price%10===9));
 assert.ok(first.every(product=>product.variants.every(variant=>variant.price===firstPrices[product.handle])));
 assert.equal(new Set(Object.values(firstPrices)).size,7);
});
test('required address field and phone/pincode validated',()=>{
 assert.throws(()=>validateAddress({name:'A'}),/incomplete/);
 assert.equal(validateAddress({name:'Test',phone:'9999999999',line1:'Street 3',area:'North',pin:'380001',city:'Ahmedabad',state:'Gujarat'}).pin,'380001');
});
