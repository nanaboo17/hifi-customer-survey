/* HiFi Survey daily loader. Requires Apps Script Advanced BigQuery v2.
Properties: BIGQUERY_PROJECT_ID, BIGQUERY_LOCATION, POPULATION_SQL_FILE_ID,
HIFI_API_BASE, DAILY_INGEST_TOKEN, BULK_WORKER_TOKEN, KATA_HEADER_IMAGE_URL.
Upload the original population_query.sql to Google Drive; configure its Drive file ID.
*/
const KEY='HIFI_DAILY_STATE',DONE='HIFI_LAST_COMPLETE',FAILS='HIFI_DAILY_FAILURES';
function setting(k){const v=PropertiesService.getScriptProperties().getProperty(k);if(!v)throw Error('Missing '+k);return v;}
function state(){const v=PropertiesService.getScriptProperties().getProperty(KEY);return v?JSON.parse(v):null;}
function save(x){const p=PropertiesService.getScriptProperties();p.setProperty(KEY,JSON.stringify(x));p.deleteProperty(FAILS);}
function next(){if(!ScriptApp.getProjectTriggers().some(t=>t.getHandlerFunction()==='resumeDaily'))ScriptApp.newTrigger('resumeDaily').timeBased().after(60000).create();}
function finished(s){const p=PropertiesService.getScriptProperties();const last=p.getProperty(DONE);if(!last||s.date>last)p.setProperty(DONE,s.date);p.deleteProperty(KEY);p.deleteProperty(FAILS);ScriptApp.getProjectTriggers().forEach(t=>{if(t.getHandlerFunction()==='resumeDaily')ScriptApp.deleteTrigger(t)});Logger.log('Completed '+s.date+' customers='+s.total);}
function installDailyTrigger(){
 ScriptApp.getProjectTriggers().forEach(t=>{if(['runDaily','resumeDaily','retryMissingSnapshot'].includes(t.getHandlerFunction()))ScriptApp.deleteTrigger(t)});
 // Apps Script time triggers are approximate (+/- 15 minutes with nearMinute).
 ScriptApp.newTrigger('runDaily').timeBased().everyDays(1).atHour(13).nearMinute(30).inTimezone('Asia/Jakarta').create();
 Logger.log('Installed daily campaign trigger for approximately 13:30 WIB');
}
function retryMissingSnapshot(){runDaily();}
function scheduleMissingSnapshotRetry(){
 const hour=Number(Utilities.formatDate(new Date(),'Asia/Jakarta','H'));
 if(hour>=18){Logger.log('H-1 still missing; retry window ended at 18:00 WIB.');return;}
 ScriptApp.getProjectTriggers().forEach(t=>{if(t.getHandlerFunction()==='retryMissingSnapshot')ScriptApp.deleteTrigger(t)});
 ScriptApp.newTrigger('retryMissingSnapshot').timeBased().after(10*60*1000).create();
 Logger.log('H-1 source not yet refreshed; retry in approximately 10 minutes');
}
function call(path,data,tokenKey){
 const res=UrlFetchApp.fetch(setting('HIFI_API_BASE').replace(/\/$/,'')+path,{method:'post',contentType:'application/json',headers:{Authorization:'Bearer '+setting(tokenKey)},payload:JSON.stringify(data),muteHttpExceptions:true});
 let out;try{out=JSON.parse(res.getContentText());}catch(e){throw Error('Invalid API JSON '+res.getResponseCode());}
 if(res.getResponseCode()<200||res.getResponseCode()>299)throw Error('API '+res.getResponseCode()+': '+(out.error||'unknown'));
 return out;
}
function snapshotDate(){
 const project=setting('BIGQUERY_PROJECT_ID'),loc=setting('BIGQUERY_LOCATION');
 // Campaign data date is strictly H-1 in Asia/Jakarta, not MAX(dt_id).
 const query="SELECT "+
 "CAST(DATE_SUB(CURRENT_DATE('Asia/Jakarta'), INTERVAL 1 DAY) AS STRING) AS expected_date, "+
 "COUNTIF(DATE(dt_id) = DATE_SUB(CURRENT_DATE('Asia/Jakarta'), INTERVAL 1 DAY)) AS row_count, "+
 "CAST(MAX(DATE(dt_id)) AS STRING) AS latest_source_date "+
 "FROM "+String.fromCharCode(96)+"data-bi-prd-935c.bi_dm.ftth_risk_subs_usage"+String.fromCharCode(96)+
 " WHERE DATE(dt_id) >= DATE_SUB(CURRENT_DATE('Asia/Jakarta'), INTERVAL 10 DAY)";
 let r=BigQuery.Jobs.query({query:query,useLegacySql:false,location:loc,timeoutMs:20000},project);
 if(!r.jobComplete){
  if(!r.jobReference||!r.jobReference.jobId)throw Error('Missing BigQuery metadata job ID');
  r=BigQuery.Jobs.getQueryResults(project,r.jobReference.jobId,{location:loc,timeoutMs:20000});
 }
 if(!r.jobComplete)throw Error('H-1 usage metadata job not complete; retry later');
 const row=r.rows&&r.rows[0]&&r.rows[0].f;
 const day=row&&row[0]&&row[0].v,count=row&&row[1]&&Number(row[1].v),latest=row&&row[2]&&row[2].v;
 if(!day||!/^\d{4}-\d{2}-\d{2}$/.test(String(day)))throw Error('Invalid H-1 date: '+String(day));
 if(!Number.isFinite(count)||count<=0){
  Logger.log('H-1 source missing: required='+day+' latest_available='+String(latest||'none')+' source_rows='+count);
  throw Error('H-1 dt_id '+day+' has no rows in ftth_risk_subs_usage; latest available dt_id='+String(latest||'none')+'. No campaign generated.');
 }
 Logger.log('Confirmed H-1 usage data: '+day+' ('+count+' source rows)');
 return day;
}
function sourceSql(day){
 let sql=DriveApp.getFileById(setting('POPULATION_SQL_FILE_ID')).getBlob().getDataAsString('UTF-8');
 if(!sql.includes('campaign_population')||!sql.includes('ftth_risk_subs_usage'))throw Error('Wrong source SQL');
 const pin=/SET end_date\s*=\s*\([\s\S]*?\);/;
 if(!pin.test(sql))throw Error('Missing SQL end_date statement');
 sql=sql.replace(pin,"SET end_date = DATE '"+day+"';");
 if(!/\nWITH\s*\n/.test(sql)||!/ORDER BY p\.billing_account\s*;\s*$/.test(sql))throw Error('Unexpected SQL query structure');
 const head=[
 'CREATE TEMP FUNCTION hifi_phone(x STRING) AS (CASE',
  "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^628[0-9]{8,11}$') THEN REGEXP_REPLACE(x,'[^0-9]','')",
  "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^08[0-9]{8,11}$') THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
  "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^8[0-9]{8,11}$') THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,()=> '\n'+head+'\n');
 // Original final SELECT repeats pa_date via p.* and subscriber columns.
 // The temporary table must contain only the fields needed for KATA.
 const finalSelect=/SELECT\s+p\.\*,[\s\S]*ORDER BY p\.billing_account\s*;\s*$/;
 if(!finalSelect.test(sql))throw Error('Final population SELECT not found');
 sql=sql.replace(finalSelect,()=>[
  'SELECT p.ba_norm, s.asset_name, s.phone_num, s.phone_num_2',
  'FROM campaign_population p',
  'LEFT JOIN subs_latest s ON p.ba_norm = s.ba_norm',
  'ORDER BY p.ba_norm;'
 ].join('\n'));
 const tail=[
 'WITH eligible AS (SELECT CAST(ba_norm AS STRING) customer_id,TRIM(CAST(asset_name AS STRING)) customer_name,',
 'COALESCE(hifi_phone(CAST(phone_num AS STRING)),hifi_phone(CAST(phone_num_2 AS STRING))) phone_number FROM hifi_population)',
 'SELECT customer_id,customer_name,phone_number FROM eligible',
 "WHERE customer_id IS NOT NULL AND customer_id<>'' AND LENGTH(customer_id)<=100",
 "AND customer_name IS NOT NULL AND customer_name<>'' AND LENGTH(customer_name)<=150 AND phone_number IS NOT NULL",
 'QUALIFY ROW_NUMBER() OVER(PARTITION BY customer_id ORDER BY customer_id)=1 ORDER BY customer_id;'
 ].join('\n');
 return sql+'\n'+tail;
}
// Manual backfill: set the MISSING DASHBOARD DATE (WIB), not the source dt_id.
// Example: dashboard Dec 1, 2026 => BigQuery dt_id Nov 30, 2026.
// Run this function from the Apps Script editor; resumeDaily handles follow-up batches.
function runMissingDay(){
 const campaignDay='2026-12-01'; // EDIT THIS: YYYY-MM-DD (dashboard date)
 if(!/^\d{4}-\d{2}-\d{2}$/.test(campaignDay)||
    new Date(campaignDay+'T00:00:00Z').toISOString().slice(0,10)!==campaignDay)
  throw Error('Invalid campaign date; use YYYY-MM-DD');
 const today=Utilities.formatDate(new Date(),'Asia/Jakarta','yyyy-MM-dd');
 if(campaignDay>today)throw Error('Cannot backfill a future campaign date: '+campaignDay);
 const sourceDay=new Date(Date.parse(campaignDay+'T00:00:00Z')-86400000).toISOString().slice(0,10);
 const lock=LockService.getScriptLock();
 if(!lock.tryLock(30000))throw Error('Another automation run holds the lock; retry after it finishes');
 let queued=false;
 try{
  const pending=state();
  if(pending)throw Error('Existing job for dt_id '+pending.date+' is still '+pending.phase+'. Run resumeDaily() first; never overwrite its state.');
  if(PropertiesService.getScriptProperties().getProperty(DONE)===sourceDay){
   Logger.log('Already completed dt_id='+sourceDay+'; no duplicate created');
   return;
  }
  const project=setting('BIGQUERY_PROJECT_ID'),loc=setting('BIGQUERY_LOCATION');
  const verify="SELECT COUNT(*) FROM "+String.fromCharCode(96)+"data-bi-prd-935c.bi_dm.ftth_risk_subs_usage"+String.fromCharCode(96)+
    " WHERE DATE(dt_id) = DATE '"+sourceDay+"'";
  let check=BigQuery.Jobs.query({query:verify,useLegacySql:false,location:loc,timeoutMs:20000},project);
  if(!check.jobComplete)check=BigQuery.Jobs.getQueryResults(project,check.jobReference.jobId,{location:loc,timeoutMs:20000});
  if(!check.jobComplete)throw Error('H-1 source date check is not complete; rerun later');
  const count=Number(check.rows&&check.rows[0]&&check.rows[0].f[0].v);
  if(!Number.isFinite(count)||count<1)throw Error('Missing BigQuery dt_id='+sourceDay+' for dashboard date '+campaignDay);
  Logger.log('Manual backfill: dashboard='+campaignDay+', dt_id='+sourceDay+', raw source rows='+count);
  const job=BigQuery.Jobs.query({query:sourceSql(sourceDay),useLegacySql:false,location:loc,timeoutMs:10000},project);
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:sourceDay,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
  Logger.log('Backfill BigQuery job started: '+job.jobReference.jobId);
  queued=true;
 }finally{lock.releaseLock();}
 if(queued)resumeDaily();
}
function runDaily(){
 Logger.log('HiFi runDaily started at '+Utilities.formatDate(new Date(),'Asia/Jakarta','yyyy-MM-dd HH:mm:ss'));
 const lock=LockService.getScriptLock();
 if(!lock.tryLock(30000)){Logger.log('Skipped: another run holds the lock');return;}
 let continueJob=false;
 try{
  const previous=state();
  if(previous){
   Logger.log('Resuming existing job: date='+previous.date+' phase='+previous.phase+' batch='+previous.index);
   continueJob=true;
  }else{
   let day;
   try{day=snapshotDate();}
   catch(e){
    if(String(e).includes('has no rows in ftth_risk_subs_usage')){
     scheduleMissingSnapshotRetry();
     return;
    }
    throw e;
   }
   const last=PropertiesService.getScriptProperties().getProperty(DONE);
   if(last===day){Logger.log('Skipped: H-1 data '+day+' already completed. No duplicate campaign created.');return;}
   Logger.log('Starting BigQuery population for dt_id='+day+' (H-1)');
   const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
   if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
   save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
   Logger.log('BigQuery job submitted: '+job.jobReference.jobId);
   continueJob=true;
  }
 }finally{lock.releaseLock();}
 if(continueJob)resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s){Logger.log('resumeDaily: no pending state; nothing to process');return;}
   Logger.log('resumeDaily: dt_id='+s.date+' phase='+s.phase+' uploaded_batches='+s.index);
  while(Date.now()-started<230000){
   if(s.phase==='query'){
    const q=BigQuery.Jobs.getQueryResults(setting('BIGQUERY_PROJECT_ID'),s.bq,{maxResults:1,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000});
    if(!q.jobComplete)break;
    s.total=Number(q.totalRows||0);
    if(!Number.isSafeInteger(s.total)||s.total>500000)throw Error('Unexpected customer count '+s.total);
    if(!s.total){finished(s);return;}
    const r=call('/api/automation/daily',{action:'start',campaign_date:s.date,total:s.total,header_image_url:setting('KATA_HEADER_IMAGE_URL')},'DAILY_INGEST_TOKEN');
    s.job=r.job_id;s.phase=r.status==='uploading'?'upload':'process';save(s);
   }else if(s.phase==='upload'){
    const opts={maxResults:500,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000};
    if(s.cursor)opts.pageToken=s.cursor;
    const r=BigQuery.Jobs.getQueryResults(setting('BIGQUERY_PROJECT_ID'),s.bq,opts);
    if(!r.jobComplete)break;
    const expected=Math.min(500,s.total-s.index*500),rows=r.rows||[];
    if(rows.length!==expected)throw Error('Unexpected page length '+rows.length+'/'+expected);
    const customers=rows.map(x=>({customer_id:String(x.f[0].v),customer_name:String(x.f[1].v),phone_number:String(x.f[2].v)}));
    call('/api/automation/daily',{action:'append',job_id:s.job,index:s.index,customers:customers},'DAILY_INGEST_TOKEN');
    s.index++;s.cursor=r.pageToken||'';
    if(s.index===Math.ceil(s.total/500)){if(s.cursor)throw Error('Unexpected extra page');call('/api/automation/daily',{action:'finish',job_id:s.job},'DAILY_INGEST_TOKEN');s.phase='process';}
    else if(!s.cursor)throw Error('Missing page token');
    save(s);
   }else if(s.phase==='process'){
    const r=call('/api/upload/bulk',{action:'process',job_id:s.job},'BULK_WORKER_TOKEN');
    if(r.complete){finished(s);return;}
    if(r.processed)PropertiesService.getScriptProperties().deleteProperty(FAILS);
    if(r.busy)break;
   }else throw Error('Unknown phase '+s.phase);
  }
  next();
 }catch(e){
   const p=PropertiesService.getScriptProperties();
   const failures=Number(p.getProperty(FAILS)||'0')+1;
   p.setProperty(FAILS,String(failures));
   Logger.log('HiFi automation failed ('+failures+'/5): '+String(e));
   if(failures<5)next();
   else Logger.log('Automatic retries stopped. Fix the issue and run resumeDaily() manually. State is preserved.');
   throw e;
  }
 finally{lock.releaseLock();}
}
