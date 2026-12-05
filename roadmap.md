# Roadmap — research → memo → draft handoff (legal-research-v2)

## Hebrew article real-layout readers + unverified suggestion (2026-11-30, local only)
- [x] Page-one running header (first 3 lines above the title), one author-bearing table/list despite page chrome, English author names via strict consonant-skeleton matching (full names only, Hebrew name kept).
- [x] Unverified search suggestion shown under an incomplete chat citation only, never filling the citation; same-work proposal only.
- [x] 370 article tests passed, 1 skipped (Node environment; jsdom canvas binding missing).
- [ ] Deploy citation-chat and live-check Adar, Friedmann, Peled, Birnhack — needs separate owner authorization.

## Hebrew article redirect/PDF reading (2026-11-30, local only)
- [x] Follow at most three validated same-host academic redirects; preserve final-source provenance and the existing two-discovered-URL budget. Admit discovery URLs from search_results and citations, not their generated facts.
- [x] Download complete PDFs only up to 512 KiB (never a truncated prefix); parse page 1 through the existing isolated worker, within the acquisition deadline. No OCR, retries, PDF metadata evidence, changed search logic or relaxed identity; unsupported/ambiguous headers stay incomplete.
- [x] 347 offline regressions passed, 1 existing skipped: acquisition, field grounding, actual citation handler, isolated-worker contract and real digital Hebrew synthetic two-page PDF. Only page 1 contributed 463/1977; page 2's 489/2026 stayed excluded. Automatic build OK.
- [ ] Deploy this exact reviewed revision and verify real article discovery/readability — requires separate owner authorization; no deployment, paid search, production reads or frontend publication in this turn.

## Hebrew article field grounding (2026-11-29, local only)
- [x] Bind quoted/unquoted multi-author input to exact source identity, preserving initials and full titles.
- [x] Accept identity-bound academic record snippets field by field; never generated publication fields or unsupported initial-name inference.
- [x] Rabin/Livni, Friedmann, Peled/Avraham and pinpoint/conflict regressions plus actual-handler fixture flows: 271 passed, 1 skipped in Node environment (default jsdom blocked by missing canvas binding); automatic build OK. No deployment or live citation.
- [ ] Neighbor suites `israeliPartyOpenWeb`/`foreignFreeformHandler` — blocked before tests by missing mocks for the already-imported `usReporterLocator`; 82 skipped, no production repair attempted.
- [ ] Verify actual live article retrieval — requires separately approved exact-revision deployment and live trial; synthetic records do not prove internet coverage.

## Hebrew article primary records and judicial backup (2026-11-27)
- [x] Add dedicated NLI article URL reads and explicit ScholarlyArticle/Highwire/labelled-record parsing, not a broad domain expansion; actual NLI markup remains unverified.
- [x] Accept only complete judicial publication tuples; bind abbreviated authors through direct records and prefer direct evidence; pinpoint 489–488 cannot donate opening page 489.
- [x] 283 offline tests passed, 1 skipped; automatic build OK. Deployed citation-chat after exact 79-file gate SHA-256 740c9229c6a47ba14837277c388e1f1b5d60fb3c58663d756817a5ed80ff0584; deployment submitted-source SHA-256 da48e1dcd8dc392a0bb3fa4a65bed5eedb6f73e1e21301c81cd021afafdd8b8c. No paid live search, secret access, production reads or frontend publication.
- [ ] Verify an actual NLI article record end-to-end — blocked: public NLI requests returned Cloudflare challenge; fixtures are synthetic and no dedicated live Friedmann NLI record was identified. No claim that the original live query is resolved.

## Bibliography publication (2026-11-26)
- [x] Add input-bound foreign decision/report choices; no search on selection and no unresolved row export. 307 offline regressions passed (1 skipped).
- [x] Deploy reviewed citation-chat package (submitted SHA-256 3a010d47de66bb7f1aa380f53ab0f02c65cefae8a8499d127ea716ebd714df11); live Friedmann search returned 200, preserved supplied journal but still lacked first page/year. Donoghue returned 200; subsequent live choice check blocked by current account quota. No quota changes or uncertain retries.
- [x] Requested site publication at https://relexlm.com after successful compile/basic security checks; completion is not yet confirmed.
- [ ] Complete live article evidence coverage — blocked on an identifiable publication record in discovery results; no raw provider snippets are retained.

## Hebrew journal articles (2026-11-26, local only)
- [x] Preserve partial supplied journals and bind unquoted identities to source records, never word-count guesses.
- [x] Read publication fields from the target academic record; generated JSON is never publication evidence. Reuse the existing second search for missing fields; public academic HTML only, no redirects or crawling.
- [x] Separate discovered issue metadata from Rule 24.6 presentation; preserve supplied and cached citations. Volume 39 is continuous; volume 5 is not assumed continuous, and low pages never prove restart.
- [x] Offline regressions for Brunner, Pelled, Friedmann and another journal, plus actual-handler fixture replay; no typo correction, deployment or paid calls. Live Sonar/actual-page coverage is not verified.

## Takbull one-time checkout (2026-11-24)
- [x] Accept the observed signed page callback (OrderStatus 3, Action null); 64 local payment tests passed; deployed only the page receiver and hash-gated settlement status guard, retaining service-only privileges.
- [x] Build purchase-specific pending orders and atomic, idempotent settlement.
- [x] Integrate paid source allowances without altering legacy plans.
- [x] Connect checkout and account purchase status.
- [x] Use owner-confirmed payment page https://paypage.takbull.co.il/3CxDl.
- [x] Verify documented completed/success status codes and local HMAC/ledger flow.
- [x] Deploy checkout and the dedicated page handler; enable administrator pilot only (83b7ebe4).
- [x] Local regressions: 61 server/payment and 10 account/UI tests; edge checks and automatic app compilation passed.
- [x] Authenticated owner checkout returned 200; own pending order read back through the UI; provider navigation was blocked (no payment). Forged return parameters did not grant a package; signed-out public checkout stayed closed.
- [ ] Verify the live dedicated-page payment and duplicate resend on the owner's account — requires Takbull to resend the signed callback after the status fix; no new payment requested.
- [ ] Public activation and site publication — blocked until the owner's live payment and duplicate-delivery check succeed.

## Word review fixes (requested Nov 10)
- [x] Foreign rulings from several countries: choose the country, then one new check.
- [x] Israeli rulings list: choice buttons instead of a "2." prefix; single numbered line loses its number.
- [x] Party-name check button on Israeli case cards in Word review.
- [x] Edit the text sent for checking and the proposed fix (also when empty).
- [x] Book year followed by notes no longer reported missing; short missing-detail wording.

## Product V1 scope
- [x] Hide the legal assistant tab from non-admins; default tab is uniform citation.

## Foreign free-form citations (offline only, each stage separately approved)
- [x] Stage 2: case location records grouped by decision, parallel-report choice.
- [x] Fix two Word footnote tests broken by auto-opened cards.
- [x] Stage 3: record-bound English choice buttons in chat, rejected after input edits (reports/foreign-freeform/STAGE3_RECORD_CHOICE.md).
- [x] Stage 4: gated free-form interpretation and handoff; live model stays off (reports/foreign-freeform/STAGE4_FREEFORM_INTERPRETATION.md).
- [x] Word review: ruling/report choice buttons, left-to-right English lines, typed decision year kept.
- [x] English party names: lowercase words capitalized; casing taken from the chosen record's verified title (same words only).
- [x] Friendly foreign source menu: simple kinds + country, advanced form folded, one box in chat.
- [ ] Reporter priority rule: blocked on an authorised edition-21 check.
- [ ] Canada/Australia online completion (federal cases + Acts) — plan awaiting approval.
- [ ] Case with no clear country: ask the user which country instead of returning an unrelated US/UK result.
- [ ] Country cues read by citation shape, not abbreviation alone (e.g. SCC is also an Indian reporter); ask when unsure.

## Unified pasted-citation infrastructure batch A (offline only)
- [x] Narrow C2 missing-label compatibility at 8ebf71f0: restore existing book/chapter caller labels; 14 fail-before, 566 focused / 4,049 full passed, 1 skipped; report updated; automatic compilation OK, explicit TS/Vite unrun; no replay/validation/IO changes. Stop for independent final QA.
- [x] Narrow C2 JSONB binding correction at de9f47d9: recursive canonical v2 checksum, exact-v1 compatibility; five fail-before/pass-after vertical/history cases; 615 focused / 4,028 full passed, 1 skipped; automatic compilation OK, explicit TS/Vite unrun; no deployment/live/DB changes.
- [x] Focused C2 authoritative book/chapter replay at 58231607: shared pure server/client rendering; authenticated, version/input/request-bound existing-content replay; 599 focused / 3,994 full passed, 1 skipped; automatic compilation OK, explicit TS/Vite unrun; no deployment/live/DB changes.
- [x] Narrow C2 retention-envelope correction at 1ce326a0: trusted source snippet projection; real UsageGuard → endpoint/API → history; 17 new / 416 focused / 3,969 full passed, 1 skipped; explicit TS/Vite remain external gates; no live/deployment/DB changes.
- [x] Final bounded C2 recovery correction at be955a5b: exact raw reparse and wire/manual checks; original year/publisher/section retained; focused 317 / full 3,952 passed, 1 skipped; automatic compilation OK; explicit TS/Vite independent gate and pre-existing retention-envelope compatibility remain documented; no D/live/deployment.
- [x] Narrow C2 wire correction at 2e4b11a6: complete local fields/exact spans separate from raw-bound wire; actual-handler/four-host gates; focused 432 / full 3,941 passed, 1 skipped; automatic compilation OK; explicit TS/Vite remain independent blockers; no D/live/deployment.
- [x] Narrow C2 correction at a66d3c56: edition presentation with exact evidence, distinct chapter/collection donors, unsupported-only missing fields local; focused 408 and full 3,915 passed / 1 skipped; report; no D/live/deployment.
- [x] Bounded C2 at 3d11a3e4: eligible existing book/chapter completion unified across chat/runner; actual-host semantic parity; 3,879 passed / 1 skipped; report and automatic compilation OK; no expansion D/deployment.
- [ ] C2 independent gate: separate explicit app TypeScript/Vite commands blocked by environment prohibition; report records automatic compilation and offline coverage, awaiting independent QA.
- [x] C1 independent gate supplied by user: 3,899 passed / 4 skipped, 64 probes, app TypeScript and explicit Vite build passed on reviewed baseline.
- [x] C1 correction at 4f34e462: terminal server book/chapter outcomes, independently rendered US partials, jurisdiction evidence conflicts, transient host metadata; full offline 3,766 passed / 1 skipped; automatic compilation OK. Report records separate explicit TS/Vite gate limitation; no C2/deployment.
- [x] Infrastructure C1 implementation/offline regression: shared strict partial acceptance and local/resolution parity; 3,752 passed / 1 skipped; report records compatibility limits. No C2 or deployment.
- [ ] C1 independent QA: separate explicit app TypeScript/Vite gate evidence unavailable under manual-command prohibition; review unbound historical recovery compatibility branch.
- [x] Narrow correction: effective-family conflicts and canonical lookup/response binding; actual-host/handler gates passed, full offline suite 3,426 passed / 1 skipped; no batch B. Separate app TypeScript/production-build evidence still blocked by harness visibility.
- [x] Infrastructure batch B: shared pure planner/resolver (`citationPlanner.ts`) used by Index, runCitation (Batch/Bibliography); baseline differential + host tests; full suite 3,727 passed / 1 skipped. Batch C (capability reconciliation) not started.
- [x] Shared versioned supplied-evidence contract, exact raw spans and safe jurisdiction routing.
- [x] Index initial/manual regeneration, runCitation/batch and pre-cache server guard; terminal outcomes never escape to generic providers.
- [x] Offline caller/server regressions and full suite (3,392 passed / 1 skipped); automatic compilation OK; bounded report recorded. Stop before batch B.
- [ ] Independent app typecheck/production-build gate: separate harness results are not exposed and manual commands are forbidden.

## Authorized book/chapter boundary correction (offline only)
- [x] Reproduce ambiguous comma chapter headings and numeric editor-only/collection titles through real callers (10 pre-fix failures).
- [x] Preserve ambiguous boundaries without inferred authors or pages; retain explicit metadata controls.
- [x] Focused 93/93; full 3,351 passed / 1 skipped; app typecheck and automatic build passed; bounded ledger updated. No next family.

## Stage 5 batch 2 — manuscripts/theses (offline only)
- [x] R17.2.1–17.2.2 parser/renderer, classification route, chat/batch wiring and tests; ledger updated.
- [ ] Remaining Stage 5 family batches (each separately authorized).

## Stage 5 batch 3 (offline only)
- [x] R16.5 nonconsecutive articles and R16.6 print newspapers — see reports/stage5-periodical-coverage.md.

## Current authorized Stage 5 D1a (offline only)
- [x] Extend US database/slip/pending decision preservation, rendering and existing classification axes.
- [x] Prove failing regressions, then exercise real chat and batch/local callers with mocked network.
- [x] Run focused/full checks and record a bounded coverage ledger; no deployment or next batch.

## Current bounded Stage A correction (offline only)
- [x] Restore named preservation fields across caller/recovery validation and rendering.
- [x] Close full-date, UK pinpoint, cached warning, suffix-year and constitutional-list gaps.
- [x] Run regression, focused and full offline checks; report remaining limitations without deployment.

- [ ] 1. Durable quote references (memo evidence may cite `quote_id`; server resolves to stored text)
- [ ] 2. Quote catalog in the rolling research state (survives compaction)
- [ ] 3. Coverage reflection: non-binding summary of unused read sources + available quotes
- [ ] 4-7. Agent-owned drafting brief (memo field → drafter), soft target length
- [ ] 8. Academic quality without `academic_context` (brief-driven)
- [ ] 9. Chapter role passed through (introduction/conclusion/abstract/body)
- [ ] 10. Telemetry (quotes, source utilization, brief, draft result)
- [x] CPU: pass-scoped span-normalization reuse in verifyMemo
- [x] CPU: incremental linear SSE framing in model.ts
- [ ] Budget-reservation feasibility (read-only answer delivered; not implemented)
- [ ] 11. Regression tests T1–T12
- [ ] 12. Acceptance run (Astra, same question) vs baseline 9d8998c1

## Status (handoff track)
- [x] Parts 1-11 implemented; 1196 tests + typecheck pass; legal-research-v2 deployed.
- [ ] Part 12 acceptance run — BLOCKED: run fb436e14 stopped with AI credits 402 (agent + drafter). Re-run once credits are topped up.

## Cost telemetry (citation/footnotes/bibliography)
- [x] Per-attempt provider cost events, mock tests, deployed
- [ ] Live 3+3+3 experiment (max US$5) — BLOCKED: waits for independent code review

- [x] V2 Responses SSE lifecycle fix (terminal-before-EOF, premature EOF fails, split frames)
- [ ] Deferred: checkpoint completed memo before verification + resume consumption
- [ ] Deferred: lease/fencing for common resume before any handoff retry

## Citation case-law lookup
- [x] Court-aware query, party follow-up, Option B (אר״ש) — offline tests pass
- [ ] Deploy citation-chat — waits for owner approval
- [ ] Live re-run of 1477-12-22 and 11487/03 — after deploy

## Foreign-source citations (Stage B corrective)
- [x] Caller-level style/warning/URL preservation (bibliography, batch, chat, research panel), R2.1(a) full-case roman typeface, literal-character escaping — offline tests pass
- [x] Stage C — shared foreign classification, picker in chat/batch/bibliography, local persistence (offline). Stage D/E not started.
- [x] Stage 5 batch 4 — books/chapters (editor-only, contributors, explicit publisher status, volume, pinpoints, italic in) — offline tests pass; `reports/stage5-book-coverage.md`

## Infrastructure D1 (offline, stopped for QA)
- [x] D1 rulepack manifest + shared manual-choice/lookup contract; AU/CA/DE/FR planned/disabled.
- [x] D1 independent gate supplied on 56411d7: full regression, actual hosts, TypeScript and production build.
- [x] Bounded AU/CA LOCAL slice: six exact templates, shared actual hosts, local saved/reloaded and zero-IO guards; 4,210 passed / 1 skipped / 0 failed (202 files); report updated; no completion/deployment.
- [ ] AU/CA local independent QA gate: separate app TypeScript/production Vite unavailable under manual-command prohibition; completion awaits owner gate.
- [x] D2 AU/CA grounded online completion for the six templates + "which country?" question (approved plan 2026-11-09); offline tests only.
- [ ] D2 saved-request rules in the database accept AU/CA (draft ready, not applied) — awaits owner approval.
- [ ] D2 citation server update + site publish + paid pilot — each awaits owner approval.
- [ ] D3 DE/FR templates + completion; FR Cass. oc./soc. table anomaly unresolved.

## Foreign free-form citations (plan 2026-11-07)
- [x] Stage 1 — edition/rules/permissions report; decisions recorded (ed. 21, gemini-3.8-flash parser, ≤2 searches/≤2 model calls).
- [x] Stage 2 — case location records, grouping by decision, parallel-report choice, decision vs report year, expanded UK reporters (search evidence), open search on irrelevant/partial results; offline 4,521 passed / 1 skipped / 2 pre-existing Word-flow failures. Report: reports/foreign-freeform/STAGE2_CASE_LOCATIONS.md. Stopped for review; no deployment.
- [ ] Stage 3 — English choice buttons bound to record ids; invalidate choice after input edit (awaits approval).
- [x] Stage 4 — gated free-form interpretation with source-span checks; live `google/gemini-3.8-flash` calls stay off. Report: reports/foreign-freeform/STAGE4_FREEFORM_INTERPRETATION.md.
- [ ] Reporter priority (Rule 10.3/T2) — BLOCKED: needs authorized edition-21 check.
- [ ] Pre-existing: 2 failing tests in wordFootnoteWorkflow.test.tsx (reproduced without Stage 2 changes) — awaits owner decision.

## Israeli party-name search
- [x] One open-web search when the legal databases find nothing; kept only if one page shows the exact case number with both parties; פ"ד still verified with trusted publishers (offline tests). Citation server updated 2026-11-09; site not yet published.

## Chat polish (2026-11-09)
- [x] Short English law names ("online safety act", "Data Protection Act") pass the send check.
- [x] Rule hints follow the source type: year hint (18.7) only on Israeli rulings; foreign sources get no Israeli hints.
- [x] Foreign classification card shows the main identification instead of a contradicting "not identified".
- [ ] Publish the site so these reach relexlm.com — awaits owner.

## Israeli primary-law publication accuracy (2026-12-05; review only)
- [x] Verify official catalog/PDF access and exact publication field mapping; seven enacted tuples, reusable numeric-ID import verified.
- [x] Implement one evidence-bound resolver across chat, bibliography, Word, and citation-chat; preserve short cites and supplied text.
- [x] Run authoritative-case and real-entrypoint offline tests; 47 task + 66 neighboring tests pass; review report in reports/israeli-legislation/REVIEW.md. Existing typecheck error and 170 legacy differential failures reproduced/untouched.
- [ ] Production rollout/runtime trial — blocked pending independent review and explicit owner authorization.
