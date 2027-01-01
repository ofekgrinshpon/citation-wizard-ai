# Design B on D6

This experiment connects the internal `design_b` variant (7acc7251, based on
D6 at 0e429fb3) to the [derived corpus index](legal-corpus-index.md) at
a194e896. Its parent is the index branch. The existing site changes stay intact.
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

## Service-only index connection

The local test database applies 0021 for the derived index, 0022 for the
optional Design B capture registry and 0023 for the read-only RPC. The earlier
standalone B branch numbered the capture migration 0021. Do not apply that
file again. None of these migrations builds a corpus or grants access to the
end-user roles. Keep the private schema outside PostgREST. Indexing is a
separate operator action. Newly captured documents remain discoverable by
legacy search pending an index build.

In a public-source Design B evaluation, `search` with `scope: "corpus"` or
`auto` and named `lookup_authority` requests use the service-only
`design_b_corpus_lookup` function. A closed task plan retains its original
restricted local tools. Explicit external scopes bypass the index. The
index returns up to six candidates before any display limit. A matching
section cannot break a tie between multiple editions.

| Agent request | Treatment |
| --- | --- |
| `סעיף 25ח(א)(2) לחוק הבדיקה, 2007` | Match law, year and subsection path. Treat the year as identifying the act. |
| `חוק הבדיקה סעיף 7 נכון ליום 2020-01-01` | Require an independently reviewed edition covering that day. No substitution of an undated text. |
| `ע״א 1234/22` | Match proceeding and docket, retaining any explicit court qualifier. |
| Free search terms | Return navigation snippets. Reconstructed reading order stays outside evidence. |

A timeout cancels discovery after 800 ms. An unavailable index cannot by
itself prevent live discovery. Unqualified misses can use the existing
library, including unindexed material. A separate list of related
publications offers leads only. It creates no acquired source, endorsement,
date of effect or automatic outbound request.

The service stores a document ID, revision stamp and raw content digest in
the discovery handle. These fields stay out of the model-facing preview.
The read checks current index version, document status, metadata and body
digest again. A failed pinned read cannot retry against an unpinned ID or
contact a website. Repeated reads of the same source can refer to different
provisions, so each target is checked individually. A judgment caption is
checked against the original header before repeated page headers are removed.
The resulting text still has to pass independent body corroboration.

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
A long section may return a prefix marked `provision_truncated`. For an
otherwise ambiguous or short first item, a contiguous introductory span can
be identified by `includes_parent_context` and separate provision offsets.
The offsets address the canonical evidence text after presentation cleanup.
They are independent of PostgreSQL character positions in the import.
PDF page limits remain in place. A new edition gets its own evidence record
even when the URL is unchanged. Retrieval rechecks a pinned digest.

## Background reuse

Shared writes are off by default. `V2_DESIGN_B_REUSE` is a server-only
comma-separated list of families. Each enabled source requires prior review of
publisher authority, privacy and rights to retain, index and share a copy with
all users of the corpus. A public URL alone establishes none of these.

| Family | Eligible publication | Required identity in the text |
| --- | --- | --- |
| `knesset_lsr` | Knesset original law PDF | Dated heading and first section |
| `supreme_judgments` | Supreme Court published PDF | Court, unique docket and judgment |
| `other_il_judgments` | Israeli district, magistrates’, administrative or labor court judgment | Named court, one three-part docket, judgment and closing marker |
| `academic_articles` | Journal article | Title, journal, year, DOI, abstract and references |
| `official_guidance` | Guidance, circular or directive | Title, issuer, year and date or number |
| `foreign_primary` | Selected foreign judgments or legislation | Publisher, year, recognizable court citation or legislative identifier and operative text |

The last four families also require **one matching active permission** in
`design_b_reuse_permissions`. Migration 0022 creates this registry empty.
An operator records the exact HTTPS host, literal path (a trailing slash
permits a directory), publisher as printed, family, rights, internal review
reference and review and expiry times. Prefer an exact path wherever rights
vary by item. A directory must contain only reviewed public works with uniform
rights. Keep the review evidence and earlier records for audit. The service
role can read the registry but cannot create, edit or extend approvals.
Overlapping matches, query parameters and unknown rights prevent capture.
The database checks scope and validity again at write time.

Use `licensed` for documented permission and `public-domain` only after
verification. For journals, `cc-by-4.0` and `cc0-1.0` additionally require an
explicit matching notice before the abstract. Confirm attribution and other
conditions for all downstream uses before granting reuse. Expiry stops new
captures. Existing copies stay searchable, so only approve persistent storage.
If a review is withdrawn, disable capture and separately review and remove
affected copies and chunks by permission ID.

A direct, successful public HTTP read can schedule a best-effort write via
`EdgeRuntime.waitUntil`. PDFs must cover every page. For the four additional
families, static HTML must contain a single isolated article or main work
beginning with a title. Only the verified text span enters the corpus.
Partial, redirected, private, scripted or restricted responses, uploads,
generated summaries, search snippets and research queries are excluded.
These conservative checks cover a subset of publications. They cannot verify
all permissions or detect all sensitive content. No extra model or embedding
calls are made. A failed write leaves the answer unaffected.

The service-only RPC validates the body digest and commits `legal_documents`
and `legal_document_chunks` atomically. A changed body creates a separate
version. A repeated identical capture can refresh its acquisition date.
New families support text discovery without suppressing live web searches.
Shared writes can be visible to other consumers of these tables. Use a
disposable database for isolated testing.

## Local checks

Run the isolated suites from the project root with installed dependencies.

```sh
npx --no-install vitest run --environment=node src/test/designB*.test.ts src/test/corpus*.test.ts src/test/d4ExternalAudit.test.ts src/test/localCorpusAcquisition.test.ts
```

The suites use scripted model decisions, HTTP fixtures and local PGlite with
the existing text search function. The unused vector field is represented by
text in the fixture. The tests exercise the SQL migration, deduplication,
rollback, a read in a subsequent run, search overrides, version changes,
checkpoint recovery and unserved citations. The audit records aggregate
counts for local checks, exact hits, reads, passages and rejected citations.
The `index_outcomes` counters group statuses returned by search and named
lookup. `indexed_reads` counts successful first opens through the explicit
fetch tool, excluding rereads. Neither counter measures paid calls avoided. Cost, latency and legal answer quality still require
a separate evaluation using representative queries.
