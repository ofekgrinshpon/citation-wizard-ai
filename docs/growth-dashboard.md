# ReLex growth dashboard

The admin page loads **שיווק וצמיחה** on demand. The production build offers optional measurement on relexlm.com and www.relexlm.com. Measurement requires the server start time and an explicit browser choice. Checkout is independent.

## What the report means

- **Visits** are tab-scoped and counted once per event independently. A visitor can go straight to signup. Do not divide account counts by these counts to estimate conversion. Signup start is opening email signup or invoking Google after consent. Sent means the auth provider accepted a request or handed off OAuth. It does not prove that an account was created or verified. Browser navigation can drop these best-effort signals.
- **Accounts** are new, non-anonymous, non-deleted auth accounts created since the later of server activation or the start of the selected rolling window. The report excludes admins, the known +relex-test email alias, ReLex Test names and owner-managed private.growth_exclusions. Accounts with no reported events remain in the denominator. Auth confirmation comes from the database. Unlinked anonymous visits cannot reliably be excluded. All business metrics refer to this new-account cohort, not the full installed base.
- **Device and source** use the first linked session, preserving the guest category in the same tab. The source list recognizes utm_source=whatsapp_faculty, whatsapp, linkedin and selected search engines. No campaign strings are stored. Direct means no referrer was observed. Missing attribution stays unknown, including when verification happens elsewhere. Width bands at entry are under 768 CSS pixels, 768–1023 and 1024+. Devices are approximate. Signup method uses the linked auth provider, which can differ from the first method attempted.
- **Activation** requires a verified account, opening web quick citation, submitting a personal source, a displayed result classified complete and a successful clipboard write for the same operation. This measures a product action. It cannot establish legal correctness, time saved or manual copying. Exact built-in inputs after normalization count as examples even if typed. Inputs that differ are treated as personal unless their selection origin is unknown. Restored/edited replies, Word, bibliography, grouped input and the research assistant are outside this conversion measure. A clarification, warning, refusal or refunded response cannot by itself establish successful activation.
- **Within 24 hours** uses only registrations at least 24 hours old. The median covers all personal first copies in the cohort, including late copies. Funnel gaps are counts, not diagnoses. The separate activity panel counts independent account signals, including examples.
- **Return** requires another successful personal operation on a later Jerusalem calendar date within 7, 14 or 30 elapsed 24-hour periods from first copy. Each denominator includes only accounts observed for that entire period. Use the 60-day view to see mature 30-day observations. A dash means no eligible accounts.
- **Commerce** counts distinct accounts for each step. Offer visibility requires at least 25% in view. Redirect means an attempted handoff. Only settled orders with transaction and activation evidence in citation_pass_orders contribute to payer count and gross ILS. Multiple payments count once per account and all amounts are summed. No historical payment is inferred from a redirect, profile flag or plan. No changes to settlement, plan, quota, provider or debit behavior are needed.

## Data boundaries

Browser events require a separate opt-in on the landing, authentication or welcome screen, or at the top of /privacy. No choice is equivalent to no browser measurement. The choice is per browser and origin, versioned in localStorage with an in-memory fallback. Revoking it stops future events in open tabs sharing that storage and clears the current visit. Unmeasured accounts still count toward signup, verification and settlement totals. Missing events cannot establish abandonment. The client sends flat categories plus random v4 visit and operation IDs. It does not transmit source text, output, copied content, email, profile fields, URL, referral code or query strings in event fields. It uses the existing Supabase connection. Standard transport and auth metadata are outside this event schema. A guest visit can survive redirects using sessionStorage, expires after 30 inactive minutes or 24 hours, and is cleared from storage on login. Denied storage falls back to memory. Global Privacy Control and Do Not Track suppress browser events. This does not remove server-side auth and settled-order records from aggregate counts.

After login, the database obtains the account ID from auth.uid() to deduplicate, attribute and measure return. These records are pseudonymous, not anonymous. Four private tables, a restricted view, RLS and explicit revocations keep raw events out of the app. The admin RPC checks user_roles again and returns aggregate fields only. Narrow filters can describe very small groups. Do not share reports externally. Account deletion cascades through linked measurement rows. A daily pg_cron job relex-growth-expiry removes visits older than 64 days and their events, usually within 65 days of visit start. Verify the job and last execution after deployment. Anonymous writes share ceilings of 240/minute and 3,000/hour. A signed-in account can record up to 120/minute. Event-based measures may undercount because of opt-outs, traffic caps, navigation, network loss or blocked storage. Client events are not authoritative for billing, account creation or identity.

## Review and rollout

1. Review the updated sections 8–9 and the separate browser opt-in before activating a new environment. The policy version is recorded at signup independently of optional measurement.
2. After deployment authorization, check the target migration journal, presence of pg_cron, auth schema and payment schema, then apply 0019_growth_events once using the project's migration process. Keep the server gate disabled until the disclosure and browser controls are published. Verify the disabled state as an administrator and access denial for a regular account. Configure any extra test accounts through private.growth_exclusions using the database owner.
3. In an isolated test environment, enable the two gates and validate mobile and desktop flows, same-tab and separate-tab email verification, Google, failed requests and blocked clipboard. Check that no source fields or tokens enter the event table. Compare the report with known synthetic activity and check job scheduling. No real purchase is necessary.
4. Only with separate authorization for collection and updated disclosures, deploy the intended web build with VITE_GROWTH_ENABLED=true and set the database start time once at that release. Use the database owner's connection.

```sql
UPDATE private.growth_config
SET started_at = clock_timestamp()
WHERE singleton AND started_at IS NULL;
```

5. For an immediate stop, set started_at to NULL, then remove the client flag and rebuild. The disabled server drops new writes and withholds the report. Disable the client too to stop attempted calls and tab storage. Previously stored data continues to expire. Enabling again with a new start time creates a new reporting period. Rolling back the frontend does not require dropping tables or changing product data.

## Local checks

Run the focused tests with synthetic credentials for localhost. The PostgreSQL tests use PGlite, local fixtures for auth and the scheduler, the real reporting SQL and order schema, and execute the recorded cleanup command. They do not contact production.

```sh
VITE_SUPABASE_URL=http://127.0.0.1:54321 VITE_SUPABASE_PUBLISHABLE_KEY=local-qa-only \
  npx vitest run src/test/growth*.test.* src/test/quickHost.test.tsx src/test/stageBCallerIntegration.test.tsx
npm run build
```
