import { timingSafeEqual } from 'node:crypto';
import { confirmationUrl, reportPendingPurchases } from '../lib/metaPurchases.js';

export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='GET')return res.status(405).json({error:'Method not allowed'});
  const secret=process.env.CRON_SECRET;
  const supplied=Buffer.from(req.headers.authorization||'');
  const expected=Buffer.from(`Bearer ${secret}`);
  if(!secret||supplied.length!==expected.length||!timingSafeEqual(supplied,expected)){
    return res.status(401).json({error:'Unauthorized'});
  }
  if(process.env.VERCEL_ENV==='preview')return res.status(403).json({error:'Production job only'});
  const token=process.env.META_CAPI_ACCESS_TOKEN;
  if(!token||!process.env.META_PIXEL_ID)return res.status(200).json({skipped:true,reason:'Meta Purchase reporting is not configured'});
  try{
    const legacySourceUrl=confirmationUrl(req);
    const current=await reportPendingPurchases(token,{timeLimitMs:10_000});
    const legacy=await reportPendingPurchases(token,{legacySourceUrl,timeLimitMs:10_000});
    const result=Object.fromEntries(Object.keys(current).map(key=>[key,current[key]+legacy[key]]));
    console.info('Jackie Purchase processing completed', {
      sent:result.sent, deduplicated:result.deduplicated, failed:result.failed,
      recentAttempted:result.recentAttempted, checkoutStatusesRepaired:result.backfilled, deliveryUnknown:result.deliveryUnknown,
    });
    return res.status(result.failed?503:200).json(result);
  }catch(error){
    console.error('report-purchases',error?.name||'Error');
    return res.status(503).json({error:'Purchase reporting is temporarily unavailable'});
  }
}
