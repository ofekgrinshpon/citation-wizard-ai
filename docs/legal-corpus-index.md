# Israeli legal library index

The index began at main commit `6349d171`. It prepares a separate PostgreSQL
schema named `research_corpus` for the existing `public.legal_documents` library.
It leaves the original documents, chunks, embeddings, chat handlers and agent
tool choices in place. It installs no background job. On this experiment
branch the [internal Design B evaluation](legal-research-design-b.md) uses
a service-only function to consult the index. The index itself contacts no
providers.

## Rehearse locally

Use Node 22.13+ with dependencies installed. Both commands use disposable
PGlite databases in memory. The program takes no connection string and reads
no application credentials. It prints aggregate counts only.

```sh
node --experimental-strip-types scripts/corpus-index-local.mjs --demo
node --experimental-strip-types scripts/corpus-index-local.mjs --file /path/to/authorized-local-fixture.ndjson
```

The optional fixture contains one JSON object per line with `source_type`,
`title`, and `content`. Additional supported fields are `id` (UUID),
`citation`, `source_url`, `decision_date`, `case_number`, and `ingestion_status`.
Keep private fixtures outside the repository. The rehearsal uses the existing
table definitions, with a text placeholder for the unused vector column.
It builds the index twice and fails if the second pass writes any rows.
Synthetic tests establish behavior on controlled inputs. They do not measure
coverage or response times of the live system.

## What each record means

| Input | Derived data | Guard |
| --- | --- | --- |
| Flat or multiline statutes | Section and subsection spans in the original text | Duplicated labels are withheld. The raw text is authoritative. |
| Judgment titles, citations, docket fields and headers | Docket, proceeding type, explicit court qualifier | Multiple conflicting docket numbers are withheld. A number alone can return several candidates. |
| Signed closing date | ISO date alongside the supplied date | Incomplete, invalid or competing dates remain unresolved. An inconsistent supplied date generates a warning. |
| Hebrew PDFs in visual order | Separate display text with conservatively reordered lines | Ambiguous lines retain their input. Search snippets never serve as quotations. |
| Law title, provenance and revision | Original, historical, consolidated, amending or unknown form | Title labels and collection dates never prove legal effect. |

Section spans have zero-based, end-exclusive offsets. The parser works in
UTF-16. The database converts offsets to Unicode character positions before
using PostgreSQL substring. Returned spans match the original document even
when a non-BMP character precedes the heading. An excerpt remains a candidate
for review. OCR, unnumbered provisions, deeper lists, and tables may require a
manual check.

Search uses a separate Hebrew-compatible text index with overlapping fragments.
`readOriginal` returns the original only if the document ID and revision match.
All public functions in the TypeScript reader check the current row stamp and
parser version. The stamp covers input text and the metadata used to derive
the index. Incomplete sources are excluded. Removing an original removes its
dependent rows. No model fills in missing sources.

## Title and passage lookup

Revision 2 keeps the catalogue title intact. It also stores a normalized
`full_title`, `title_year` and `year_basis` for each statute. Only a matching
opening title can supply a missing year. The Wikisource layout requires both
the page name and the heading to agree with the catalogue. Qualifiers such as
the subject of a law and numbered amendments remain significant. Conflicting
years produce a warning and no year-specific match. Omit the year and all
plausible editions remain visible, even if only one contains the requested
subsection. A title year is independent of `asOf`.

A subsection result includes `parent_text` and its own pair of parent offsets
when the immediate enclosing passage was identified. The exact target remains
in `source_text`. This allows a reader to check the opening condition of a
numbered list without citing an entire section. A confirmed third-level list
stays within its containing span. Unclear nesting can suppress subsection
lookup while preserving the whole section. Numbered page references and
following chapter headings do not belong to statutory passages.

A visual PDF line may be repaired by multiple signals within a run or with
local evidence plus a strongly supported neighboring run. Empty lines and page
breaks interrupt that inference. The derived view does not repair OCR or
establish the spelling of a name. For a quotation, check the original page.

## Historical sources and the general approval

`lookupLaw` returns `related_publications` separately from its candidates. The
initial catalogue in `corpus/publications.ts` includes the original 1971 rental
law, its 2017 amendment and the general pension approval. The catalogue stores
official URLs, SHA-256 values and physical PDF pages. Source bytes stay out of
Git. The local verifier takes a copy, checks the pinned revision before invoking
a PDF reader and returns only the requested pages as discovery material. An
unknown locator or changed file fails closed. Manual locators include the page
reference only. A scan with damaged text at section 9 and embedded clauses of
the amendment require a visual review. Sections in the amending text are
separate from sections of the principal act. A single page can span two laws.

With local copies of the corresponding publications the following commands
check the file and page references and print counts without the PDF text.

```sh
node scripts/corpus-check-publications.mjs 7_lsr_209679 /path/to/7_lsr_209679.pdf '7(א)' 9
node scripts/corpus-check-publications.mjs 20_lsr_389390 /path/to/20_lsr_389390.pdf '16(ב)' 'embedded:25ח'
node scripts/corpus-check-publications.mjs labor-general-approval /path/to/approval.pdf opening '2(א)'
```

These leads are never inserted as complete library documents. They do not
establish the law in force in 2016 or 2020. A dated query with no reviewed
interval still returns no candidates. No review is seeded by this change.

## Data access

The code in `supabase/functions/legal-research-v2/corpus` uses a caller-supplied
PostgreSQL session with parameterized queries and transactions. It runs in the
local fixture harness. Consumer wiring is separate. The following calls
illustrate the interface with an isolated database named `db`.

```ts
await indexBatch(db) // inspect up to 25 documents
await indexBatch(db, { mode: "build", limit: 50 })
await lookupLaw(db, { title: "חוק הבדיקה", section: "25ח(א)(2)" })
await lookupLaw(db, { title: "חוק הבדיקה", edition: "amendment", section: "16" })
await lookupLaw(db, { title: "חוק הבדיקה", asOf: "2016-01-01", section: "7" })
await lookupJudgment(db, "ע״א 820-20")
await searchCorpus(db, "הכרעה בערעור")
```

Only the service role can use the schema from the application. The application
cannot grant edition reviews. Each operator review requires the precise source
ID, stamp, law key, form, evidence and a finite interval of coverage. A review
starts on `valid_from` and ends immediately before `valid_until`. An amending
text can be requested separately. A dated query with no reviewed match returns
`no_reviewed_edition`. Multiple matches yield `ambiguous`, including when
only one contains the requested section. An edition's reviewed period alone
cannot decide transitional provisions, exceptions or application to a case.

## Operational boundaries

The uninstalled migration draft 0021 includes the revision 2 title columns
and creates the empty schema. Recreate disposable revision 1 fixtures from
scratch. An environment that has applied the older draft would require a
separate migration before using this reader. It does not populate the index. The
separate Design B branch also has a draft 0021. Reconcile migration numbering,
snapshots and the journal before any future combined rollout.

Indexing reads only complete, nonempty rows of types `israeli_law`, `caselaw`
and `supreme_court_il`. The default mode inspects only. A build uses one
transaction per document and skips unchanged revisions. Follow `nextAfter`
with the same options until it is null. After an interruption repeat the last
batch. Start subsequent sweeps at the beginning for new or edited documents.
A source edited during a build can require a later sweep. Its stale projection
will be invisible through the reader. Increment `PARSER_VERSION` on changes to
extraction rules. The database is never asked to infer a missing edition.

Before connecting an application, compare the warning distribution and a
stratified sample against original publications in an authorized isolated
copy. Include cross-references, multiple judgments per docket, changes of law,
ambiguous dates and long judgments. Check latency and disk use separately.
Rollback of a consumer consists of disconnecting the derived reader and
keeping the existing search path. Removing the schema would also remove
edition reviews, so preserve those separately if removal is later authorized.

## Local tests

```sh
node_modules/.bin/vitest run --environment=node src/test/corpus{Index,Statutes,Judgments,ReadingOrder,Editions,ProvisionEdges,ReadingRepair,Publications}.test.ts
```

Tests cover PostgreSQL access control, rollback, repeated indexing, stale
revisions, keyset pagination, source offsets, conflicts and typed lookups.
