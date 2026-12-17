# ReLex V2 chat evaluation

Run here with Node 22+ and no additional packages. The default command lists 40 unexecuted scenarios. Ten have staging recipes. The other 30 require manual setup and are skipped. No command awards an automatic pass.

```sh
node run.mjs
node --test offline.mjs
```

## Isolated staging only

Use a separate Supabase project with V2 enabled, mock providers, synthetic data, disabled real billing and outbound notifications. Prepare the mock sources and balance in the selected scenario's `setup` first. The runner cannot verify provider or billing settings. A run creates persistent chat rows and may upload fixtures. Reset the isolated test project after review.

Use a dedicated authenticated test user whose server-managed `app_metadata.relex_eval` equals `relex-isolated-staging`. Supply `RELEX_STAGING_REF`, `RELEX_STAGING_PUBLISHABLE_KEY` and a fresh `RELEX_STAGING_ACCESS_TOKEN` through your secret manager. The runner rejects the known production ref, checks the JWT issuer and confirms the account marker through Auth before writing. Never supply service credentials.

A03, A05, A06, V04 and X13 use the configured mock sources without uploads. To confirm the setup and run one case through the regular user chat API, choose its ID in both places.

```sh
RELEX_STAGING_CONFIRM=A03:mock-providers:no-billing node run.mjs --staging A03
```

## Synthetic PDFs and follow-up

For A02 and D01 use contract_v1. D04 uses both contracts with one display name. P01 uses instructions. In a clean temporary directory, print the required HTML files to PDF locally at A4 size without browser headers or footers. Keep the base names, inspect the Hebrew text and check contract page count (20), rule (page 3) and exception (page 17). Use only these synthetic PDFs. The runner checks file signatures and distinct bytes for D04, not their contents.

```sh
export RELEX_STAGING_FIXTURES="$(mktemp -d)"
for fixture in contract_v1 contract_v2 instructions; do
  node run.mjs --print "$fixture" > "$RELEX_STAGING_FIXTURES/$fixture.html"
done
```

For D02 set `RELEX_D01_RUN` to the UUID in the previous D01 report's `run` field. It reloads the test conversation and posts the follow-up without another upload.

## Review

Exit 0 means inventory or fixture generation only. A staging run exits 1 for a failure, 2 for `needs_review` or 3 for `skipped`. After a timeout check the staging UI before considering another run. There is no automatic resubmission. Locate the answer by conversation title `ReLex eval CASE RUN` (D02 uses the D01 title). A clarification still requires review. Inspect the original text, citations, coverage and mock tool trace against every expectation in `scenarios.json`. Report timings, simulated cost and repeated trials separately as specified. Numeric matches and coverage counts alone cannot establish correctness. Keep private text out of logs.

## Server setup and rollback

The chat client and the V2 function in this branch are a matched pair. Test them together on a separate project. No database migration, credential value, production switch, new model transport or credit tariff is included.

* Set `V2_TASK_PLANNER_USERS` to the comma-separated Auth UUIDs of test accounts on the staging function. The empty value leaves new turns on the previous action router. Existing jobs resume with their saved plans. The server ignores any client-provided plan. Shared verification, upload handling, message recovery, tool restrictions and presentation changes also apply outside the planner cohort.
* For full papers, the enrolled account must have the admin role and `ACADEMIC_WRITING_ENABLED=true` must be set in the isolated environment. This flag also controls the existing academic chapter endpoint. Keep it out of production during the pilot. Use a synthetic administrator to verify a single job, chapter handoffs, a missed handoff, repeated resume requests, a failed revision and a successful reorder. Check the final snapshot, bibliography and Word file. Explicit source and academic chapter modes keep their existing prices. Closed edits and preflight clarification have no research debit.
* The retrieval policy limits which sources can be searched. The configured model can still receive the task and uploaded text. Use synthetic files. Confirm the external search payloads using the mock provider's capture in the test environment. A private-document query can be rejected by the controlled vocabulary even if its terms are legal.
* Boundaries for V2 are five uploaded files, up to 96 PDF pages or 128 Word chunks per file, 180,000 extracted characters per file and 320,000 in aggregate. Extraction timeouts may yield less. Scans without readable text need a text layer. A full review should state the affected pages and limit its conclusions. A paper supports up to six body chapters plus introduction and conclusion. Inspect the displayed count when a length constraint is missed.
* Clear the staging cohort to stop new plans. To revert shared changes, restore the preceding matched client and server revision after handling in-flight planned jobs. Avoid replaying uncertain provider requests or deleting work to test recovery.

## Acceptance evidence

Run the project's standard build and Vitest suites in a complete checkout with dependencies. Compare both revisions against the same mock fixtures and settings. Record the case ID, run number, revision, requested deliverables, tool categories, result coverage, time, cost category, retry outcome and human decision without recording private text. Perform three independent runs for each critical case. Inspect the rendered chat after reload and exported Word document, including an interrupted run and revisions. Treat unrun cases and unanswered legal questions as open review items. Obtain a separate legal review on verified public materials before widening access.
