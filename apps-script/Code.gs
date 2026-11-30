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
function finished(s){const p=PropertiesService.getScriptProperties();p.setProperty(DONE,s.date);p.deleteProperty(KEY);p.deleteProperty(FAILS);ScriptApp.getProjectTriggers().forEach(t=>{if(t.getHandlerFunction()==='resumeDaily')ScriptApp.deleteTrigger(t)});Logger.log('Completed '+s.date+' customers='+s.total);}
function installDailyTrigger(){ScriptApp.getProjectTriggers().forEach(t=>{if(['runDaily','resumeDaily'].includes(t.getHandlerFunction()))ScriptApp.deleteTrigger(t)});ScriptApp.newTrigger('runDaily').timeBased().everyDays(1).atHour(7).inTimezone('Asia/Jakarta').create();}
function call(path,data,tokenKey){
 const res=UrlFetchApp.fetch(setting('HIFI_API_BASE').replace(/\/$/,'')+path,{method:'post',contentType:'application/json',headers:{Authorization:'Bearer '+setting(tokenKey)},payload:JSON.stringify(data),muteHttpExceptions:true});
 let out;try{out=JSON.parse(res.getContentText());}catch(e){throw Error('Invalid API JSON '+res.getResponseCode());}
 if(res.getResponseCode()<200||res.getResponseCode()>299)throw Error('API '+res.getResponseCode()+': '+(out.error||'unknown'));
 return out;
}
function snapshotDate(){
 const project=setting('BIGQUERY_PROJECT_ID'),loc=setting('BIGQUERY_LOCATION');
 const query="SELECT CAST(MAX(DATE(dt_id)) AS STRING) FROM "+String.fromCharCode(96)+"data-bi-prd-935c.bi_dm.ftth_risk_subs_usage"+String.fromCharCode(96)+" WHERE DATE(dt_id)>=DATE_SUB(CURRENT_DATE('Asia/Jakarta'),INTERVAL 10 DAY)";
 let r=BigQuery.Jobs.query({query:query,useLegacySql:false,location:loc,timeoutMs:20000},project);
 if(!r.jobComplete)r=BigQuery.Jobs.getQueryResults(project,r.jobReference.jobId,{location:loc,timeoutMs:20000});
 if(!r.jobComplete)throw Error('Usage metadata job not complete');
 const d=r.rows&&r.rows[0]&&r.rows[0].f[0].v;
 if(!d||!/^\d{4}-\d{2}-\d{2}$/.test(d))throw Error('No usage data');
 const today=Utilities.formatDate(new Date(),'Asia/Jakarta','yyyy-MM-dd');
 const lag=Math.round((Date.parse(today+'T00:00:00Z')-Date.parse(d+'T00:00:00Z'))/86400000);
 if(lag<0||lag>2)throw Error('Usage snapshot too old: '+d);
 return d;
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
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^628[0-9]{8,11}) THEN REGEXP_REPLACE(x,'[^0-9]','')",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^08[0-9]{8,11}) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^8[0-9]{8,11}) THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN REGEXP_REPLACE(x,'[^0-9]','')",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^08[0-9]{8,11}$') THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^8[0-9]{8,11}$') THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^8[0-9]{8,11}$') THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN REGEXP_REPLACE(x,'[^0-9]','')",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^08[0-9]{8,11}) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^8[0-9]{8,11}$') THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^8[0-9]{8,11}$') THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN REGEXP_REPLACE(x,'[^0-9]','')",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^08[0-9]{8,11}$') THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^8[0-9]{8,11}) THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^8[0-9]{8,11}$') THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN REGEXP_REPLACE(x,'[^0-9]','')",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^08[0-9]{8,11}) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^8[0-9]{8,11}$') THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^8[0-9]{8,11}$') THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^8[0-9]{8,11}) THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN REGEXP_REPLACE(x,'[^0-9]','')",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^08[0-9]{8,11}) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^8[0-9]{8,11}$') THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^8[0-9]{8,11}$') THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN REGEXP_REPLACE(x,'[^0-9]','')",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^08[0-9]{8,11}) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^8[0-9]{8,11}) THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),r'^8[0-9]{8,11}$') THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',SUBSTR(REGEXP_REPLACE(x,'[^0-9]',''),2))",
 "WHEN REGEXP_CONTAINS(REGEXP_REPLACE(COALESCE(x,''),'[^0-9]',''),'^8[0-9]{8,11}) THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
) THEN CONCAT('62',REGEXP_REPLACE(x,'[^0-9]',''))",
 'ELSE NULL END);',
 'CREATE TEMP TABLE hifi_population AS','WITH'].join('\n');
 sql=sql.replace(/\nWITH\s*\n/,'\n'+head+'\n');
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
function runDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 try{if(!state()){
  const day=snapshotDate();
  if(PropertiesService.getScriptProperties().getProperty(DONE)===day)return;
  const job=BigQuery.Jobs.query({query:sourceSql(day),useLegacySql:false,location:setting('BIGQUERY_LOCATION'),timeoutMs:10000},setting('BIGQUERY_PROJECT_ID'));
  if(!job.jobReference||!job.jobReference.jobId)throw Error('BigQuery job ID missing');
  save({phase:'query',date:day,bq:job.jobReference.jobId,job:'',total:0,index:0,cursor:''});
 }}finally{lock.releaseLock();}
 resumeDaily();
}
function resumeDaily(){
 const lock=LockService.getScriptLock();if(!lock.tryLock(30000))return;
 const started=Date.now();
 try{
  const s=state();if(!s)return;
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
