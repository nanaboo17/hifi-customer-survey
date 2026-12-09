'use client'
import {useCallback,useEffect,useState} from 'react'
import {CalendarDays,Download,FileSpreadsheet,RefreshCw,MessageSquareText,LockKeyhole,CheckCircle2,AlertCircle} from 'lucide-react'

type Campaign={id:string;file_name:string;created_at:string;campaign_date?:string|null;source?:string;total_customers:number;total_batches:number;status:string;export_parts:number}
type Answer={submitted_at:string;selected_reason:string;additional_reason:string|null;customer_id:string;customer_name:string;phone_number:string}
type Report={date:string;campaigns:Campaign[];campaigns_truncated:boolean;response_count:number;response_parts:number;recent_answers:Answer[]}
const localDate=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jakarta',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date())
const fmt=(n:number)=>n.toLocaleString('id-ID')
export default function DailyDashboard(){
 const [date,setDate]=useState(localDate())
 const [password,setPassword]=useState('')
 const [logged,setLogged]=useState<boolean|null>(null)
 const [report,setReport]=useState<Report|null>(null)
 const [loading,setLoading]=useState(false)
 const [error,setError]=useState('')
 const [language,setLanguage]=useState<'id'|'en'>('id')
 const t=(id:string,en:string)=>language==='id'?id:en
 const refresh=useCallback(async (day:string)=>{
  setLoading(true);setError('')
  try{
   const response=await fetch('/api/dashboard?date='+encodeURIComponent(day),{cache:'no-store'})
   const body=await response.json()
   if(response.status===401){setLogged(false);setReport(null);return}
   if(!response.ok)throw Error(body.error||'Unable to load dashboard')
   setReport(body as Report);setLogged(true)
  }catch(e){setError(e instanceof Error?e.message:'Unable to load data')}
  finally{setLoading(false)}
 },[])
 useEffect(()=>{
  const day=localDate();setDate(day)
  try{if(localStorage.getItem('hifi_admin_language')==='en')setLanguage('en')}catch{}
  void (async()=>{
   try{const r=await fetch('/api/upload/session',{cache:'no-store'});const data=await r.json();setLogged(!!data.authenticated);if(data.authenticated)await refresh(day)}
   catch{setLogged(false)}
  })()
 },[refresh])
 async function login(e:React.FormEvent){
  e.preventDefault();setLoading(true);setError('')
  try{
   const r=await fetch('/api/upload/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password})})
   const body=await r.json()
   if(!r.ok)throw Error(body.error||'Invalid password')
   setPassword('');setLogged(true);await refresh(date)
  }catch(e){setError(e instanceof Error?e.message:'Login failed')}
  finally{setLoading(false)}
 }
 const done=report?.campaigns.filter(c=>c.status==='complete')||[]
 return <main className="min-h-screen bg-[#f7f3f7] px-4 py-7 text-[#28152e]">
  <div className="mx-auto max-w-6xl space-y-5">
   <header className="flex flex-wrap items-center justify-between gap-3">
    <div><p className="text-xs font-black tracking-widest text-[#d41448]">HIFI SURVEY STUDIO</p><h1 className="text-3xl font-black">{t('Dashboard Campaign Harian','Daily Campaign Dashboard')}</h1></div>
    <div className="flex items-center gap-2">
     <a href="/upload" className="rounded-lg border border-[#d6cbd6] bg-white px-3 py-2 text-sm font-semibold">{t('Upload Manual','Manual Upload')}</a>
     <div className="flex rounded-lg border border-[#d6cbd6] bg-white p-1">
      {(['id','en'] as const).map(x=><button type="button" key={x} onClick={()=>{setLanguage(x);try{localStorage.setItem('hifi_admin_language',x)}catch{}}} className={'rounded-md px-3 py-1.5 text-xs font-bold '+(language===x?'bg-[#ed174c] text-white':'text-[#695e6b]')}>{x==='id'?'ID':'EN'}</button>)}
     </div>
    </div>
   </header>
   {logged===null?<p>{t('Memeriksa sesi admin...','Checking admin session...')}</p>:!logged?
    <form onSubmit={login} className="mx-auto max-w-md space-y-3 rounded-xl bg-white p-7 shadow-sm"><LockKeyhole className="text-[#ed174c]"/><h2 className="text-xl font-bold">{t('Login Admin','Admin Login')}</h2><input type="password" required value={password} onChange={e=>setPassword(e.target.value)} placeholder="Password" className="w-full rounded-lg border px-3 py-3"/><button disabled={loading} className="w-full rounded-lg bg-[#ed174c] px-4 py-3 font-bold text-white">{t('Masuk','Log in')}</button></form>
    :<>
     <section className="flex flex-wrap items-end justify-between gap-3 rounded-xl bg-white p-5 shadow-sm">
      <div className="space-y-1"><label htmlFor="campaign-date" className="text-xs font-bold text-[#6f6371]">{t('Pilih tanggal (WIB)','Select date (Jakarta time)')}</label><div className="flex items-center gap-2"><CalendarDays size={18}/><input id="campaign-date" type="date" value={date} max={localDate()} onChange={e=>{setDate(e.target.value);if(e.target.value)void refresh(e.target.value)}} className="rounded-md border border-[#d6cbd6] bg-white px-3 py-2 text-sm font-semibold"/></div></div>
      <button type="button" disabled={loading} onClick={()=>void refresh(date)} className="flex items-center gap-2 rounded-lg bg-[#4924ac] px-4 py-2.5 text-sm font-bold text-white disabled:opacity-60"><RefreshCw size={16}/>{t('Perbarui','Refresh')}</button>
     </section>
     <div className="grid gap-3 sm:grid-cols-3">
      <article className="rounded-xl bg-white p-5 shadow-sm"><FileSpreadsheet className="mb-3 text-[#4924ac]"/><p className="text-xs font-semibold text-[#746879]">{t('Campaign pada tanggal terpilih','Campaigns for selected date')}</p><p className="mt-1 text-3xl font-black">{fmt(report?.campaigns.length||0)}</p></article>
      <article className="rounded-xl bg-white p-5 shadow-sm"><CheckCircle2 className="mb-3 text-[#26890c]"/><p className="text-xs font-semibold text-[#746879]">{t('Campaign siap diunduh','Campaigns ready to download')}</p><p className="mt-1 text-3xl font-black">{fmt(done.length)}</p></article>
      <article className="rounded-xl bg-white p-5 shadow-sm"><MessageSquareText className="mb-3 text-[#ed174c]"/><p className="text-xs font-semibold text-[#746879]">{t('Jawaban diterima pada tanggal ini','Responses submitted on this date')}</p><p className="mt-1 text-3xl font-black">{fmt(report?.response_count||0)}</p></article>
     </div>
     <section className="rounded-xl bg-white p-5 shadow-sm">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2"><div><h2 className="text-lg font-black">{t('Download Campaign KATA','KATA Campaign Downloads')}</h2><p className="text-xs text-[#766a78]">{t('Tanggal dashboard adalah tanggal campaign berjalan (WIB). Data BigQuery menggunakan dt_id H-1.','Dashboard shows the campaign run date (Jakarta time); automated BigQuery uses H-1 data.')}</p></div></div>
      {report?.campaigns.length? <div className="space-y-3">{report.campaigns.map(c=><div key={c.id} className="rounded-lg border border-[#eae1eb] p-4"><div className="flex flex-wrap items-center justify-between gap-3"><div><p className="break-all text-sm font-bold">{c.file_name.startsWith('cvm_')?c.file_name:'cvm_'+c.file_name}</p><p className="mt-1 text-xs text-[#796d7c]">{fmt(c.total_customers)} {t('pelanggan','customers')} · {c.source==='bigquery'?t('Otomatis (BigQuery)','Automated (BigQuery)'):t('Manual','Manual')} · {c.campaign_date?t('Data tanggal ','Data date ')+c.campaign_date+' · ':''}{t('Status','Status')}: {c.status}</p></div><div className="flex flex-wrap gap-2">{c.status==='complete'?Array.from({length:c.export_parts},(_,part)=><a key={part} download href={'/api/upload/bulk?mode=export&job='+c.id+'&part='+part} className="inline-flex items-center gap-2 rounded-lg bg-[#26890c] px-3 py-2 text-xs font-bold text-white"><Download size={15}/>KATA {part+1}</a>):<span className="rounded-lg bg-[#f4edf7] px-3 py-2 text-xs font-bold text-[#796d7c]">{t('Belum siap','Not ready')}</span>}</div></div></div>)}</div> : <p className="rounded-lg bg-[#f8f5fa] p-5 text-sm text-[#796d7c]">{t('Belum ada campaign tercatat pada tanggal ini.','No campaign records found for this date.')}</p>}
      {report?.campaigns_truncated&&<p className="mt-3 text-xs text-red-700">{t('Daftar menampilkan maksimal 100 campaign.','Only the first 100 campaigns are shown.')}</p>}
     </section>
     <section className="rounded-xl bg-white p-5 shadow-sm">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-lg font-black">{t('Jawaban Survei Pelanggan','Customer Survey Answers')}</h2><p className="text-xs text-[#766a78]">{t('Dikelompokkan berdasarkan tanggal jawaban masuk (WIB), bukan tanggal pelanggan masuk campaign.','Grouped by response submission date (Jakarta time), not campaign eligibility date.')}</p></div><div className="flex flex-wrap gap-2">{Array.from({length:Math.min(report?.response_parts||0,1000)},(_,i)=><a key={i} download href={'/api/dashboard?mode=answers&date='+date+'&part='+i} className="inline-flex items-center gap-1.5 rounded-lg bg-[#ed174c] px-3 py-2 text-xs font-bold text-white"><Download size={15}/>{t('CSV Jawaban','Answers CSV')} {i+1}</a>)}</div></div>
      {report?.recent_answers.length?<div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead className="bg-[#f5eff6]"><tr><th className="px-3 py-2">{t('Waktu','Time')}</th><th className="px-3 py-2">Customer ID</th><th className="px-3 py-2">{t('Nama pelanggan','Customer name')}</th><th className="px-3 py-2">{t('Nomor telepon','Phone number')}</th><th className="px-3 py-2">{t('Alasan','Reason')}</th><th className="px-3 py-2">{t('Detail jawaban','Answer details')}</th></tr></thead><tbody>{report.recent_answers.map((a,i)=><tr key={i} className="border-b border-[#f0e9ef]"><td className="whitespace-nowrap px-3 py-3">{new Date(a.submitted_at).toLocaleString(language==='id'?'id-ID':'en-GB',{timeZone:'Asia/Jakarta'})}</td><td className="px-3 py-3 font-semibold">{a.customer_id}</td><td className="px-3 py-3">{a.customer_name||'—'}</td><td className="whitespace-nowrap px-3 py-3">{a.phone_number||'—'}</td><td className="px-3 py-3">{a.selected_reason}</td><td className="px-3 py-3">{a.additional_reason||'—'}</td></tr>)}</tbody></table></div>:<p className="rounded-lg bg-[#f8f5fa] p-5 text-sm text-[#796d7c]">{t('Belum ada jawaban pada tanggal ini.','No responses submitted on this date.')}</p>}
     </section>
     <p className="text-xs text-[#807587]">{t('Catatan: Dashboard ini menampilkan campaign yang tersimpan dan jawaban aktual. Penjadwalan BigQuery memerlukan aktivasi Apps Script dan integrasi kredensial. Jawaban dikelompokkan menurut tanggal masuk, bukan cohort campaign.','Note: This dashboard shows stored campaigns and actual responses. BigQuery automation requires Apps Script setup and credentials. Responses are grouped by submission date, not campaign cohort.')}</p>
    </>}
   {loading&&<p className="text-xs font-bold text-[#695e6b]">{t('Memuat data...','Loading data...')}</p>}
   {error&&<p role="alert" className="flex items-center gap-2 rounded-lg bg-red-100 p-4 text-sm font-bold text-red-800"><AlertCircle size={17}/>{error}</p>}
  </div>
 </main>
}
