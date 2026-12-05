import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { inspectDocxFootnotes, embedStyledFootnotes } from '@/lib/docxFootnoteRoundtrip';
import { resolveIsraeliPrimaryLaw } from '../../supabase/functions/_shared/israeliLaw/resolver';
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
describe('Israeli-law Word approval boundary with real DOCX roundtrip', () => {
  it('writes page 8 only to the approved note, preserving the unapproved note and document XML', async () => {
    const first = 'חוק החוזים האחידים 1982 פרסום מקורי';
    const second = 'חוק השליחות 1965 פרסום מקורי';
    const unapprovedXml = `<w:footnote w:id="2"><w:p><w:r><w:rPr><w:i/></w:rPr><w:t>${second}</w:t></w:r></w:p></w:footnote>`;
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    const document = `<w:document xmlns:w="${W}"><w:body><w:p><w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:footnoteReference w:id="2"/></w:r></w:p></w:body></w:document>`;
    zip.file('word/document.xml', document);
    zip.file('word/styles.xml', `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:rPr/></w:style></w:styles>`);
    zip.file('word/footnotes.xml', `<w:footnotes xmlns:w="${W}"><w:footnote w:id="1"><w:p><w:r><w:t>${first}</w:t></w:r></w:p></w:footnote>${unapprovedXml}</w:footnotes>`);
    const session = await inspectDocxFootnotes(await zip.generateAsync({ type: 'arraybuffer' }));
    const result = resolveIsraeliPrimaryLaw(first);
    expect(result?.publication?.firstPage).toBe(8);
    if (!result) throw new Error('Expected bound original');
    const output = await embedStyledFootnotes(session, [
      { id: '1', originalText: first, start: 0, end: first.length, replacement: result.citation, approved: true },
      { id: '2', originalText: second, start: 0, end: second.length, replacement: 'DO NOT APPLY', approved: false },
    ], []);
    const archive = await JSZip.loadAsync(output);
    expect(await archive.file('word/footnotes.xml')?.async('string')).toContain(unapprovedXml);
    expect(await archive.file('word/document.xml')?.async('string')).toBe(document);
    const again = await inspectDocxFootnotes(new Uint8Array(output).buffer);
    expect(again.notes.find(n => n.id === '1')?.text).toContain('ס"ח 8');
    expect(again.notes.find(n => n.id === '2')?.text).toBe(second);
  });
});
