import { createHash, timingSafeEqual } from 'node:crypto';
import { mongoDb } from '../lib/mongo.js';
import { checkMongoPayment } from '../lib/paymentDatabase.js';

export async function validateOrder(db,txnid,paymentToken){
  if(typeof txnid!=='string'||!/^\d{5}$/.test(txnid)||typeof paymentToken!=='string'||! /^[0-9a-f]{64}$/.test(paymentToken))return null;
  const order=await db.collection('store_orders').findOne({txnid});
  if(!order?.tokenHash||typeof order.tokenHash!=='string'||order.tokenHash.length!==64)return null;
  const supplied=createHash('sha256').update(paymentToken).digest();
  const expected=Buffer.from(order.tokenHash,'hex');
  if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected))return null;
  return order;
}
export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='POST')return res.status(405).json({success:false,error:'Method not allowed'});
  if(!process.env.MONGODB_URI?.trim())return res.status(503).json({success:false,status:'pending',code:'PAYMENT_DB_NOT_CONFIGURED',error:'Payment verification is not configured. Do not pay again; contact support.'});
  try{
    const db=await mongoDb();
    const order=await validateOrder(db,req.body?.txnid,req.body?.paymentToken);
    if(!order)return res.status(403).json({success:false,error:'Payment reference not recognized'});
    if(order.status==='paid')return res.status(200).json({success:true,status:'success',txnid:order.txnid,amount:order.amount,utr:order.utr||''});
    if(Date.now()>new Date(order.expiresAt).getTime())return res.status(200).json({success:true,status:'pending',code:'ORDER_EXPIRED',error:'Payment reference has expired. Contact support if you have already paid.'});
    const result=await checkMongoPayment(order.txnid,order.amount,db.collection('transactions'));
    if(result.status==='success'){
      const updated=await db.collection('store_orders').updateOne(
        {_id:order._id,status:'pending'},
        {$set:{status:'paid',utr:result.utr,paidAt:new Date(),updatedAt:new Date()}}
      );
      if(updated.modifiedCount!==1){
        // A concurrent poll might already have confirmed this order. Never report
        // success without a persisted 'paid' state.
        const latest=await db.collection('store_orders').findOne({_id:order._id});
        if(latest?.status!=='paid')return res.status(200).json({success:true,status:'pending'});
        return res.status(200).json({success:true,status:'success',txnid:latest.txnid,amount:latest.amount,utr:latest.utr||''});
      }
      return res.status(200).json({success:true,status:'success',txnid:order.txnid,amount:order.amount,utr:result.utr});
    }
    return res.status(200).json({success:true,status:'pending'});
  }catch(e){console.error('verify-payment',e.name,e.code||'');return res.status(503).json({success:false,status:'pending',error:'Payment verification is temporarily unavailable. Do not pay again.'});}
}
