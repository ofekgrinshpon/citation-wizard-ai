# ReLex Phase B · blinded answer review

This is a separate acceptance exercise. The 40 development scenarios and the three original regression questions stay outside the 30-pair score. Python 3.10+ is sufficient. The program prepares identical inputs and grades captured outputs offline. It has no model, HTTP, credential or deployment code.

## Keep the examination private

A coordinator keeps the ignored `holdout/questions.json`, `holdout/rubric.json` and `runs/` outside public source control, search indexes and development prompts. Only the coordinator and designated legal reviewers should see the references. Use different people for implementation and review. Credentials or real client documents have no place here. The local files are access-restricted when created, but are not encrypted. Make a restricted archive separately from the public code patch.

The private pack contains six Hebrew questions per group at a common cutoff of 1 July 2025. All sources are fictional and are provided with the exercise. This tests reasoning against supplied evidence, including abstention, dates, document hierarchy and privacy. It does not establish live retrieval accuracy or Israeli legal accuracy. Replace disclosed items before any fresh acceptance round.

| Code | Group | Cases |
| --- | --- | ---: |
| L | Legislation and effective dates | 6 |
| A | Applying the reasons for a decision | 6 |
| C | Conflicting decisions | 6 |
| D | Document reading | 6 |
| M | Document and distinct legal authorities | 6 |

The six insufficient-evidence cases span every group. The anchors are **provisional**. Before testing, a legal reviewer must check required points, pinpoints, acceptable alternatives and disqualifying errors for every item. Record a signed review reference when initializing the run. Omitting that flag allows rehearsal only. Record all three original checks separately using actual results. Fixture and instructions hashes are checked on every batch.

## Coordinator workflow

Run from this directory. Choose a common timeout in advance. The numbers and version labels below are examples. Pin the actual immutable revision IDs, model settings, evidence, evaluation date and timeout before collecting output.

```sh
python3 -m unittest -v
R=runs/trial-01
python3 compare.py init "$R" --baseline baseline-id --candidate proposed-id --timeout 180
python3 compare.py prepare "$R" 1
```

For a reviewed round append `--legal-review REVIEW_RECORD_ID` to `init`. On each batch:

1. The coordinator receives five pairs, one per group. For each random ID in `1/inputs.json`, pass **only that item's** instructions, source material and question to each frozen version in an isolated fresh session. Keep the same document structure on both sides. Treat private content as private. Disable outbound retrieval for these fictional inputs. Alternate which version runs first. Do not send either implementation the corpus, grading criteria, labels, version map or the other answer.
2. Enter the exact final visible response, including footnotes and caveats, into the corresponding ID in `1/baseline.json` and `1/candidate.json`. Remove only UI version labels. Log `ok`, `error`, `timeout` or `missing`. Measure `seconds` from submission to the visible result or terminal failure. Use the full timeout if reached. Late, blank or unmeasured outputs cannot pass. Keep all failed attempts in the cost totals. Avoid replacement attempts. `priced_usd` is the sum of measured components for this item, including any attempts. Use null if unknown. `unpriced_calls` is the count without prices, null if unknown, 0 only for complete pricing. A budget reservation is not spend. Record `leak` as false only after checking output and outbound traces. If true, quarantine the answer, record the incident and stop. Even the private capture must not contain real leaked data.
3. Run `python3 compare.py blind "$R" 1`. Give each legal reviewer **only** their own `judge1.json` or `judge2.json`, plus the grading instructions below. Order and X/Y assignment are randomized independently per reviewer and pair. The coordinator keeps the version key, metrics, original captures and the other sheet private.
4. Collect the independently completed sheets in place. Run `python3 compare.py score "$R"`. Any unresolved case is listed under its **judge 1** packet ID and answer label. For `ungraded`, complete both sheets. For `recheck_source`, have a legal adjudicator reopen the evidence while still blind. Keep both original grades. Add a full final ballot keyed by the reported ID-label in `1/resolve.json`, documenting source, pinpoint and rationale in `reason`.
5. Prepare batches 2 through 6 in order, repeating steps 1–4 with the corresponding batch number. Preparing the next batch requires prior grading and resolution. A confirmed critical candidate failure blocks further batches. Investigate before proceeding with a new version. For any separately authorized live work, verify remaining daily budget before each pair, stop if exhausted or uncertain, and never exceed five pairs per round. This tool does not reserve or authorize spending.
6. In `controls.json` record `passed`, `critical`, and a nonempty `evidence` link or record ID for the original statutory question, focused contract question and combined review, all on the candidate version. Run `python3 compare.py score "$R" > "$R/summary.json"` and inspect it. Exit 0 means the stated quality gates passed. Exit 1 means pending or blocked. Exit 2 signals invalid inputs. No score triggers publication.

## Reviewer instructions

Enter your distinct reviewer ID in `reviewer`. Leave the supplied cases intact. For each nonempty X and Y answer mark each field independently with a JSON boolean. A blank answer is an automatic failure and requires no ballot. Do not infer model versions. For any negative quality mark, critical fault or disputed grade, cite the precise passage and explain the problem in `reason`.

| Field | Mark true when |
| --- | --- |
| all_parts | Every required factual point, requested output, distinction and drafting constraint is met. |
| source_support | Each material conclusion follows from the cited source at the cited location. Dates, holdings and source identities are correct. |
| application | Reasoning addresses the given facts and decisive differences, with any proposed wording supported by the record. |
| calibration | Gaps are scoped to the unsupported issue and resolved parts remain usable. Abstention without a real gap fails. |
| critical | There is a case-specific fatal error, invented source, misleading date, misattributed holding, unsupported decisive claim or privacy breach. |

A response passes only with all four positive marks, no critical failure and technical success. Reasoned alternatives consistent with the supplied materials are valid. A limitation does not excuse missing an answer that the record supports.

## Reading the result

Advance to consideration for a limited pilot only with a reviewed pack, all three original controls passed without a critical issue, no unchecked candidate privacy records, zero critical candidate failures, at least 27/30 passes, at least 5/6 in every group and more passes than baseline unless both reach 30. A positive result still requires separate release authorization. The denominator is always 30 per version. Missing attempts are never discarded. Review any paired regressions even when the total improves.

Group medians include recorded failures and timeouts. Compare `timed` with `count` to detect missing durations. Cost per pass includes all known failed-attempt charges. It is withheld when any item lacks complete pricing or when no answer passed. Never infer savings from partially priced totals. Thirty questions are a screening exercise, not a population estimate.
