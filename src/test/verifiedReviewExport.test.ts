// @vitest-environment node
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { researchWordBlob } from "../lib/researchWord";
import { researchContent } from "../lib/researchPresentation";
import { toBetaResult } from "../../supabase/functions/legal-research-v2/beta/job";
import { judgmentCitationMetadata } from "../../supabase/functions/legal-research-v2/shared/judgmentCitation";
import { judgmentPassageForSpan } from "../../supabase/functions/legal-research-v2/evidence/judgmentPassages";
import { renderAnswer } from "../../supabase/functions/legal-research-v2/drafting/render";
import type { VerifiedEvidencePack } from "../../supabase/functions/legal-research-v2/types";

describe("compound legal citations across delivery", () => {
  it("keeps the correct source, date, paragraph and caveat through JSON reload and Word", async () => {
    const rule = "יש להתחשב בתקופה שנדרשה לצורך היערכות בהתאם לתנאי החוזה.";
    const fact = "הודעה בת שבועיים בשנה הראשונה.";
    const body = ['בבית המשפט העליון', 'ע"א 1234/07', 'המערערת: פלונית', 'נגד', 'המשיבה: אלמונית',
      'פסק דין', "השופטת נ' בדיקה:", 'דיון והכרעה', 'כ״ד. ' + rule, 'סוף דבר', 'ניתן היום, 17.6.2008.'].join("\n");
    const bibliography = judgmentCitationMetadata(body, { title: "file_2026.pdf", year: "2026" });
    const locator = judgmentPassageForSpan(body, rule)?.locator;
    const pack: VerifiedEvidencePack = { unsupported_claims: [], claims: [
      { claim_id: "C1", proposition: fact, importance: "core", support_status: "supported", sources: [
        { source_id: "S1", display_title: "הסכם שצורף", verified_span: fact, locator: "עמ׳ 17", support: "supports" }] },
      { claim_id: "C2", proposition: rule, importance: "core", support_status: "supported", sources: [
        { source_id: "S2", display_title: "file_2026.pdf", verified_span: rule, locator, support: "supports",
          bibliographic: bibliography, url: "https://example.org/decision" }] },
    ] };
    const rendered = renderAnswer([
      { type: "paragraph", text: "נדרשת בדיקה של משך ההיערכות גם כשנקבעה תקופה מפורשת.", source_ids: ["S1", "S2"] },
      { type: "paragraph", text: "תוכן הנספח לא אומת.", source_ids: [] },
    ], pack);
    const job = toBetaResult({ ...rendered, completeness_status: "partial", task_kind: "review" });
    const reply = JSON.parse(JSON.stringify({ content: job.answer, footnotes: job.footnotes, used_sources: job.used_sources,
      metadata: { completeness_status: job.completeness_status, task_kind: job.task_kind } }));
    expect(researchContent(reply)).toContain("מפורשת.¹");
    expect(reply.footnotes[0].sources).toHaveLength(2);
    expect(reply.footnotes[0].sources[1].title).toContain("17.6.2008");
    const file = await JSZip.loadAsync(await (await researchWordBlob(reply)).arrayBuffer());
    const notes = await file.file("word/footnotes.xml")!.async("text");
    const xml = await file.file("word/document.xml")!.async("text");
    expect(xml).toContain("תוכן הנספח לא אומת");
    expect(xml.match(/<w:footnoteReference /g)).toHaveLength(1);
    for (const anchor of ["עמ׳ 17", "כ״ד", "השופטת", "17.6.2008", "https://example.org/decision"]) expect(notes).toContain(anchor);
    expect(notes).not.toMatch(/2026|file_|S1|S2/);
  });
});
