import { describe, expect, it } from "vitest";
import type { Intake, SearchResult } from "../../supabase/functions/legal-research-v2/types";
import { checkResearchAction, privateCorpusQuery } from "../../supabase/functions/legal-research-v2/agent/planTools";
import { authorityKeyOf } from "../../supabase/functions/legal-research-v2/tools/acquisitionLedger";
import { parseExpectedCase, corroborateCaseIdentity } from "../../supabase/functions/legal-research-v2/tools/authorityCorroboration";
import { buildRecoveryQuery } from "../../supabase/functions/legal-research-v2/tools/exactAuthorityRecovery";

const input = {
  task_plan: { document_scope: "full", external_search: true, public_terms: ["שם פרטי"] },
  docket_obligations: [],
} as unknown as Intake;
const found = new Map<string, SearchResult>();
const action = (query: string, scope: unknown = "official") =>
  checkResearchAction(input, "search", { query, scope }, found);

describe("mixed document discovery", () => {
  it("accepts the server's statutory recovery template and ordinary legal questions", () => {
    const recovery = buildRecoveryQuery("statute:חוק החוזים (חלק כללי)#17");
    expect(recovery?.query).toEqual("חוק החוזים (חלק כללי) סעיף 17 נוסח החוק");
    for (const query of [recovery!.query, "התיישנות תביעה", "הודעה מוקדמת סיום חוזה פסיקה",
      "הודעה מוקדמת לפיטורים ולהתפטרות", "סעיף 17(א) לחוק החוזים", "פסקי־דין הפסקת התקשרות",
      "חוק הגנת הפרטיות", "הוצאות משפט", "הסכם הפצה", "הטעיה בכריתת חוזה"]) {
      expect(action(query), query).toBe(null);
    }
  });
  it("keeps names, links, contact fields, identifiers and untrusted docket strings out of public searches", () => {
    for (const query of ["חוק החוזים (לקוחה פרטית)", "שם פרטי", "פסק דין 30724-02-18", "פסק דין 30724/02/18",
      "סעיף 12 345", "הודעה מוקדמת https://example.org", "חוזה test@example.org", "תביעה 054-1234567",
      "הודעה (123)(456)(789)", "הודעה 123456789", "הודעה 123(ב) 456(א)"]) {
      expect(action(query), query).toBe("public_legal_terms_only");
      expect(checkResearchAction(input, "raw_web_search", { query }, found)).toBe("public_legal_terms_only");
    }
    expect(action("חוזה", ["corpus"])).toBe("invalid_search_scope");
  });
  it("rebuilds only explicit mixed corpus searches from known terms and revalidates the output", () => {
    const query = "הודעה מוקדמת ציפורה כהן 123456789 42 test@example.org הודעה";
    const safe = privateCorpusQuery(input, "search", { query, scope: "corpus" }, found);
    expect(safe).toEqual("הודעה מוקדמת");
    expect(action(safe!, "corpus")).toBe(null);
    for (const scope of ["web", "academic", "official", ["corpus"], undefined]) {
      expect(privateCorpusQuery(input, "search", { query, scope }, found)).toBe(null);
    }
    for (const name of ["raw_web_search", "lookup_authority", "acquire_authority"]) {
      expect(privateCorpusQuery(input, name, { query, scope: "corpus" }, found)).toBe(null);
    }
    for (const text of ["לקוחה פרטית", "פסק דין ציפורה", "בית משפט 123456789", "שכירות 123456789",
      "הודעה מוקדמת", "א".repeat(225) + " הודעה מוקדמת"]) {
      expect(privateCorpusQuery(input, "search", { query: text, scope: "corpus" }, found)).toBe(null);
    }
    const closed = { ...input, task_plan: { ...input.task_plan!, external_search: false } };
    expect(privateCorpusQuery(closed, "search", { query, scope: "corpus" }, found)).toBe(null);
  });
});

describe("exact docket recovery", () => {
  it("keeps all three segments across alternate separators, with no authority-key collisions", () => {
    const known = new Map([["R1", { possible_docket: "30724/02/18" } as SearchResult]]);
    for (const docket of ['ת"א 30724-02-18', 'ת"א 30724/02/18']) {
      const key = authorityKeyOf({ docket });
      expect(key).toBe("case:30724-02-18");
      const query = buildRecoveryQuery(key!, { docket })?.query;
      expect(query).toEqual('ת"א 30724-02-18 פסק דין');
      expect(parseExpectedCase(docket)).toMatchObject({ number: "30724-02-18", proceeding: "תא" });
      expect(checkResearchAction(input, "raw_web_search", { query }, known)).toBe(null);
    }
    expect(authorityKeyOf({ docket: 'ת"א 30724/02/19' })).toBe("case:30724-02-19");
    expect(buildRecoveryQuery("case:30724-02-18", { docket: "30724/02/19" })).toBe(null);
    expect(checkResearchAction(input, "raw_web_search", { query: "30724/02" }, known)).toBe("public_legal_terms_only");
    expect(checkResearchAction(input, "raw_web_search", { query: "30724/02/19" }, known)).toBe("public_legal_terms_only");
  });
  it("rejects invalid or incomplete three-part dockets and preserves two-part numbers", () => {
    for (const docket of ["30724/14/18", "30724-16-18", "30724/01/1", "123456789/02/18"]) {
      expect(authorityKeyOf({ docket })).toBe(null);
    }
    expect(authorityKeyOf({ docket: 'בג"ץ 1000 / 92' })).toBe("case:1000/92");
    expect(authorityKeyOf({ docket: 'ע"א 404/1991' })).toBe("case:404/1991");
    expect(buildRecoveryQuery("case:1000/92", { docket: 'בג"ץ 1000/92' })?.query).toBe('בג"ץ 1000/92 פסק דין');
  });
  it("corroborates the full caption across slash and dash spellings, never part of a longer serial", () => {
    for (const serial of ["30724-02-18", "30724/02/18", "130724-02-18"]) {
      const result = corroborateCaseIdentity({
        docket: 'ת"א 30724/02/18', title: "מסמך בדיקה",
        text: 'בבית המשפט\nת"א ' + serial + '\nלפני כבוד השופט\nהתובע נגד הנתבע\nפסק דין\n' + 'דיון בהודעה מוקדמת. '.repeat(160),
        identity_fields: { dockets: [], statutes: [], sections: [] },
      });
      expect(result.corroborated, serial + result.detail).toBe(!serial.startsWith("1"));
    }
  });
  it("rejects a different year even where the serial and month match", () => {
    const wrong = corroborateCaseIdentity({
      docket: 'ת"א 30724/02/18', title: 'ת"א 30724/02/19',
      text: 'ת"א 30724/02/19\nבבית המשפט\nהתובע נגד הנתבע\nפסק דין\n' + 'דיון בהודעה מוקדמת. '.repeat(160),
      identity_fields: { dockets: ["30724/02/19"], statutes: [], sections: [] },
    });
    expect(wrong).toMatchObject({ corroborated: false, basis: "docket_absent_from_body" });
  });
});
