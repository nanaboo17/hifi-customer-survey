# HiFi Survey daily automation design

## Grounding
- Source SQL: `population_query.sql` provided by campaign owner. Its `end_date` is the latest `dt_id` in `data-bi-prd-935c.bi_dm.ftth_risk_subs_usage` in the preceding ten days, and `start_date=end_date-2 days`. Only customers with **3 consecutive active low-usage dates** and an **active, not-low-usage preceding day** qualify.
- Exclude incident/outage population, OWS outage, network complaint, existing Freeze Bill, and ONT LOS according to the supplied SQL.
- The source also joins latest subscriber and invoice metadata. **Do not alter these eligibility rules when scheduling.**
- `SAVE CAMPAIGN.xlsx` defines the eight KATA columns in this order: `phone_number,header_type,header_text/link,body1_type,body1_text,body2_type,body2_text,cta_website_variable`.
- The CTA website fixed prefix must be `https://hifi-customer-survey.nanastudyonly.workers.dev/s/`; the variable is the random token.

## Production daily job (not yet connected)
1. Run the supplied SQL in a GCP service-account job after upstream usage-data refresh.
2. Fail the run if the latest usage date is absent, stale, or already processed; do not mislabel the extract with the current clock date.
3. Materialize an immutable snapshot by `window_end` (the data date), one row per normalized billing account.
4. Map the snapshot to `customer_id=ba_norm`, `phone_number` from verified `phone_num` with approved `phone_num_2` fallback and **verified customer name field**. The supplied query has `asset_name`, but the owner must confirm whether it is a customer's name; do not assume.
5. Validate WhatsApp numbers, remove duplicate BA rows, and record exclusions/errors. Use 500-row durable batches for invitation generation.
6. Reuse a valid customer invitation when policy permits, never expose raw tokens to an unauthenticated dashboard. Maintain a cohort mapping `(window_end, customer_id, invitation_id)` so later survey responses can be attributed to the original data date.
7. Store each completed day's KATA files privately in parts; set status READY only once all parts are durable. Admin downloads by `window_end`.
8. Aggregate and export survey responses by either `window_end` cohort date or `submitted_at` response date. Show both filters explicitly.
9. Retain historical campaign files and counts; reruns must be idempotent and produce no duplicate invitations or cohort members. Establish a retention policy for customer PII, files and tokens.

## Available now in GitHub
- `/dashboard`: authenticated calendar-based viewing of **existing bulk campaigns by creation date** and **survey responses by submission date (WIB)**; downloadable stored KATA exports and response CSV.
- `/upload`: manual bulk upload and generation, still available.
- `/api/dashboard`: backend date-scoped reporting and response exports.
- Eight-column KATA exports matching the workbook, with normalization of legacy ten-column stored rows.

## Remaining activation work
- Production deployment from GitHub to Cloudflare.
- Authorized GCP/BigQuery service-account execution or scheduled-query/Cloud Run integration.
- Database schema for persistent campaign data-date snapshots and invitation-cohort membership, plus private storage/retention controls.
- Confirm the customer-name source, primary/fallback phone validation, source-table freshness SLA, run schedule, campaign resend rules and permitted token renewal.
- End-to-end test with small population, date rerun, duplicate customer, late answer, expired link and 500,000-row load.

**Do not advertise the dashboard as a live automated daily BigQuery extract until those connections and tests are completed.**
