#!/usr/bin/env node
// Run one offline rehearsal. PostgreSQL lives only in this process.
// Do not use dotenv, construct a network client, or echo source content.
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { PGlite } from "@electric-sql/pglite";
import { indexBatch } from "../supabase/functions/legal-research-v2/corpus/indexer.ts";
import { lookupJudgment, lookupLaw } from "../supabase/functions/legal-research-v2/corpus/lookup.ts";

const file = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const demo = [
  { source_type: "israeli_law", title: "חוק דוגמה (חלק כללי) [נוסח משולב]",
    content: "כותרת 14. טעות (א) כלל בדיקה. (ב) חריג בדיקה. 15. הוראה אחרת." },
  { source_type: "israeli_law", title: "חוק דוגמה (חלק כללי) (תיקון), התשע״ח-2018",
    content: "1. שינוי סעיף 14. 2. תחילת התיקון." },
  { source_type: "caselaw", title: 'ע"א 820/20 פסק דין (12.1.2020)', case_number: 'ע"א 820/20',
    decision_date: "12.1.2020", content: '820/20 א"ע\nהערעור את לקבל יש\nניתן היום, 15.3.2022' },
];

async function* readRows(path) {
  if (!path) { yield* demo; return; }
  if (!statSync(path).isFile()) throw new Error("Expected regular file");
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (typeof row?.content !== "string" || typeof row.title !== "string" || typeof row.source_type !== "string") {
      throw new Error("Missing source fields");
    }
    yield row;
  }
}

async function rehearse(path) {
  const db = new PGlite();
  const report = { loaded: 0, indexed: 0, unchangedOnSecondPass: 0, sections: 0, subsections: 0,
    docketKeys: 0, dated: 0, reordered: 0, warnings: Object.create(null) };
  try {
    const tables = file("supabase/migrations/20260407203156_65a18dee-921a-4292-9bd7-ad14749b5831.sql")
      .split("-- Create legal_documents table")[1].split("-- RLS policies")[0]
      .split("extensions.vector(768)").join("text");
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls;" + tables);
    await db.exec(file("supabase/migrations/20260408101801_7360bdd4-5266-4279-866a-72b187957966.sql"));
    await db.exec("grant select on legal_documents to service_role");
    await db.exec(file("drizzle/migrations/0021_corpus_index.sql"));
    await db.transaction(async tx => {
      for await (const row of readRows(path)) {
        await tx.query(`insert into public.legal_documents
           (id,source_type,title,citation,source_url,content,case_number,decision_date,ingestion_status)
           values (coalesce($1::uuid,gen_random_uuid()),$2,$3,$4,$5,$6,$7,$8,$9)`,
        [row.id ?? null, row.source_type, row.title, row.citation ?? row.title, row.source_url ?? null,
          row.content, row.case_number ?? null, row.decision_date ?? null, row.ingestion_status ?? "complete"]);
        report.loaded++;
      }
    });
    await db.exec("set role service_role");
    for (const verify of [false, true]) {
      let after = null;
      do {
        const result = await indexBatch(db, { mode: "build", after, limit: 60 });
        if (verify) {
          if (result.written) throw new Error("Rebuilt unchanged source");
          report.unchangedOnSecondPass += result.unchanged;
        } else {
          report.indexed += result.written;
          for (const key of ["sections","subsections","docketKeys","dated","reordered"]) report[key] += result[key];
          for (const [key,n] of Object.entries(result.warnings)) report.warnings[key] = (report.warnings[key] ?? 0) + n;
        }
        after = result.nextAfter;
      } while (after);
    }
    if (report.indexed !== report.unchangedOnSecondPass) throw new Error("Inconsistent scan");
    if (!path) {
      const law = await lookupLaw(db, {title: "חוק דוגמה (חלק כללי)", section: "14(ב)"});
      const judgment = await lookupJudgment(db, "ע״א 820-20");
      if (law.candidates[0]?.source_text !== "(ב) חריג בדיקה." ||
          judgment.candidates[0]?.decision_on !== "2022-03-15") throw new Error("Unexpected demo results");
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await db.close();
  }
}

const [option, path, ...extra] = process.argv.slice(2);
if (extra.length || !((option === "--demo" && !path) || (option === "--file" && path))) {
  console.error("Expected --demo or --file <local.ndjson>");
  process.exitCode = 2;
} else {
  try { await rehearse(path); }
  catch { console.error("Local rehearsal failed. Check source format and database constraints."); process.exitCode = 1; }
}
