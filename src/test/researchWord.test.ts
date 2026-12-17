// @vitest-environment node
import JSZip from "jszip";
import { describe, it, expect } from "vitest";
import { researchContent, researchWarnings } from "@/lib/researchPresentation";
import { researchWordBlob } from "@/lib/researchWord";

const paper = {
  content: "## מבוא\n\nשטח 5 m², סעיף & חריג.¹\n\nניתוח.²",
  footnotes: [
    { number: 1, title: "הערה מורכבת", sources: [{ title: "החלטה, פס׳ 7" }, { title: "חוזה, עמ׳ 17" }] },
    { number: 2, title: "שם, פס׳ 9" },
  ],
  used_sources: [{ title: "החלטה" }, { title: "חוזה" }],
  metadata: { task_kind: "paper" },
};

describe("research Word export", () => {
  it("preserves RTL, references in body order, compound notes, and bibliography", async () => {
    const zip = await JSZip.loadAsync(await (await researchWordBlob(paper)).arrayBuffer());
    const body = await zip.file("word/document.xml")!.async("text");
    const notes = await zip.file("word/footnotes.xml")!.async("text");
    expect(body).toContain("<w:bidi/>");
    expect(body).toContain("סעיף &amp; חריג.");
    expect(body).toContain("5 m²");
    expect(body).toContain("רשימת מקורות");
    expect(body.match(/<w:footnoteReference w:id="\d+"/g)).toEqual([
      '<w:footnoteReference w:id="1"', '<w:footnoteReference w:id="2"',
    ]);
    expect(notes).toContain("החלטה, פס׳ 7; חוזה, עמ׳ 17");
    expect(notes).toContain("שם, פס׳ 9");
    expect(notes.match(/<w:footnoteRef\/>/g)).toHaveLength(2);
    expect(await zip.file("word/_rels/document.xml.rels")!.async("text")).toContain('Target="footnotes.xml"');
  });

  it("uses legacy and multi-digit markers and carries limitations into the file", async () => {
    const file = await researchWordBlob({
      ...paper, content: "משפט.[^10]\n\n[^10]: הערה ישנה",
      footnotes: [{ number: 10, title: "מקור" }], metadata: { completeness_status: "partial", gaps: ["עמוד 17 חסר"] },
    });
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const body = await zip.file("word/document.xml")!.async("text");
    expect(body).toContain('w:numStart w:val="10"');
    expect(body).toContain("עמוד 17 חסר");
    expect(body).not.toContain("הערה ישנה");
    expect(body).not.toContain("רשימת מקורות");
  });

  it("rejects missing or reordered references instead of producing detached notes", async () => {
    await expect(researchWordBlob({ ...paper, content: "ראשון.¹" })).rejects.toThrow("מספור");
    await expect(researchWordBlob({ ...paper, content: "שני.² ראשון.¹" })).rejects.toThrow("מספור");
    await expect(researchWordBlob({ ...paper, content: paper.content + " נוסף.³" })).rejects.toThrow("מספור");
  });
  it("carries unreadable page notices into Word without duplicating paper warnings or bibliography", async () => {
    const file = await researchWordBlob({
      ...paper,
      content: "**טיוטה חלקית**\n\nחסר פרק 4\n\n" + paper.content + "\n\n## ביבליוגרפיה\n- מקור לדוגמה",
      metadata: {
        task_kind: "paper", completeness_status: "partial", gaps: ["חסר פרק 4"],
        document_coverage: { notice: "עמוד 17 לא פוענח" },
      },
    });
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const body = await zip.file("word/document.xml")!.async("text");
    expect(body).toContain("עמוד 17 לא פוענח");
    expect(body.match(/חסר פרק 4/g)).toHaveLength(1);
    expect(body).not.toContain("רשימת מקורות");
  });
});

describe("partial review presentation", () => {
  it("keeps parent sections and page warnings in Word but removes empty peers and internal diagnostics", async () => {
    const review = {
      content: "# ממצאים\n\n## תיקון ריק\n\n## עיקרי החוזה\n\nתקופת ההודעה היא 30 ימים.\n\n## סוף ריק",
      metadata: {
        completeness_status: "partial",
        gaps: ["מקור S4 אינו מתאים", "לא נמצא בתשובה מענה מבוסס לדרישה ״בדוק הכול״.",
          ...Array.from({ length: 25 }, (_, i) => "חסר פרט " + i)],
        document_coverage: { documents: [{ kind: "pdf", file_name: "contract.pdf", unreadable_units: [17] }] },
      },
      used_sources: [], footnotes: [],
    };
    const warning = researchWarnings(review);
    expect(warning.title).toContain("חלקית");
    expect(warning.missing.join(" ")).toContain("17");
    expect(warning.missing.join(" ")).not.toMatch(/S4|בדוק הכול/);
    expect(warning.missing.length).toBeLessThanOrEqual(4);
    const zip = await JSZip.loadAsync(await (await researchWordBlob(review)).arrayBuffer());
    const body = await zip.file("word/document.xml")!.async("text");
    expect(body).toContain("שלא פוענחו 17");
    expect(body).toContain("ממצאים");
    expect(body).toContain("עיקרי החוזה");
    expect(body).not.toMatch(/תיקון ריק|סוף ריק|S4|בדוק הכול/);
  });

  it("does not discard note anchors or edit a full answer or requested outline", () => {
    const content = "## כותרת\n\n## הפניה.¹";
    expect(researchContent({ content, metadata: null })).toBe(content);
    expect(researchContent({ content, metadata: { completeness_status: "partial", task_kind: "outline" } })).toBe(content);
    expect(researchContent({ content, metadata: { completeness_status: "partial" } })).toBe("## הפניה.¹");
  });
});
