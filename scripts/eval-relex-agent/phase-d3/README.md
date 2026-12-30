# ReLex D3 • Autonomous legal research

Base revision on GitHub is `c2ab7022627b0ad924047223cc43a6bdb4ca0639`. This patch changes the research function and its offline fixtures. It adds no migration, scheduled work, frontend switch, public cohort or new provider.

## Scope

The experiment compares two policies on independent public, synthetic, text-only questions. Both use the internal background gateway, the existing SOL 6.1 medium settings, default tool limits and the same downstream verification, including judgment attribution, temporal validity, support, answer coverage and citation rendering. The ordinary app, administrator chat and resumes of prior jobs retain their policy. A saved run can never choose a new variant via a reply.

In the D3 arm the agent chooses the research strategy and may submit early. The first web search keeps the selected scope, limit and provider ranking. The agent can still request official or academic searches, use the local corpus, look up named authorities, choose domains with raw search, and explicitly request acquisition. A failed link returns control without trying a different result. Setting `recover_same_work: true` on fetch authorizes the existing bounded same-work recovery. Built-in transport retries, document eligibility rules and identity checks still apply. No automatic acquisition of a named authority occurs on submission. The hard research boundary, required submission, clarification policy, one coverage reflection, verification feedback and final audit still apply.

The optional `pin_quotes` tool accepts a replacement list of zero to four public quote IDs already served in this run. It preserves selected excerpts inside the existing 24-entry catalog and six excerpt slots. Empty selection releases the reservation. Invalid selections leave the previous selection intact. Pinning cannot create text or establish trust. A quote can still be rejected during verification. Using the tool costs a model turn if called alone.

## Offline checks

From an installed checkout run `npm test -- src/test/d3Loop.test.ts src/test/d3Evidence.test.ts src/test/ordinaryResearchPolicy.test.ts`. These tests use synthetic material and mocked providers. For regressions, also check the research suites on the base revision and the patched revision under the same environment.

## Internal comparison after deployment and run approval

Use the existing authenticated internal evaluation launcher for `legal-research-v2`. Submit one request per arm with identical question text and a distinct optional label. The body accepts only the following fields.

```json
{
  "background": true,
  "research_variant": "d3",
  "question": "<synthetic public question>",
  "label": "<comparison ID>"
}
```

For the comparison arm use `"research_variant": "control"`. Every submission starts a separate billable run. The gateway, verification and search can incur charges outside the native daily cap. Use the returned server-generated run ID to follow the existing evaluation record. If a request times out, reconcile the label and job status before considering any new run. Resumes and clarification replies use the existing protocol without a variant or attachments. Never enter production secrets in the request body, browser or report.

Inspect `result.telemetry.research_experiment` for the arm, whether autonomy was active at delivery, retained pins and successful selection updates. A restricting clarification can narrow the tools during a run. Compare final answers blind to arm, including wrong or omitted authorities, supported application to the facts, coverage of each requested issue, time and provider costs. Record failures and partial answers. A difference applies to the policy bundle as a whole. This comparison cannot isolate the effect of any one tool or establish equivalence with the ordinary direct transport.

To stop the experiment, stop submitting variant requests. Allow started runs to terminate before rolling back the function so their saved tool state remains compatible.
