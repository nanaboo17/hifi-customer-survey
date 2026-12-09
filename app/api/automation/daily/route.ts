import {NextRequest,NextResponse} from 'next/server'
import {timingSafeEqual} from 'node:crypto'
import {getCloudflareContext} from '@opennextjs/cloudflare'
import {getSupabaseAdmin} from '@/lib/supabase-admin'

export const runtime='nodejs'
export const dynamic='force-dynamic'
const noStore={'Cache-Control':'no-store'}
const fail=(error:string,status=400)=>NextResponse.json({error},{status,headers:noStore})
const validDate=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&!Number.isNaN(Date.parse(v+'T00:00:00Z'))
function isAuthorized(req:NextRequest){
 let secret:unknown
 try{secret=(getCloudflareContext().env as unknown as Record<string,unknown>).DAILY_INGEST_TOKEN}catch{}
 if(typeof secret!=='string'||!secret)secret=process.env.DAILY_INGEST_TOKEN
 const token=req.headers.get('authorization')?.replace(/^Bearer /i,'')||''
 if(typeof secret!=='string'||secret.length<32||token.length!==secret.length)return false
 return timingSafeEqual(Buffer.from(token),Buffer.from(secret))
}
const phone=(value:string)=>{
 const d=value.replace(/\D/g,'')
 const p=d.startsWith('0')?'62'+d.slice(1):d.startsWith('8')?'62'+d:d
 return /^628\d{8,11}$/.test(p)?p:null
}
const validImage=(value:unknown):value is string=>{
 if(typeof value!=='string'||value.length>2000)return false
 try{const u=new URL(value);return u.protocol==='https:'&&!!u.hostname&&!u.username&&!u.password}catch{return false}
}
type Customer={customer_id:string;customer_name:string;phone_number:string}
const validId=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

export async function POST(req:NextRequest){
 if(!isAuthorized(req))return fail('Unauthorized',401)
 if(Number(req.headers.get('content-length')||0)>2_000_000)return fail('Payload too large',413)
 let input:Record<string,unknown>
 try{const body:unknown=await req.json();if(!body||typeof body!=='object'||Array.isArray(body))return fail('Invalid JSON');input=body as Record<string,unknown>}
 catch{return fail('Invalid JSON')}
 const db=getSupabaseAdmin()
 if(!db)return fail('Supabase configuration missing',503)
 const action=input.action
 try{
  if(action==='start'){
   const day=input.campaign_date, count=Number(input.total), image=input.header_image_url
   if(!validDate(day)||!Number.isInteger(count)||count<1||count>500000||!validImage(image))return fail('Invalid campaign date, count, or image')
   // Exactly one automated campaign per BigQuery data date. Never overwrite a previous completed campaign.
   const {data:previous,error:readError}=await db.from('hifi_bulk_jobs').select('id,total_customers,status').eq('campaign_date',day).eq('source','bigquery').maybeSingle()
   if(readError)throw Error(readError.message)
   if(previous){
    if(previous.total_customers!==count)return fail('Existing campaign has a different population count; manual reconciliation required',409)
    return NextResponse.json({job_id:previous.id,status:previous.status,existing:true},{headers:noStore})
   }
   const {data,error}=await db.from('hifi_bulk_jobs').insert({
    file_name:'cvm_hifi_low_usage_'+day+'.csv',header_image_url:image,total_customers:count,
    total_batches:Math.ceil(count/500),campaign_date:day,source:'bigquery'
   }).select('id,status').single()
   if(error?.code==='23505'){
    const retry=await db.from('hifi_bulk_jobs').select('id,total_customers,status').eq('campaign_date',day).eq('source','bigquery').single()
    if(retry.error||!retry.data)return fail('Concurrent campaign creation failed',409)
    if(retry.data.total_customers!==count)return fail('Different population count for existing campaign',409)
    return NextResponse.json({job_id:retry.data.id,status:retry.data.status,existing:true},{headers:noStore})
   }
   if(error)throw Error(error.message)
   return NextResponse.json({job_id:data.id,status:data.status,existing:false},{headers:noStore})
  }
  if(!validId(input.job_id))return fail('Invalid job ID')
  const {data:job,error:jobError}=await db.from('hifi_bulk_jobs')
    .select('id,campaign_date,source,status,total_customers,total_batches')
    .eq('id',input.job_id).eq('source','bigquery').maybeSingle()
  if(jobError)throw Error(jobError.message)
  if(!job)return fail('Daily campaign not found',404)
  if(action==='status'){
   const {count,error}=await db.from('hifi_bulk_batches').select('batch_index',{count:'exact',head:true}).eq('job_id',job.id)
   if(error)throw Error(error.message)
   return NextResponse.json({status:job.status,uploaded_batches:count,total_batches:job.total_batches},{headers:noStore})
  }
  if(action==='append'){
   if(job.status!=='uploading')return fail('Campaign already closed for uploads',409)
   const index=Number(input.index),customers=input.customers
   if(!Number.isInteger(index)||index<0||index>=job.total_batches||
      !Array.isArray(customers)||customers.length!==Math.min(500,job.total_customers-index*500))return fail('Wrong batch size or index')
   const unique=new Set<string>(),mapped:Customer[]=[]
   for(const item of customers){
    if(!item||typeof item!=='object'||Array.isArray(item))return fail('Invalid customer row')
    const x=item as Record<string,unknown>
    const id=typeof x.customer_id==='string'?x.customer_id.trim():''
    const name=typeof x.customer_name==='string'?x.customer_name.trim():''
    const mobile=typeof x.phone_number==='string'?phone(x.phone_number):null
    if(!id||id.length>100||!name||name.length>150||!mobile||unique.has(id))return fail('Invalid or duplicate customer in batch',400)
    unique.add(id);mapped.push({customer_id:id,customer_name:name,phone_number:mobile})
   }
   const {error}=await db.from('hifi_bulk_batches').insert({job_id:job.id,batch_index:index,customers:mapped})
   if(error?.code==='23505'){
    const existing=await db.from('hifi_bulk_batches').select('customers').eq('job_id',job.id).eq('batch_index',index).single()
    if(existing.error||!Array.isArray(existing.data?.customers)||existing.data.customers.length!==mapped.length||existing.data.customers.some((c:Customer,i:number)=>c.customer_id!==mapped[i].customer_id||c.customer_name!==mapped[i].customer_name||c.phone_number!==mapped[i].phone_number))return fail('Batch content mismatch. Stop and reconcile before rerunning',409)
    return NextResponse.json({ok:true,already_uploaded:true},{headers:noStore})
   }
   if(error)throw Error(error.message)
   return NextResponse.json({ok:true},{headers:noStore})
  }
  if(action==='finish'){
   const {count,error}=await db.from('hifi_bulk_batches').select('batch_index',{count:'exact',head:true}).eq('job_id',job.id)
   if(error)throw Error(error.message)
   if(count!==job.total_batches)return fail('Missing batches: '+count+'/'+job.total_batches,409)
   if(job.status==='uploading'){
    const {error:updateError}=await db.from('hifi_bulk_jobs').update({status:'ready',updated_at:new Date().toISOString()}).eq('id',job.id).eq('status','uploading')
    if(updateError)throw Error(updateError.message)
   }
   return NextResponse.json({ok:true},{headers:noStore})
  }
  return fail('Unknown action')
 }catch(error){console.error('Daily ingest error',error);return fail('Daily ingestion failed. Inspect Cloudflare logs and apply the SQL migration.',500)}
}
