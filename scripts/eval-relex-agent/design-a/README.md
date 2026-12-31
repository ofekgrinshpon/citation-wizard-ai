# Design A · private legal research

The comparison point is D6 at `0e429fb381abf2986846d72ecc438432b2076b2b`. The authenticated internal background evaluator pins `design_a` for one text-only run. The ordinary chat route, D6 and D7 remain separately selectable under their existing access rules. No UI enrollment, database change or new credential is required. Stop choosing the variant for new runs to suspend the pilot.

The author chooses questions, sources, depth, tools, stopping point and final text. The existing research and submission budgets apply across the run. The grouped tool is optional. The author can always use the individual tools.

## Conditional reading

A synthetic example of one `research_plan` call follows.

```json
{
  "branches": [
    {
      "query": "ע״א 1234/21 פסק דין בית המשפט העליון",
      "scope": "official",
      "docket": "ע״א 1234/21",
      "court": "supreme",
      "kind": "judgment",
      "paragraphs": [7, 12]
    },
    {
      "query": "נוסח הסעיף במועד ההתקשרות",
      "scope": "web"
    }
  ]
}
```

Each of up to two independent branches requests one search of up to six candidates. A single title must match the typed docket, court, judgment kind and optional date before opening. Automatic opening initially covers the Supreme Court and National Labor Court. An incomplete instruction, conflict or ambiguity returns control to the author. Discovery metadata is never a quotation.

The opened body must independently identify the requested judgment. A single focused read can return up to two numbered passages with context, source version, role, omissions and truncation status. The author decides how to interpret them. Other materials and nonnumeric locations use ordinary tools. The official route restricts automatic opening to Israeli government hosts.

## Recovery

The executor reserves search and opening capacity before dispatch. It validates each operation, shares identical work, stages downloads in isolated stores and assigns identifiers in branch order. Searches run together, followed by eligible openings together. The first completed response in each pair can be recovered while the other is outstanding. A missing response after a booked request produces an explicit interruption and retains the reservation. Unsent work must pass the guards again. An uncertain standalone charge or audit stops that run for reconciliation. No automatic resubmission is authorized.

## Submission and audit

A single rule can use the text of its own answer block. Multiple propositions and applications need explicit links. The author can reuse a claim across blocks, attach exact question premises, and leave documented gaps. A malformed link returns a tool error for the author to address. Exact spans still require the independent verifier. The audit sees a copy and records findings separately from the author's text. Question offsets refer to UTF-16 positions in the original question.

## Local checks

Run these from the repository root with installed dependencies and no provider credentials.

```sh
node_modules/.bin/vitest run src/test/designA*.test.ts src/test/d4ExternalAudit.test.ts src/test/ordinaryResearchPolicy.test.ts
node_modules/.bin/vitest run --environment=node src/test/d[3-7]*.test.ts src/test/parallelSearch.test.ts
node --test scripts/eval-relex-agent/offline.mjs
```

The parity fixtures exercise the real search parser, extraction and evidence store with synthetic provider responses. The replay tests exercise the author loop through saved state. Scripted tool choices do not establish actual model adoption, legal quality, latency or cost. A future paid comparison requires separate authorization. Record original answers and failures, reconcile attempts across chunks and compare matched cases against D6 before drawing performance conclusions.
