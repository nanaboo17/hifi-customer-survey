# HiFi Low-Usage Survey — Google Apps Script Setup

The automation code is in [Code.gs](./Code.gs). It automates the previously supplied `population_query.sql` unchanged in eligibility logic, using the strict previous-day (H-1, Asia/Jakarta) usage snapshot (`window_end`). The Google Apps Script wrapper validates a recent data date, projects only the fields needed for HiFi, normalizes phone numbers, and deduplicates by billing account.

## 1. Required Supabase migration

In the Supabase project SQL Editor, apply in order (if not already applied):

1. `supabase/migrations/20261125_bulk_campaign_jobs.sql`
2. `supabase/migrations/20261130_daily_bigquery_campaigns.sql`

The second migration adds `campaign_date` and `source` to existing `hifi_bulk_jobs`, with a **unique index for one BigQuery job per data date**. Manual uploads remain supported.

**Never execute database mutations on a different project without verifying the project ID.** Database migration application is not performed through this repository commit.

## 2. Cloudflare runtime secrets

Add these **Runtime Variables and Secrets** to the HiFi Survey Worker, not build-only variables.

| Name | Value |
| --- | --- |
| `DAILY_INGEST_TOKEN` | Generate a random secret of at least 32 characters |
| `BULK_WORKER_TOKEN` | Generate a **different** random secret of at least 32 characters |
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `SURVEY_LINK_ENCRYPTION_KEY` | Must already be configured as required by the existing survey application |

`DAILY_INGEST_TOKEN` grants access only to the new API at `/api/automation/daily`. `BULK_WORKER_TOKEN` grants processing access to the existing `/api/upload/bulk`. Keep both secrets private and out of GitHub.

The existing processing endpoint and Cloudflare Cron Worker may both process ready batches. If the Cron Worker is not deployed, Apps Script processes them itself in resumable runs.

## 3. Apps Script and BigQuery access

1. In Google Drive, upload the exact supplied `population_query.sql` as a file. Copy the **Drive file ID**.
2. Open [script.google.com](https://script.google.com/) and create a project named **HiFi Survey Daily Automation**.
3. Paste `apps-script/Code.gs` into the Apps Script editor.
4. Add **BigQuery API (v2)** under *Services* (Advanced Google Services). Ensure the BigQuery API is enabled in the associated Google Cloud project.
5. Set the Apps Script project time zone to **Asia/Jakarta**.
6. In **Project Settings → Script Properties**, add:

| Property | Value |
| --- | --- |
| `BIGQUERY_PROJECT_ID` | `data-bi-prd-935c` |
| `BIGQUERY_LOCATION` | Your **actual BigQuery job location** (verify first; do not blindly use a sample region) |
| `POPULATION_SQL_FILE_ID` | Google Drive file ID from step 1 |
| `HIFI_API_BASE` | `https://hifi-customer-survey.nanastudyonly.workers.dev` |
| `DAILY_INGEST_TOKEN` | Exact same secret as the Cloudflare runtime secret |
| `BULK_WORKER_TOKEN` | Exact same secret as the separate Cloudflare runtime secret |
| `KATA_HEADER_IMAGE_URL` | Public HTTPS URL for your KATA header image |

The Apps Script executing Google identity must have permission to **run BigQuery jobs and read every referenced source table across projects**, plus access to the Drive SQL file. It is not enough to have permission on only one BigQuery dataset.

## 4. First test

Before scheduling:

1. Deploy the latest `main` version of the website through Cloudflare.
2. Verify the migration tables and the existing survey invitations/responses work.
3. In Apps Script, run `runDaily` manually once and authorize Google access.
4. Open the Apps Script **Executions** view. The process saves its current phase and pagination state in Script Properties as `HIFI_DAILY_STATE`. A continuation trigger resumes incomplete runs.
5. Open `https://hifi-customer-survey.nanastudyonly.workers.dev/dashboard`, choose the **execution date (today, WIB)**; the campaign card shows its **H-1 BigQuery data date**, and confirm the campaign count and downloaded KATA file.
6. Test several generated survey links with the correct fixed prefix `https://hifi-customer-survey.nanastudyonly.workers.dev/s/` before sending any real campaign.
7. Confirm the survey response is visible in the dashboard under its **submission date**, which can differ from the campaign date.
8. Only after the test passes, run `installDailyTrigger` once. It creates the daily trigger at approximately **07:00 WIB** (the exact minute is not guaranteed).

## 5. Reliability safeguards

- If BigQuery has **no usage records for yesterday (H-1, WIB)**, the run stops and does not fall back to an older `dt_id`.
- If the newest usage date was already completed, Apps Script skips it.
- BigQuery query results are sorted and unique by normalized billing account.
- Validity: `asset_name` required as customer name; primary `phone_num` preferred, `phone_num_2` fallback; normalized Indonesian WhatsApp phone number required.
- Maximum 500,000 valid customers per daily campaign.
- Data batches and state are resumable: a repeated append checks the exact customer values rather than creating duplicate records.
- All invitation tokens are generated server-side and stored encrypted; Apps Script **never** reads or generates the raw tokens.
- Apps Script execution has a typical **six-minute maximum**. The code processes bounded intervals and schedules continuation triggers rather than making one monolithic 500,000-row request.
- A completed daily campaign cannot be silently overwritten by a fresh extract with a different customer count. Such discrepancies need an explicit reconciliation procedure.

## 6. What the dashboard currently reports

- **Campaign**: Automated campaigns are displayed under **execution date (WIB)**, calculated as `campaign_date + 1 day`; the stored `campaign_date` is **BigQuery H-1 `window_end`**. Manual uploads are grouped by creation date (WIB).
- **Customer answers**: grouped by response submission date in Jakarta time, with downloadable CSV parts.
- **Cohort attribution**: associating a response with a *particular* campaign cohort (rather than by submission day) remains a separate reporting enhancement. Invitations may be reused across days, so do not assume every response belongs to the most recently created campaign.

## 7. Failure recovery

- Check Apps Script **Executions** and the Cloudflare Worker logs for errors. Fix the root cause, then execute `resumeDaily`.
- Keep the SQL source unchanged while an unfinished run is in progress; its BigQuery job is already pinned to a specific data date.
- Never delete `HIFI_DAILY_STATE` to force retry unless the partial campaign has been reviewed.
- A source SQL change can affect eligibility. Make policy changes in the Google Drive SQL file, then test the new query against a sample population before running it in production.

**Status:** Code and database migration are committed to GitHub, but this does **not** create a Google Apps Script project, add Cloudflare secrets, apply Supabase SQL, or grant BigQuery access. Those steps require authorized accounts.
