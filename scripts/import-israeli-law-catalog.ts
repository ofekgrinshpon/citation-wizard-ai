/** Review-only importer. Prints JSON to stdout; does not write files or change a database.
 * bun scripts/import-israeli-law-catalog.ts 147393 148763 ... > /tmp/law-catalog.json
 * Only numeric official record IDs accepted. Never accepts customer URLs or follows redirects.
 */
import { ingestOfficialLawRecord } from "../supabase/functions/_shared/israeliLaw/catalogImport.ts";
const base = "https://knesset.gov.il/Odata/ParliamentInfo.svc/";
async function read(entity: "KNS_Bill" | "KNS_DocumentBill" | "KNS_IsraelLawName" | "KNS_IsraelLaw", filter: string): Promise<Record<string, unknown>[]> {
  const url = new URL(base + entity);
  url.searchParams.set("$filter", filter); url.searchParams.set("$format", "json"); url.searchParams.set("$top", "100");
  // Same fixed-provider, no-redirect, bounded-body pattern as citation-chat/bookCrossrefRoute.ts.
  if (url.protocol !== "https:" || url.hostname !== "knesset.gov.il" || url.port || url.username || url.password) throw new Error("Invalid official host");
  const response = await fetch(url, { method: "GET", redirect: "error", credentials: "omit", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  const declared = response.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > 1024 * 1024)) throw new Error("Oversized catalog response");
  if (response.status !== 200 || response.redirected || (response.url && response.url !== url.href) || !response.headers.get("content-type")?.includes("json")) throw new Error(`Official catalog unavailable: ${response.status}`);
  const reader = response.body?.getReader(); if (!reader) throw new Error("Missing body");
  const chunks: Uint8Array[] = []; let length = 0;
  try { for (;;) { const { done, value } = await reader.read(); if (done) break; length += value.length;
    if (length > 1024 * 1024) throw new Error("Oversized catalog response"); chunks.push(value); }
  } finally { await reader.cancel(); }
  const bytes = new Uint8Array(length); let pos = 0; for (const c of chunks) { bytes.set(c, pos); pos += c.length; }
  const data = JSON.parse(new TextDecoder().decode(bytes));
  if (!Array.isArray(data.value) || data["odata.nextLink"]) throw new Error("Invalid or truncated catalog response");
  return data.value;
}
const ids = process.argv.slice(2);
if (!ids.length || ids.some(id => !/^[1-9]\d{0,8}$/.test(id))) throw new Error("Supply numeric Knesset enacted-record IDs only");
const rows = [];
for (const id of ids) {
  const [records, documents, names] = await Promise.all([
    read("KNS_Bill", `BillID eq ${id}`), read("KNS_DocumentBill", `BillID eq ${id}`),
    read("KNS_IsraelLawName", `LawID eq ${id} and LawTypeID eq 2`),
  ]);
  if (records.length !== 1) throw new Error(`Missing unique record ${id}`);
  const currentIdentity = [];
  for (const name of names) {
    if (!Number.isSafeInteger(name.IsraelLawID)) throw new Error("Invalid identity relation");
    currentIdentity.push(...await read("KNS_IsraelLaw", `IsraelLawID eq ${name.IsraelLawID}`));
  }
  const envelope = { record: records[0], documents, currentIdentity, checkedAt: new Date().toISOString() };
  if (!ingestOfficialLawRecord(envelope)) throw new Error(`Record ${id} is not one complete bound enacted publication`);
  rows.push(envelope);
}
console.log(JSON.stringify(rows, null, 2));
