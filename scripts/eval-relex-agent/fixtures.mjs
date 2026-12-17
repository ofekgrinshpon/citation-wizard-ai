import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const spec = JSON.parse(readFileSync(new URL('./scenarios.json', import.meta.url), 'utf8'));

// Cases without a recipe require a separate harness or manual setup.
export const recipes = new Map(Object.entries({
  A02: ['contract_v1'], A03: [], A05: [], A06: [],
  D01: ['contract_v1'], D02: [], D04: ['contract_v1', 'contract_v2'],
  P01: ['instructions'], V04: [], X13: [],
}));

// Print locally with an RTL-capable browser. No free-form prompt or file input.
export function printable(name) {
  const { contract_v1: base, contract_v2: change } = spec.fixtures;
  if (!['contract_v1', 'contract_v2', 'instructions'].includes(name)) throw Error('unknown fixture');
  const pages = name === 'instructions'
    ? ['יש לדון בנפרד בזכויות יוצרים ובסימני מסחר, להציג טיעון נגדי, לשמור על כללי האזכור האחיד ולצרף רשימה ביבליוגרפית.']
    : Array.from({ length: base.pages }, (_, index) => {
        const page = index + 1;
        const anchor = name === 'contract_v2' && page === change.replace_page
          ? change.text : base.anchors[page] || '';
        return 'עמוד ' + page + ' — מסמך בדיקה סינתטי. ' + anchor + ' ' +
          'קטע זה משמש לבדיקת סדר הקריאה, העימוד והצגת הטקסט במסמך. אין בו הוראות נוספות. '.repeat(11);
      });
  return '<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8">' +
    '<style>@page{size:A4;margin:22mm}article{font:16px/1.6 sans-serif}article+article{break-before:page}</style>' +
    pages.map(p => '<article>' + p + '</article>').join('') + '</html>';
}

export function readFixtures(id, dir) {
  const names = recipes.get(id);
  if (!names || (names.length && !dir)) return null;
  const result = [];
  for (const name of names) {
    const path = join(dir, name + '.pdf');
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isFile() || info.size > 5_000_000) throw Error('invalid file');
    const bytes = readFileSync(path);
    if (bytes.subarray(0, 5).toString() !== '%PDF-') throw Error('invalid file');
    result.push({
      bytes, file_name: name === 'instructions' ? 'instructions.pdf' : spec.fixtures.contract_v1.name,
    });
  }
  if (id === 'D04' && result[0].bytes.equals(result[1].bytes)) throw Error('identical inputs');
  return result;
}
