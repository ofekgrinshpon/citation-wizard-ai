import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import JSZip from "jszip";
import { docxUploadLimit, DOCX_MAX_FILE_BYTES } from "../lib/docxFootnoteLimits";
import { checkStyledFootnote, embedStyledFootnotes, inspectDocxFootnotes } from "../lib/docxFootnoteRoundtrip";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const notes = `<w:footnotes xmlns:w="${W}"><w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t>Original citation</w:t></w:r></w:p></w:footnote></w:footnotes>`;
function workingPackage() {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file("word/document.xml", `<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p></w:body></w:document>`);
  zip.file("word/styles.xml", `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:rPr/></w:style></w:styles>`);
  zip.file("word/footnotes.xml", notes);
  return zip;
}
describe("larger locally processed Word files", () => {
  it.each([
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X)", "iPhone", 5, 20],
    ["Mozilla/5.0 (iPad; CPU OS 18_4 like Mac OS X)", "iPad", 5, 20],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)", "MacIntel", 5, 20],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)", "MacIntel", 0, 50],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Win32", 0, 50],
  ] as const)("selects the device limit for %s, %s, %s", (userAgent, platform, maxTouchPoints, mb) => {
    expect(docxUploadLimit({ userAgent, platform, maxTouchPoints })).toEqual({ mb, bytes: mb * 1048576 });
  });

  it("reads an archive above the old 10 MB cap with a larger passive image", async () => {
    const zip = workingPackage();
    zip.file("word/media/appendix.png", new Uint8Array(11 * 1024 * 1024));
    const buf = await zip.generateAsync({ type: "arraybuffer", compression: "STORE" });
    expect(buf.byteLength).toBeGreaterThan(10 * 1024 * 1024);
    expect((await inspectDocxFootnotes(buf)).notes.map(n => n.text)).toEqual(["Original citation"]);
  });

  it("keeps the existing per-part limit for non-image content", async () => {
    const zip = workingPackage();
    zip.file("word/opaque.bin", new Uint8Array(11 * 1024 * 1024));
    const buf = await zip.generateAsync({ type: "arraybuffer", compression: "STORE" });
    await expect(inspectDocxFootnotes(buf)).rejects.toThrow("גדול מדי לעיבוד בטוח");
  });

  it("rejects an input above 50 MB before attempting archive extraction", async () => {
    await expect(inspectDocxFootnotes(new ArrayBuffer(DOCX_MAX_FILE_BYTES + 1))).rejects.toThrow("50 MB");
  });

  it("validates proposed corrections without recreating the entire archive", async () => {
    const session = await inspectDocxFootnotes(await workingPackage().generateAsync({ type: "arraybuffer" }));
    const [note] = session.notes;
    const patch = { id: note.id, originalText: note.text, start: 0, end: note.text.length, replacement: "New citation", approved: true };
    const generate = vi.spyOn(JSZip.prototype, "generateAsync");
    try {
      expect(await checkStyledFootnote(session, patch)).toBeNull();
      expect(generate).not.toHaveBeenCalled();
      expect(await checkStyledFootnote(session, { ...patch, start: -1 })).not.toBeNull();
      await embedStyledFootnotes(session, [patch]);
      expect(generate).toHaveBeenCalledOnce();
    } finally { generate.mockRestore(); }
  });

  it.skipIf(!process.env.RELEX_HEAVY_DOCX)("can open, patch and re-open a near-50 MB DOCX while preserving the images", async () => {
    const original = new Uint8Array(readFileSync(process.env.RELEX_HEAVY_DOCX!)).buffer;
    expect(original.byteLength).toBeGreaterThan(45 * 1024 * 1024);
    expect(original.byteLength).toBeLessThanOrEqual(DOCX_MAX_FILE_BYTES);
    const started = performance.now();
    const session = await inspectDocxFootnotes(original);
    const opened = performance.now();
    const [note] = session.notes;
    const patch = { id: note.id, originalText: note.text, start: 0, end: note.text.length, replacement: "Test citation replacement", approved: true, allowFormattingNormalization: true };
    expect(await checkStyledFootnote(session, patch)).toBeNull();
    const output = await embedStyledFootnotes(session, [patch]);
    const exported = performance.now();
    const reopened = await inspectDocxFootnotes(new Uint8Array(output).buffer);
    expect(reopened.notes[0].text).toBe(patch.replacement);
    const old = await JSZip.loadAsync(original);
    const updated = await JSZip.loadAsync(output);
    const media = Object.keys(old.files).filter(x => x.startsWith("word/media/") && !old.files[x].dir);
    expect(media.length).toBeGreaterThan(0);
    for (const path of media) {
      const before = Buffer.from(await old.files[path].async("uint8array"));
      const after = Buffer.from(await updated.files[path].async("uint8array"));
      expect(after.equals(before)).toBe(true);
    }
    console.info(`Heavy DOCX: ${(original.byteLength/1048576).toFixed(2)} MiB; open ${Math.round(opened-started)} ms; validate+export ${Math.round(exported-opened)} ms on local Node/jsdom`);
  }, 30000);
});
