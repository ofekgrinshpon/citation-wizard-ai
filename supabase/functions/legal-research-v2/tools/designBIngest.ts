/**
 * Design B, internal public HTTP reads only. The acquisition boundary rejects
 * redirects, clipped responses and private/closed plans before this hook.
 * Eligibility to keep a public copy says nothing about support for a claim.
 * Never send questions, search labels, snippets, run/user ids or predictions.
 */
import type { EvidenceSource } from "../types.ts";
import { sha256Hex, type SupabaseClient } from "../shared/primitives.ts";
import { detectDocketsInDocumentBody } from "../vendor/docketDetection.ts";
import { corroborateAuthority, statuteCoreName } from "./authorityCorroboration.ts";
import type { FetchOutput } from "./fetch.ts";
import {
  publicationIdentity, publicHtmlText, publicPermission, restrictedPublication,
} from "./designBPermissions.ts";

type ReuseGrant = "knesset_lsr" | "supreme_judgments";
type Options = { html?: string; grants?: string; waitUntil?: (task: Promise<unknown>) => void };
declare const EdgeRuntime: { waitUntil(task: Promise<unknown>): void } | undefined;
declare const Deno: { env: { get(name: string): string | undefined } } | undefined;

// Only the server controls reuse policy, independent of discovery/access.
// Enable a family only after checking its redistribution rights. Fail closed.
function grants(): string {
  return typeof Deno === "undefined" ? "" : Deno.env.get("V2_DESIGN_B_REUSE") ?? "";
}

export function publicDocument(raw: string): ReuseGrant | null {
  // No credentials, fragments, tracking, landing pages or token-bearing URLs.
  if (/^https:\/\/fs\.knesset\.gov\.il\/(\d{1,2})\/law\/\1_lsr_\d{1,10}\.[Pp][Dd][Ff]$/.test(raw)) {
    return "knesset_lsr";
  }
  // Only the published judgment download route. Restrict query *values*
  // as well as keys so arbitrary user/model strings cannot reach storage.
  if (!/^https:\/\/supremedecisions\.court\.gov\.il\/Home\/Download\?path=[^&#]+&fileName=[^&#]+&type=[24]$/.test(raw)) return null;
  const query = new URL(raw).searchParams;
  const path = query.get("path")?.split("\\").join("/") ?? "";
  const file = query.get("fileName") ?? "";
  if (/^HebrewVerdicts\/\d\d\/\d{3}\/\d{3}\/[a-z]\d\d$/i.test(path) &&
      /^\d{8}(?:\.[a-z]\d\d|_[a-z]\d\d\.(?:txt|pdf))$/i.test(file)) return "supreme_judgments";
  if (/^NetVerdicts\/\d{4}\/\d\d\/\d\d\/\d{4}-\d\d-\d{1,6}-\d\d-\d{1,3}$/.test(path) &&
      /^[a-f0-9]{32}$/i.test(file)) return "supreme_judgments";
  return null;
}

/** A dated, unique heading. Discovery titles and snippets do not qualify. */
export function designBStatuteTitle(text: string): string | undefined {
  const lines = text.slice(0, 1500).split("\n").filter(s =>
    /^חוק(?: |[-־]יסוד: )[^\n]{3,145}[-–־ ](?:19|20)\d\d[*]?$/u.test(s)
  );
  return lines.length === 1 ? lines[0].replace(/\*$/, "") : undefined;
}

function identify(family: ReuseGrant, body: string, expected?: string) {
  if (family === "knesset_lsr") {
    const title = designBStatuteTitle(body);
    if (!title || !/(?:^|\n)\s*1\s*\./u.test(body)) return null;
    if (expected && (!expected.startsWith("statute:") ||
      statuteCoreName(expected.slice(8).split("#")[0]) !== statuteCoreName(title))) return null;
    return { title, case_number: null };
  }

  // Match a single typed case in the caption. A case discussed later, an
  // ambiguous combined caption or a digest must never seed the shared corpus.
  const head = body.slice(0, 1500);
  const caption = head.split(/פסק[\s־-]+דין/u)[0];
  if (caption === head || !/בית המשפט העליון/.test(caption) ||
      !/(?:ניתן היום|ניתנה היום|הוחלט)/.test(body.slice(-3000))) return null;
  const refs = detectDocketsInDocumentBody(caption).refs;
  const ref = refs[0];
  if (refs.length !== 1 || !/^\d{1,6}\/\d{2}$/.test(ref.number)) return null;
  if (expected && expected !== "case:" + ref.number) return null;
  const title = ref.prefix_he + " " + ref.number;
  const check = corroborateAuthority({
    expected: { docket: title }, title: "", text: body, is_actual_document: true,
    identity_fields: { dockets: [], sections: [], statutes: [] },
  });
  return check.corroborated ? { title, case_number: ref.number } : null;
}

function eligibleRead(source: EvidenceSource, out: FetchOutput, allowed: string) {
  return !!allowed && !!source.url && out.ok && out.is_actual_document &&
    out.source_id === source.source_id && out.acquisition_transport === "http" &&
    !out.expected_identity_conflict && !out.already_read && !out.deduped && !out.repository_pdf_followed &&
    !out.authority_binding_withheld && out.authority_identity_corroborated !== false &&
    !source.user_document && source.acquisition_status === "acquired" && source.fetch_status === "ok" &&
    source.is_actual_document && source.extraction_status === "usable" &&
    /^(?:direct_url|perplexity:(?:web|official|academic|raw_web))$/.test(source.origin) &&
    source.text_length === source.extracted_text.length && source.text_length >= 400 &&
    source.text_length < 200_000 && !restrictedPublication(source.extracted_text);
}

function completePdf(source: EvidenceSource) {
  const pdf = source.pdf_extraction;
  if (!pdf || pdf.document_url !== source.url || !pdf.total_pages || !pdf.last_page_complete ||
      pdf.first_page !== 1 || pdf.last_page !== pdf.total_pages ||
      pdf.pages_attempted !== pdf.total_pages || pdf.pages_extracted !== pdf.total_pages ||
      pdf.pages?.length !== pdf.total_pages || pdf.pages.some((p, i) => p.page !== i + 1 || p.status !== "read") ||
      !(pdf.stop_reason === "document_end" || pdf.stop_reason === "enough_text") ||
      !pdf.sha256 || !/^[a-f0-9]{64}$/.test(pdf.sha256)) return null;
  return { _pdf_sha: pdf.sha256, _pages: pdf.total_pages };
}

/** Existing published-law and Supreme Court routes remain PDF only. */
export function designBPublicRead(source: EvidenceSource, out: FetchOutput, allowed: string) {
  if (!allowed || !source.url) return null;
  const family = publicDocument(source.url);
  if (!family || !allowed.split(",").map(s => s.trim()).includes(family) || !eligibleRead(source, out, allowed)) return null;
  const pdf = completePdf(source);
  const identity = identify(family, source.extracted_text, out.expected_authority_key);
  if (!pdf || !identity) return null;
  return {
    _family: family, _url: source.url, _title: identity.title, _case_number: identity.case_number,
    _body: source.extracted_text, _body_sha: source.sha256, ...pdf, _fetched_at: source.fetched_at,
  };
}

async function additionalRead(
  admin: SupabaseClient, source: EvidenceSource, out: FetchOutput, allowed: string, html?: string,
) {
  // Never downgrade a rejected PDF to HTML or reclassify the original families.
  if (!source.url || publicDocument(source.url) || !eligibleRead(source, out, allowed)) return null;
  const pdf = completePdf(source);
  if (source.pdf_extraction && !pdf) return null;
  const text = pdf ? source.extracted_text : html && /^text\/html(?:;|$)/i.test(source.content_type ?? "")
    ? publicHtmlText(html, source.extracted_text) : null;
  if (!text) return null;
  const permission = await publicPermission(admin, source.url, allowed);
  if (!permission) return null;
  const identity = publicationIdentity(permission, text, out.expected_authority_key);
  if (!identity) return null;
  return {
    _family: permission.family, _url: source.url, _title: identity.title, _case_number: identity.case_number,
    _body: text, _body_sha: pdf ? source.sha256 : await sha256Hex(text),
    _pdf_sha: pdf?._pdf_sha ?? null, _pages: pdf?._pages ?? null,
    _permission_id: permission.id, _fetched_at: source.fetched_at,
  };
}

/** Never put ingestion latency, failures or retries on the agent's path. */
export function enqueueDesignBIngest(
  admin: SupabaseClient | undefined,
  source: EvidenceSource,
  out: FetchOutput,
  options: Options = {},
): void {
  if (!admin) return;
  const task = Promise.resolve().then(async () => {
    const allowed = options.grants ?? grants();
    if (!allowed) return;
    const payload = designBPublicRead(source, out, allowed) ??
      await additionalRead(admin, source, out, allowed, options.html);
    if (!payload) return;
    const request = admin.rpc("design_b_store_public_read", payload);
    const { error } = await (typeof request.abortSignal === "function"
      ? request.abortSignal(AbortSignal.timeout(5000)) : request);
    if (error) throw new Error("ingest_failed");
  }).catch(() => {
    // Supabase errors can include raw SQL values; never log the error object.
    console.warn("[design_b] public read persistence failed");
  });
  try {
    if (options.waitUntil) options.waitUntil(task);
    else if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(task);
  } catch { /* the task still has its own rejection handler */ }
}
