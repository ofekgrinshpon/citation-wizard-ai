# Israeli primary-law publication accuracy — independent review

## Release boundary

- Baseline verified before edits: `c5a6190bab2d8056cbc852c94cf9c855b424bd75`; initially clean working tree.
- This package is review-only: no backend deployment, frontend publication, database/schema/configuration/domain changes, secrets inspection, customer-document access, or paid model/search requests.
- Existing accounting functions and Word approval/export implementation are unchanged. New local results use the hosts' existing local-accounting boundary; backend results use the existing execution claim/settlement boundary. No quota, price, balance, or permission rules were changed.

## What changed

1. `supabase/functions/_shared/israeliLaw/catalogImport.ts` validates one **enacted** official catalog record and its related official Gazette PDF. Series, issue, printed opening page, enacted title, Hebrew/Gregorian year, instrument kind, record ID, and provenance remain one indivisible tuple.
2. `israeliLaw/catalog.json` is a checked-in snapshot of seven actually read public catalog records, not inferred facts from `legal_documents`, user input, or Sonar. Each carries the exact enacted-PDF relation and access timestamp. Current-original eligibility comes from a same-title `KNS_IsraelLawName` / `KNS_IsraelLaw` relation; an explicit year selects that edition even when repealed.
3. `israeliLaw/resolver.ts` separates a leading section pinpoint from publication; original publication requests cannot use a short cite instead. Rule 4.2 current-law section references remain short. Supplied publication citations stay unchanged with an explicit non-verification warning. Unknown editions/amendments are visible incomplete; ambiguous originals ask for the year. No automatic old-law, bill, amendment, or repeal-entry substitution.
4. The existing shared `planLocalCitation` production entrypoint handles Quick Cite, Bibliography and Word; all primary-law cache shortcuts in Index initial/edit/fuzzy paths and runCitation are bypassed. `citation-chat/index.ts` independently re-derives the same result before generic verified-source lookup and terminates after existing usage claim, before providers. Unparseable explicitly classified primary-law input is also terminal; primary laws cannot use the old Sonar publication hint.
5. `scripts/import-israeli-law-catalog.ts` provides reusable selective official ingestion using numeric catalog record IDs only. It emits a reviewable snapshot to stdout; it never writes app files or a database. Fixed official host, no redirects, credentials omitted, strict content type/status/final URL, declared/streamed size bounds, and deadline follow the existing `bookCrossrefRoute.ts` defensive acquisition pattern. No runtime URL destination comes from the user.

## Actual official access and mapping

Verified public access in this task (2026-12-05): OData `$metadata`, selective records, document relations and all seven law PDFs returned **HTTP 200**. The old `main.knesset.gov.il/.../2000294` webpage returned **247**, not a usable law record, and is not an evidence donor.

Important discovery: `KNS_Law` did **not** expose these originals under the attempted exact-title searches. Their authoritative enacted tuples are in `KNS_Bill`, with `StatusID = 118`, `PublicationSeriesDesc = ספר החוקים`, and an enacted `Name` (not הצעת חוק). `MagazineNumber` is the issue; `PageNumber` is the printed opening page; `Number` / `PublicationSeriesFirstCall` refer to bills and are never used. `KNS_DocumentBill` binds the same `BillID` to `GroupTypeDesc = חוק - פרסום ברשומות` and an `_lsr_` PDF. The schema, actual values, and document relations were read, not assumed from field names.

| Instrument | Enacted catalog ID | Gazette issue | Opening page | Official PDF |
|---|---:|---:|---:|---|
| Uniform Contracts, 1982 original | 147393 | 1068 | **8** | https://fs.knesset.gov.il/10/law/10_lsr_208383.PDF |
| Uniform Contracts, explicit 1964 original | 147388 | 418 | **58** | https://fs.knesset.gov.il/5/law/5_lsr_208379.PDF |
| Uniform Contracts amendment 5, 2014 | 400509 | 2484 | **109** | https://fs.knesset.gov.il/19/law/19_lsr_306610.pdf |
| Agency, 1965 | 148763 | 462 | **220** | https://fs.knesset.gov.il/5/law/5_lsr_209709.PDF |
| Gift, 1968 | 149914 | 529 | **102** | https://fs.knesset.gov.il/6/law/6_lsr_210199.PDF |
| חוק השומרים, 1967 (“Guardians” in brief) | 148755 | 496 | **52** | https://fs.knesset.gov.il/6/law/6_lsr_209701.PDF |
| Inheritance, 1965 | 147468 | 446 | **63** | https://fs.knesset.gov.il/5/law/5_lsr_208455.PDF |

Six supplied PDF first pages were text-extracted locally to check enacted titles/years (the amendment Gazette cover also explicitly lists issue 2484 and opening page 109). Original publication locators are established by their complete same-record catalog tuples; arbitrary numbers in PDF bodies or `legal_documents` are not evidence. Bill 676/page 52 cannot pass the enacted-series/document-relation gate. Inheritance's 63 is accepted only for its own identity. The old Uniform Contracts repeal page 12 is never used.

The reusable importer was executed against all seven IDs and successfully emitted seven complete validated official records with the exact issue/page pairs above. This is a bounded official catalog import, **not** a claim of nationwide runtime lookup coverage.

## Test evidence

Final combined run: **10 files, 113 tests passed**; no model/provider or production request.

New task acceptance: **47 passing tests**:
- `israeliLawPublication.test.ts`: 31 — all authoritative tuples, exact original vs short section, 1964/1982 separation, amendment separation, Hebrew/year conflict, ambiguous/lone repealed original, preserved user locator, user URLs, wrong bill/PDF/record, arbitrary document-body numbers, shared host planner parity.
- `israeliLawHandler.test.ts`: 11 — actual compiled citation-chat and actual usage guard, synthetic authenticated account/DB/provider boundaries; all seven formal locators, unknown and unparseable primary-law requests, preserved supplied page, short current-law pinpoint. Zero provider calls; existing settlement completes.
- `israeliLawEntrypoints.test.tsx`: 4 — actual Index Quick Cite formal and short paths, actual BibliographyGenerator + provider + runCitation intake/add/readback, actual WordFootnoteWorkflow + runCitation proposal/approval/export. Poisoned cache page 12 and provider boundary are bypassed. Word export includes only the approved note.
- `israeliLawWordRoundtrip.test.ts`: 1 — real synthetic DOCX parsing/rewriting/readback; approved note gets page 8, unapproved note and main document XML remain unchanged.

Neighboring regressions: **66 passed** in `citationPlannerC2` (24), `stageBBibliographyCaller` (14), `wordSourceQuota` (7), `wordSourceQuotaRoundtrip` (1), `foreignArticleDigitalCommons` (12), `ukSupremeLocator` (8).

Separately, `citationPlannerBatchB.test.ts` has **170 failures / 131 passes**. An isolated archive of untouched baseline `c5a6190b` reproduced the **same 170 failing test names / 131 passes**. Those failures were not edited or represented as passing.

Test environment: the installed optional canvas native binding is missing, preventing default jsdom initialization. DOM runs used a temporary `/tmp` Node loader treating optional canvas as unavailable; no dependency or project configuration changed. There are existing React act/router warnings. Pure task tests also passed under the Node environment.

Automatic diagnostics still report the **pre-existing** `src/test/foreignArticleDigitalCommons.test.ts:42` optional `parsedFields` type error from PR #47. No new diagnostic appeared in the latest automatic check; the unrelated error is untouched. Manual app builds/typechecks were not run (environment workflow prohibits them). This is **not a globally green release gate**.

## Runtime status and rollout needed

- **Verified:** real public official records/PDF access and reusable import; actual production resolver and compiled handler offline; actual authenticated-state host workflows with mocked external boundaries; real synthetic Word byte-preservation/readback.
- **Not verified:** deployed backend, published frontend, live account accounting, or live end-to-end production citations. None was run or claimed.
- Required before rollout: independent review of the commit, catalog field/instrument mappings and tests; resolve or explicitly disposition the pre-existing typecheck/differential-suite blockers separately; exact reviewed SHA/clean-tree check and separate owner approval.
- Backend rollout: deploy **citation-chat only**, including bundled `israeliLaw` JSON/shared imports. Frontend rollout: publish the same reviewed snapshot, since the shared local planner and cache bypasses must reach all three hosts. No migration or secret/config change required. Neither rollout was attempted.

## Coverage and remaining edge cases

- Snapshot covers the seven records above only. Other primary laws/originals/amendments stay incomplete or preserved with warnings; they do not trigger model publication completion. Expand through official numeric-ID ingestion and independent review, not bulk borrowing from `legal_documents`.
- Current-original status is a dated catalog snapshot, not real-time temporal-validity verification; refresh/review before later releases. An unspecified original with multiple editions is deliberately unresolved.
- One leading numeric section/range with optional subdivision is supported. Complex/trailing/multiple pinpoints, unsupported wording, basic-law locators without a Gregorian year, new/consolidated versions, unnamed amendments, multiple laws, and URL-bearing inputs are safely preserved rather than guessed. No grammar expansion for unrelated instruments was included.
- Supplied publication citations are deliberately preserved and marked not independently verified, including incorrect supplied pages. This task corrects generated publication completion, not silent editing of existing citations.

## Preview-required test-only follow-up

The legislation package above was committed as `8f207f59376c8b5cc71597c9fc7803906902d0fa`. After that commit, the preview required fixing the pre-existing PR #47 type error before finishing. A separate follow-up adds an explicit missing-fields guard and passes the narrowed `parsedFields` object in the Digital Commons test only; no production article logic changes. All 12 Digital Commons tests passed again; the automatic preview diagnostic at 2026-12-05T16:45:55Z reports `build OK`. The 170 reproduced legacy differential failures still remain outside this task.

## Runtime discovery after the review gate

Unseeded exact primary-law requests now reach the server from Quick Cite, Bibliography and Word. The old seven-record snapshot is only the local fast path. Runtime lookup queries the public Knesset catalog by title and version; a matching enacted bill requires its Gazette document, while a consolidated enactment follows the IsraelLawName relation to KNS_Law and KNS_DocumentLaw. Partial, oversized, redirected, mismatched, ambiguous or unavailable responses do not donate publication fields. No runtime request is sent for an unparseable or supplied locator. No migration or new credentials.

The reusable smoke check read live Knesset records for Penal Law (1977), Gazette 864 p. 226; Contracts (General Part), Gazette 694 p. 118; and Penal Law Amendment 137, Gazette 2779 p. 230. The app entrypoints and compiled server handler were checked offline at their transport boundaries. Word still exports only approved notes. This is not a production smoke test. Exact Hebrew-title coverage, KNS_Bill primary laws/amendments, and KNS_Law type 6002/subtype 6041 are intentionally bounded; secondary legislation and additional KNS_Law subtypes are not claimed.
