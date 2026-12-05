import { ingestOfficialLawRecord, lawIdentityKey, type LawPublication } from "./catalogImport.ts";
import type { IsraeliLawLookupTarget } from "./resolver.ts";

type Row = Record<string, unknown>;
type Entity = "KNS_Bill" | "KNS_DocumentBill" | "KNS_IsraelLawName" | "KNS_IsraelLaw" | "KNS_Law" | "KNS_DocumentLaw";
const BASE = "https://knesset.gov.il/Odata/ParliamentInfo.svc/";
const MAX = 16;
const FIELDS: Record<Entity, string> = {
  KNS_Bill: "BillID,Name,StatusID,PublicationSeriesDesc,MagazineNumber,PageNumber,PublicationDate",
  KNS_DocumentBill: "BillID,GroupTypeDesc,FilePath",
  KNS_IsraelLawName: "IsraelLawID,LawID,LawTypeID,Name",
  KNS_IsraelLaw: "IsraelLawID,Name,LawValidityDesc",
  KNS_Law: "LawID,TypeID,SubTypeID,Name,PublicationDate,PublicationSeriesDesc,MagazineNumber,PageNumber",
  KNS_DocumentLaw: "LawID,GroupTypeDesc,FilePath",
};
const isRow = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const lit = (v: string) => "'" + v.replace(/'/g, "''") + "'";
const id = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 999999999;
const normalizedTitle = (v: unknown): string => typeof v === "string" ? lawIdentityKey(v) : "";
const maybeInts = (v: unknown): unknown => typeof v === "string" && /^\d{1,8}$/.test(v) ? Number(v) : v;

/** Resolve only public title/edition fields. No user-supplied URL, redirects or model. */
export async function lookupOfficialIsraeliLaw(
  target: IsraeliLawLookupTarget, fetchImpl: typeof fetch = fetch,
): Promise<LawPublication[]> {
  if (target.name.length < 6 || target.name.length > 120 || !/^[א-ת0-9 ()"'״׳.־-]+$/u.test(target.name) ||
      (target.amendment !== null && !id(target.amendment))) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7500);
  const { signal } = controller;
  async function rows(entity: Entity, filter: string): Promise<Row[]> {
    const url = new URL(BASE + entity);
    url.searchParams.set("$filter", filter);
    url.searchParams.set("$select", FIELDS[entity]);
    url.searchParams.set("$top", String(MAX));
    url.searchParams.set("$format", "json");
    const response = await fetchImpl(url, { method: "GET", credentials: "omit", redirect: "error", signal, headers: { Accept: "application/json" } });
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url.href) ||
      !response.headers.get("content-type")?.includes("json")) throw new Error("Invalid catalog response");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Catalog body missing");
    let size = 0;
    const chunks: Uint8Array[] = [];
    const limit = 128 * 1024;
    try {
      const declared = response.headers.get("content-length");
      if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new Error("Catalog body too large");
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) throw new Error("Catalog body too large");
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const body = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) { body.set(chunk, at); at += chunk.length; }
    const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!isRow(decoded) || !Array.isArray(decoded.value) || decoded.value.length >= MAX ||
        decoded["odata.nextLink"] || decoded["@odata.nextLink"] || !decoded.value.every(isRow)) throw new Error("Unusable catalog response");
    return decoded.value;
  }
  const prefix = target.amendment === null ? target.name + "," : `${target.name} (תיקון מס' ${target.amendment}),`;
  const prefixFilter = `startswith(Name,${lit(prefix)})`;
  const sameRequestedEdition = (value: unknown) => {
    if (typeof value !== "string") return false;
    const m = value.match(/^(.*),\s*(?:ה?תש[א-ת"״']+)\s*[-–]\s*(\d{4})$/u);
    if (!m || (target.year !== null && Number(m[2]) !== target.year)) return false;
    const am = m[1].match(/\s*\(תיקון מס['׳]?\s*(\d+)\)$/u);
    if ((am ? Number(am[1]) : null) !== target.amendment) return false;
    return lawIdentityKey(am ? m[1].slice(0, am.index) : m[1]) === lawIdentityKey(target.name);
  };
  try {
    const [billsRaw, namesRaw] = await Promise.all([
      rows("KNS_Bill", `StatusID eq 118 and PublicationSeriesDesc eq 'ספר החוקים' and ${prefixFilter}`),
      target.amendment === null ? rows("KNS_IsraelLawName", prefixFilter) : Promise.resolve([]),
    ]);
    const names = namesRaw.filter(n => sameRequestedEdition(n.Name) && id(n.LawID) && id(n.IsraelLawID) &&
      (n.LawTypeID === 2 || n.LawTypeID === 6002));
    const bills = billsRaw.filter(b => b.StatusID === 118 && id(b.BillID) && sameRequestedEdition(b.Name));
    const legacyIds = [...new Set(names.filter(n => n.LawTypeID === 6002).map(n => n.LawID as number))];
    if (bills.length + legacyIds.length > 4) return [];
    const currentIds = [...new Set(names.map(n => n.IsraelLawID as number))];
    if (currentIds.length > 4) return [];
    const [currentRows, compiled] = await Promise.all([
      Promise.all(currentIds.map(n => rows("KNS_IsraelLaw", `IsraelLawID eq ${n}`))),
      Promise.all(legacyIds.map(async key => {
        const found = await rows("KNS_Law", `LawID eq ${key}`);
        const rels = names.filter(n => n.LawID === key && n.LawTypeID === 6002);
        // KNS_Law type 6002 is an externally enacted instrument. Restrict to
        // consolidated statutes whose official Gazette tuple is independently linked.
        if (found.length !== 1 || found[0].LawID !== key || found[0].TypeID !== 6002 ||
            found[0].SubTypeID !== 6041 || !sameRequestedEdition(found[0].Name) ||
            !rels.some(n => normalizedTitle(n.Name) === normalizedTitle(found[0].Name))) return null;
        return found[0];
      })),
    ]);
    if (compiled.some(r => r === null)) return [];
    const current = currentRows.flat();
    const checkedAt = new Date().toISOString();
    const from = async (record: Row, legacy: boolean) => {
      const key = Number(legacy ? record.LawID : record.BillID);
      const docKey = legacy ? "LawID" : "BillID";
      const docs = await rows(legacy ? "KNS_DocumentLaw" : "KNS_DocumentBill",
        `${docKey} eq ${key} and GroupTypeDesc eq 'חוק - פרסום ברשומות'`);
      const exactCurrentIds = new Set(names.filter(n => n.LawID === key &&
        n.LawTypeID === (legacy ? 6002 : 2) &&
        normalizedTitle(n.Name) === normalizedTitle(record.Name)).map(n => n.IsraelLawID));
      const currentIdentity = current.filter(n => exactCurrentIds.has(n.IsraelLawID));
      const result = ingestOfficialLawRecord({
        record: legacy ? { ...record, BillID: key, StatusID: 118,
          MagazineNumber: maybeInts(record.MagazineNumber), PageNumber: maybeInts(record.PageNumber) } : record,
        documents: legacy ? docs.filter(d => d.LawID === key).map(d => ({ ...d, BillID: key })) : docs,
        currentIdentity, checkedAt,
      });
      return result && legacy ? { ...result, catalogUrl: `${BASE}KNS_Law(${key})` } : result;
    };
    const targets = [...bills.map(r => [r, false] as const), ...compiled.flatMap(r => r ? [[r, true] as const] : [])];
    const found = await Promise.all(targets.map(([r, legacy]) => from(r, legacy)));
    // An authoritative candidate that couldn't be read is not evidence that another edition is unique.
    return found.every((r): r is LawPublication => r !== null) ? found : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
