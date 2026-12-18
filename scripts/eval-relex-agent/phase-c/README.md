# ReLex C1–C3

Base revision on GitHub is `172a5561e84a40eb5c257d5d653d9d3d81c71802`.
The runtime changes belong to `legal-research-v2`. No migration, transport switch, model selection, access change, spending limit or scheduled job is included.

## What changes

- C1 can verify two to four complementary passages for a single proposition in the same public statute or judgment. Each must already have passed identity, body and span checks and received an individual partial verdict. A separate reviewer must confirm the entire claim and the contribution of each member. The group stays intact through temporal review, application, coverage and citations. A concurrence can support attribution of agreement only.
- C2 returns gaps in the rendered answer, rejected claims and reasons for lost text to the original agent. It can split or narrow propositions, reuse evidence or gather more within remaining capacity. One continuation gets up to three model turns including submission. The last turn is for submission only. After the 75-second point of the current worker invocation the optional continuation cannot start or enter re-verification. This is an admission check and does not cancel an in-flight provider request.
- C3 checks the rendered text against the original question, plan and clarifications. A new answer must pass verification and the temporal, application, citation and delivery checks, answer at least one missing issue and preserve previously answered issues. A malformed audit cannot authorize replacement. An ambiguous native dispatch is still a run failure requiring the existing reconciliation flow.

Agent-authored answers and reviews are eligible. Source packs, academic chapter workflows, separate drafting and pinned provider pilots are excluded. A new prompt invites the agent to choose appropriate evidence without a subject-specific script.

## Offline checks

From an installed development checkout, run the focused fixtures with `npm test -- src/test/jointEvidence.test.ts src/test/jointEvidenceConsumers.test.ts src/test/temporalJointSupport.test.ts src/test/verificationForensics.test.ts src/test/verificationTelemetryPrivacy.test.ts src/test/answerCorrection.test.ts src/test/finalAnswerAudit.test.ts src/test/legalResearchV2.sourceFinalization.test.ts src/test/agentContinuity.test.ts`. The fixtures use synthetic documents and mocked model behavior. They do not estimate legal accuracy or billed cost.

## After separate deployment and test approval

Use the ordinary administrator route with the same model, effort and permissions for every question. Record all initiated runs including failures. Repeat the two prior questions unchanged and use two fresh ones from other legal fields. Inspect the primary texts independently. For each material issue record what was found, what was read, which exact paragraphs support it, what survived verification, and what the end user saw. Check adverse authority, limitations, fact application and unjustified omissions. Distinguish search failure from loss after retrieval. Treat four questions as a pilot.

- Inspect `final_answer_review` for coverage before and after, affected block indexes, outcome and usage including rejected attempts. These token deltas start at the first final audit. They exclude baseline acquisition and baseline C1 checks.
- `joint_groups_checked`, `joint_groups_accepted` and `joint_batch_failed` refer to the selected verification pass. Restricted run records keep pair-level evidence. The beta debug response omits raw forensic arrays.
- Reconcile native receipts with verifier and search events for all chunks of each run. The native run and day caps apply only to the direct agent. Gateway verification and external search can be billed separately. Report any missing receipts as unknown.
- Compare against archived answers with their actual settings labeled. A change of transport or model prevents causal attribution to C1–C3 alone. Do not infer general quality from two repeated questions.

To roll back, revert this change and redeploy only the prior function revision. Reconcile any uncertain native checkpoint before considering a retry.
