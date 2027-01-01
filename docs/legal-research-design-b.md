# Design B on D6

This branch adds the internal `design_b` research variant to D6 (0e429fb3).
The existing authenticated evaluation handler checks the variant at launch.
An ordinary chat, an attachment and a resume request cannot enable it.
There is no public setting. Deploying the function, applying the migration
and granting permission for a source family are separate operational decisions.

## Agent choices

The author chooses the queries, results, read locations, follow-up requests,
evidence, stopping point and answer. D6 search and fetch budgets, checkpoints,
quote pinning and the independent audit of the frozen answer remain in place.
An unusable citation is returned to the author for a decision. The reader does
not draft conclusions. A discovery result cannot support a claim by itself.

## Checking the existing corpus

With `search`, omitting the scope or choosing `auto` allows up to 800 ms for a
local check. Broad searches run this alongside web discovery. An exact lookup
can avoid a web request only for a single matching typed docket or an explicit
original-publication request such as `נוסח מקורי חוק הבדיקה`. This requires a
complete Design B record from the last 24 hours, an eligible source URL, a
matching body digest and document identity. A date of collection does not
establish legal effect. Ordinary statute and applicability queries still get
live discovery. An old copy, a conflict, a failed check or a timeout keeps
the web path open.

Explicit `web`, `official`, `academic`, `corpus` and raw web search remain
available under the existing access policy. Mixed pages reserve a live result
when available. If a preview displaced live rows, a later full web request
may spend another search. A failed local read never silently contacts a site.

## Reading more than one passage

The author can send one to three targets for the same document on its first
read or a subsequent read. For example, a synthetic request could be

```json
{"result_id":"R1","passages":[{"locator":"סעיף 14(ב)"},{"query":"תחילה","occurrence":"last"},{"position":"end"}]}
```

Each success returns a literal quote ID, a body digest and a half-open range
in UTF-16 code units. Heading and judge labels aid navigation. A missing or
ambiguous target returns its own status. The end and the last occurrence are
unavailable on a partial body. A run can use up to 1,800,000 additional
UTF-16 units across documents beyond the usual 200,000 per document.
PDF page limits remain in place. A new edition gets its own evidence record
even when the URL is unchanged. Retrieval rechecks a pinned digest.

## Background reuse

Shared writes are off by default. The server setting `V2_DESIGN_B_REUSE`
accepts only explicitly approved families (`knesset_lsr` and
`supreme_judgments`, comma separated). A family requires a separate rights
and privacy review before enabling it. Any future writes to the shared tables
can become discoverable by other consumers of those tables. Use a disposable
database for isolated testing.

A successful, direct HTTP read of an eligible PDF can schedule a best-effort
write via `EdgeRuntime.waitUntil`. The body must contain 400–199,999 characters,
pass the document and identity checks and cover every page. Partial responses,
redirects, detected publication restrictions, private inputs, generated
summaries, search snippets and research queries are excluded. No extra model
or embedding calls are scheduled. A failed write does not block the answer.

Migration 0021 adds a service-only RPC and a partial unique index. PostgreSQL
validates the body digest and commits `legal_documents` and
`legal_document_chunks` atomically. A changed body creates a separate version.
A repeated identical capture can refresh its acquisition date. Existing
editions keep their original metadata.

## Local checks

Run the isolated suites from the project root with installed dependencies.

```sh
npx --no-install vitest run --environment=node src/test/designB*.test.ts src/test/d4ExternalAudit.test.ts
```

The suites use scripted model decisions, HTTP fixtures and local PGlite with
the existing text search function. The unused vector field is represented by
text in the fixture. The tests exercise the SQL migration, deduplication,
rollback, a read in a subsequent run, search overrides, version changes,
checkpoint recovery and unserved citations. The audit records aggregate
counts for local checks, exact hits, reads, passages and rejected citations.
These are diagnostics. Cost, latency and legal answer quality still require
a separate evaluation using representative queries.
