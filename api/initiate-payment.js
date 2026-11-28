import { randomBytes, createHash } from 'node:crypto';
import { mongoDb } from '../lib/mongo.js';
import { reservePaymentOrderId,ensurePaymentIndexes } from '../lib/paymentDatabase.js';
import { fetchCatalog, pricedCart, validateAddress } from '../lib/catalog.js';
import { buildUpiUrl, buildQrCodeUrl, buildPaytmIntent, buildPhonepeIntent } from '../lib/paymentLinks.js';
import { metaPurchaseConfigured, recordPurchaseOrder } from '../lib/metaPurchases.js';
import { findOfferSession, offerSessionActive } from '../lib/offerSession.js';

export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='POST')return res.status(405).json({success:false,error:'Method not allowed'});
  // Fail closed until the merchant has tested the external payment receipt importer.
  // The original ZIP does not contain that importer; do not collect money on an unverified setup.
  if(process.env.PAYMENT_ENABLED!=='true')return res.status(503).json({success:false,code:'PAYMENTS_DISABLED',error:'Online payment is not enabled yet. Please contact store support.'});
  const upiId=process.env.PAYTM_UPI_ID?.trim();
  if(!upiId||!/^[-\w.]+@[\w.-]+$/.test(upiId))return res.status(503).json({success:false,code:'UPI_NOT_CONFIGURED',error:'Payment receiver is not configured. Please contact support.'});
  if(!process.env.MONGODB_URI?.trim())return res.status(503).json({success:false,code:'PAYMENT_DB_NOT_CONFIGURED',error:'Secure payment verification is not configured. Please contact support.'});
  if(!metaPurchaseConfigured())return res.status(503).json({success:false,code:'PURCHASE_TRACKING_NOT_CONFIGURED',error:'Secure purchase tracking is not configured. Please contact support.'});
  let address,catalog;
  try {
    address=validateAddress(req.body?.address);
    catalog=await fetchCatalog();
  } catch(e){return res.status(400).json({success:false,error:e.message});}
  let db,offerSession;
  try {
    db=await mongoDb();
    offerSession=await findOfferSession(db,req);
  } catch(e){console.error('offer-checkout',e.name,e.code||'');return res.status(503).json({success:false,error:'Checkout pricing could not be verified. Please try again.'});}
  let checkout;
  try {
    const offerActive=offerSessionActive(offerSession);
    const priced=pricedCart(req.body?.cart,catalog,{offerActive});
    checkout={address,...priced,offerEndsAt:offerActive?new Date(offerSession.offerEndsAt):null};
  } catch(e){return res.status(400).json({success:false,error:e.message});}
  try {
    await ensurePaymentIndexes(db);
    // A modest per-number limit protects the finite five-digit payment-reference pool.
    const recentOrders=await db.collection('store_orders').countDocuments({
      'address.phone':checkout.address.phone,
      createdAt:{$gte:new Date(Date.now()-60*60*1000)}
    },{limit:6});
    if(recentOrders>=6)return res.status(429).json({success:false,error:'Too many checkout attempts. Please contact support.'});
    const txnid=await reservePaymentOrderId(db);
    const paymentToken=randomBytes(32).toString('hex');
    const tokenHash=createHash('sha256').update(paymentToken).digest('hex');
    const now=new Date();
    // 24-hour checkout validity. Do not delete historical successful orders.
    const expiresAt=new Date(now.getTime()+24*60*60*1000);
    await db.collection('store_orders').insertOne({txnid,tokenHash,...checkout,status:'pending',createdAt:now,expiresAt,updatedAt:now});
    // Do not expose a payable link unless the server-side Purchase queue is durable.
    // This keeps every accepted checkout eligible for delayed MongoDB verification.
    await recordPurchaseOrder(txnid,checkout.amount,req);
    const merchantName=process.env.PAYTM_MERCHANT_NAME?.trim()||'WinterAura';
    const phonepeName=process.env.PHONEPE_MERCHANT_NAME?.trim()||merchantName;
    const upiUrl=buildUpiUrl(checkout.amount,txnid,upiId,merchantName);
    return res.status(200).json({success:true,txnid,paymentToken,amount:checkout.amount,subtotal:checkout.subtotal,offerSavings:checkout.offerSavings,initiatedAt:now.getTime(),expiresAt:expiresAt.getTime(),upiId,merchantName,
      upiUrl,qrCodeUrl:buildQrCodeUrl(upiUrl),paytmIntent:buildPaytmIntent(checkout.amount,txnid,upiId,merchantName),phonepeIntent:buildPhonepeIntent(checkout.amount,txnid,upiId,phonepeName)});
  }catch(e){console.error('initiate-payment',e.name,e.code||'');return res.status(503).json({success:false,error:'Payment could not be initialized. Please try again.'});}
}
