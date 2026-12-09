import { NextRequest, NextResponse } from 'next/server'
import { staff } from '@/lib/upload-security'
import { getSupabaseAdmin } from '@/lib/supabase-admin'

export const dynamic='force-dynamic'
export const runtime='nodejs'
const noStore={'Cache-Control':'no-store'}
const validDate=(s:string|null):s is string=>!!s&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&!Number.isNaN(Date.parse(s+'T00:00:00Z'))
const csv=(v:unknown)=>'"'+String(v??'').replace(/"/g,'""').replace(/^[=+@\-\t\r]/,"'$&")+'"'
function dayWindow(date:string) {
 const start=new Date(date+'T00:00:00+07:00')
 if(Number.isNaN(start.getTime()))throw Error('Invalid date')
 return [start.toISOString(),new Date(start.getTime()+86400000).toISOString()] as const
}
function respondError(message:string,status=500){return NextResponse.json({error:message},{status,headers:noStore})}

export async function GET(req:NextRequest) {
 if(!staff(req))return respondError('Admin authentication required',401)
 const date=req.nextUrl.searchParams.get('date')
 if(!validDate(date))return respondError('Date must be YYYY-MM-DD',400)
 const db=getSupabaseAdmin()
 if(!db)return respondError('Supabase runtime settings are missing',503)
 try{
  const [start,end]=dayWindow(date)
  // Calendar shows the campaign RUN date (WIB); BigQuery source data is H-1.
  const sourceDate=new Date(Date.parse(date+'T00:00:00Z')-86400000).toISOString().slice(0,10)
  const mode=req.nextUrl.searchParams.get('mode')||'summary'
  if(mode==='answers'){
   const part=Number(req.nextUrl.searchParams.get('part')||0)
   if(!Number.isInteger(part)||part<0||part>1000)return respondError('Invalid part number',400)
   const first=part*1000
   const {data,error}=await db.from('survey_responses')
    .select('submitted_at,selected_reason,additional_reason,optional_comment,survey_invitations!inner(customer_id,customer_name,phone_number)')
    .gte('submitted_at',start).lt('submitted_at',end)
    .order('submitted_at',{ascending:true}).order('id',{ascending:true})
    .range(first,first+999)
   if(error)throw Error(error.message)
   if(!data?.length)return respondError('No survey answers in this part',404)
   const lines=['submitted_at_wib,customer_id,customer_name,phone_number,selected_reason,additional_reason,optional_comment']
   for(const response of data){
    const invitation=Array.isArray(response.survey_invitations)?response.survey_invitations[0]:response.survey_invitations
    lines.push([new Date(response.submitted_at).toLocaleString('sv-SE',{timeZone:'Asia/Jakarta'}),
     invitation?.customer_id||'',invitation?.customer_name||'',invitation?.phone_number||'',response.selected_reason,response.additional_reason||'',response.optional_comment||''].map(csv).join(','))
   }
   return new NextResponse('\uFEFF'+lines.join('\r\n')+'\r\n',{
    headers:{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':`attachment; filename="cvm_hifi_answers_${date}_part_${part+1}.csv"`,'Cache-Control':'no-store'}
   })
  }
  if(mode!=='summary')return respondError('Unknown mode',400)
  const [dailyJobs,manualJobs,answers,preview]=await Promise.all([
   db.from('hifi_bulk_jobs').select('id,file_name,created_at,campaign_date,source,total_customers,total_batches,status').eq('campaign_date',sourceDate).eq('source','bigquery').order('created_at',{ascending:false}).limit(100),
   db.from('hifi_bulk_jobs').select('id,file_name,created_at,campaign_date,source,total_customers,total_batches,status').is('campaign_date',null).gte('created_at',start).lt('created_at',end).order('created_at',{ascending:false}).limit(100),
   db.from('survey_responses').select('id',{head:true,count:'exact'}).gte('submitted_at',start).lt('submitted_at',end),
   db.from('survey_responses').select('submitted_at,selected_reason,additional_reason,optional_comment,survey_invitations!inner(customer_id,customer_name,phone_number)').gte('submitted_at',start).lt('submitted_at',end).order('submitted_at',{ascending:false}).limit(20),
  ])
  if(dailyJobs.error)throw Error(dailyJobs.error.message)
  if(manualJobs.error)throw Error(manualJobs.error.message)
  const jobs={data:[...(dailyJobs.data||[]),...(manualJobs.data||[])].sort((a,b)=>b.created_at.localeCompare(a.created_at)).slice(0,100)};
  if(answers.error)throw Error(answers.error.message)
  if(preview.error)throw Error(preview.error.message)
  return NextResponse.json({
   date,
   source_date:sourceDate,
   date_semantics:{campaigns:'Selected date is campaign run date (WIB); automated campaigns use H-1 as BigQuery data date',responses:'Submitted on selected date (WIB)'},
   campaigns:(jobs.data||[]).map(x=>({...x,file_name:x.file_name.startsWith('cvm_')?x.file_name:'cvm_'+x.file_name,export_parts:Math.ceil(x.total_batches/50)})),
   campaigns_truncated:(dailyJobs.data||[]).length===100||(manualJobs.data||[]).length===100,
   response_count:answers.count||0,
   response_parts:Math.ceil((answers.count||0)/1000),
   recent_answers:(preview.data||[]).map(x=>({
    submitted_at:x.submitted_at,selected_reason:x.selected_reason,additional_reason:x.additional_reason,optional_comment:x.optional_comment,
    customer_id:(Array.isArray(x.survey_invitations)?x.survey_invitations[0]:x.survey_invitations)?.customer_id||'',
    customer_name:(Array.isArray(x.survey_invitations)?x.survey_invitations[0]:x.survey_invitations)?.customer_name||'',
    phone_number:(Array.isArray(x.survey_invitations)?x.survey_invitations[0]:x.survey_invitations)?.phone_number||''
   }))
  },{headers:noStore})
 }catch(e){console.error('Dashboard error:',e);return respondError('Unable to load dashboard. Check database schema and Worker logs.')}
}
