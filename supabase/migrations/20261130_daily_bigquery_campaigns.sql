-- Required before enabling daily Apps Script ingestion.
-- Keeps manual uploads working while identifying automated campaigns by their BigQuery data date.
alter table public.hifi_bulk_jobs
  add column if not exists campaign_date date,
  add column if not exists source text not null default 'manual';
create unique index if not exists hifi_bulk_jobs_automated_day_unique
  on public.hifi_bulk_jobs(campaign_date) where source='bigquery' and campaign_date is not null;
create index if not exists hifi_bulk_jobs_campaign_date_idx on public.hifi_bulk_jobs(campaign_date);
alter table public.hifi_bulk_jobs drop constraint if exists hifi_bulk_jobs_source_check;
alter table public.hifi_bulk_jobs add constraint hifi_bulk_jobs_source_check
  check (source in ('manual','bigquery'));
-- No anon/authenticated access: existing hifi_bulk_jobs RLS and grants remain in place.
