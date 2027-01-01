// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { indexBatch, type Database } from "../../supabase/functions/legal-research-v2/corpus/indexer.ts";
import { lookupJudgment, lookupLaw, readOriginal, searchCorpus } from "../../supabase/functions/legal-research-v2/corpus/lookup.ts";

const file = (path: string) => readFileSync(path, "utf8");
const name = "חוק הבדיקה";
const law = "📙 מבוא 7. קביעה [תיקון: תשע״ז] תוכן. 25ח. ליקויים (א) (1) כלל ראשון. (2) חלופה אחרת. (ב) פירוט נוסף. 25יד. הוראות. 25טו. סייגים.";
const civil = 'אזרחיים לערעורים משפט כבית בשבתו העליון המשפט בבית\n2274/21 א"ע\nדיון בפסק דין מיום 18.02.2021\n' +
  'של דינו לפסק 173-172 בפסקאות כאמור הערעור את לקבל אחד-פה הוחלט\n.(1.1.2023) ג"התשפ בטבת \u0027ח ,היום ניתן\n67';
const criminal = 'ע" פ5121/98 כותרת בדיקה\n' + "דיון ארוך. ".repeat(21000) +
  '\nעבירות משלוש המערער את לזכות יש\nהיום ניתן ,ו \u0027התשס באייר" ו)4.5.2006 .(';

let db: PGlite;
async function add(title: string, content = law, kind = "israeli_law", number: string | null = null, date: string | null = null) {
  return (await db.query<{id:string}>(`insert into legal_documents
    (source_type,title,content,citation,case_number,decision_date) values ($1,$2,$3,$2,$4,$5) returning id`,
    [kind, title, content, number, date])).rows[0].id;
}
const build = () => indexBatch(db, {mode:"build"});
async function review(id: string, start: string, end: string) {
  await db.exec("reset role");
  try {
    await db.query(`insert into research_corpus.edition_reviews
      (document_id,stamp,law_key,edition,valid_from,valid_until,evidence)
      select document_id,stamp,law_key,edition,$2,$3,'Synthetic review'
      from research_corpus.documents where document_id=$1`,[id,start,end]);
  } finally { await db.exec("set role service_role"); }
}

describe("index on an isolated PostgreSQL library", () => {
  beforeAll(async () => {
    db = new PGlite();
    const tables = file("supabase/migrations/20260407203156_65a18dee-921a-4292-9bd7-ad14749b5831.sql")
      .split("-- Create legal_documents table")[1].split("-- RLS policies")[0]
      .split("extensions.vector(768)").join("text");
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls;" + tables);
    await db.exec(file("supabase/migrations/20260408101801_7360bdd4-5266-4279-866a-72b187957966.sql"));
    await db.exec("grant select on legal_documents to service_role");
    await db.exec(file("drizzle/migrations/0021_corpus_index.sql"));
  }, 90000);
  beforeEach(async () => { await db.exec("reset role; truncate legal_documents cascade"); });
  afterAll(async () => { await db?.close(); });

  it("indexes flat subsections in PostgreSQL scalar offsets and keeps source rows untouched", async () => {
    const id = await add(name+" [נוסח משולב]");
    const before = (await db.query("select * from legal_documents")).rows;
    await db.exec("set role service_role");
    expect(await indexBatch(db)).toMatchObject({ written:0, sections:4, subsections:4 });
    expect((await lookupLaw(db,{title:name})).status).toBe("missing");
    expect(await build()).toMatchObject({written:1,sections:4});
    expect(await build()).toMatchObject({written:0,unchanged:1});
    const hit = await lookupLaw(db,{title:name, section:"סעיף 25ח(א)(2)"});
    expect(hit.status).toBe("candidate");
    const item = hit.candidates[0];
    expect(item).toMatchObject({id,section:"25ח",subsection:"א/2",source_text:"(2) חלופה אחרת."});
    expect([...law].slice(item.start_char!,item.end_char!).join("")).toBe(item.source_text);
    expect((await lookupLaw(db,{title:name,section:"25ח",subsection:"א"})).candidates[0].source_text).toBe("(א) (1) כלל ראשון. (2) חלופה אחרת.");
    expect((await lookupLaw(db,{title:name,section:"25טו"})).candidates[0].source_text).toBe("25טו. סייגים.");
    expect((await lookupLaw(db,{title:name,section:"25ט"})).status).toBe("section_missing");
    expect((await db.query("select * from legal_documents")).rows).toEqual(before);
  });

  it("keeps two separate section 14s and excludes unrequested subjects", async () => {
    await add(name+" (חלק כללי)", "14. דוגמה (א) עניין אחד. (ב) סייג.");
    await add(name+" (פיצויים)", "14. קצבה לדוגמה.");
    await build();
    expect((await lookupLaw(db,{title:name+" (חלק כללי)",section:"14(ב)"})).candidates[0].source_text).toBe("(ב) סייג.");
    expect((await lookupLaw(db,{title:name+" (פיצויים)",section:"14"})).candidates[0].source_text).toBe("14. קצבה לדוגמה.");
    expect((await lookupLaw(db,{title:name,section:"14"})).status).toBe("missing");
  });

  it("keeps original, amending, historical and consolidated texts separate across a review boundary", async () => {
    await add(name+" (נוסח מקורי)");
    const hist = await add(name+" (נוסח היסטורי)", "7. נוסח קודם.");
    await add(name+" (תיקון), התשע״ז–2017", "16. תחילה ותחולה.");
    const current = await add(name+" [נוסח משולב]");
    await add(name);
    await build();
    await db.exec("set role service_role");
    const at = (asOf:string) => lookupLaw(db,{title:name,section:"7",asOf});
    expect((await at("2016-08-15")).status).toBe("no_reviewed_edition");
    expect((await lookupLaw(db,{title:name})).candidates).toHaveLength(4);
    expect((await lookupLaw(db,{title:name+" (תיקון)",section:"16"})).candidates[0].source_text).toBe("16. תחילה ותחולה.");
    await review(hist,"2015-01-01","2017-10-01");
    await review(current,"2017-10-01","2021-02-01");
    expect((await at("2017-09-30")).candidates[0].source_text).toBe("7. נוסח קודם.");
    expect((await at("2017-10-01")).candidates[0].id).toBe(current);
    expect((await at("2021-02-01")).status).toBe("no_reviewed_edition");
    expect((await lookupLaw(db,{title:name,edition:"amendment",asOf:"2017-10-01"})).candidates).toHaveLength(0);
    await db.exec("reset role");
    const overlap = await add(name+" (נוסח היסטורי)", "2. נוסח נוסף.");
    await build();
    await review(overlap,"2015-01-01","2018-01-01");
    expect((await at("2016-08-15")).status).toBe("ambiguous");
  });

  it("invalidates stale versions and their reviews before a rebuild and removes deleted rows", async () => {
    const id = await add(name+" [נוסח משולב]");
    await build();
    await review(id,"2010-01-01","2025-01-01");
    const old = (await lookupLaw(db,{title:name})).candidates[0];
    await db.exec("reset role; update legal_documents set content='14. נוסח אחר.'");
    expect((await lookupLaw(db,{title:name})).status).toBe("missing");
    expect(await searchCorpus(db,"ליקויים")).toEqual([]);
    expect(await readOriginal(db,id,old.stamp)).toBeNull();
    expect((await build()).written).toBe(1);
    expect((await lookupLaw(db,{title:name,asOf:"2019-02-01"})).status).toBe("no_reviewed_edition");
    expect((await lookupLaw(db,{title:name,section:"25ח"})).status).toBe("section_missing");
    await db.exec("delete from legal_documents");
    for (const table of ["documents","provisions","edition_reviews","discovery"]) {
      expect((await db.query("select 1 from research_corpus."+table)).rows).toEqual([]);
    }
  });

  it("uses both docket separators, a signature date and discovery-only corrected text even after 200k", async () => {
    const id = await add('ע"א 2274/21 דוגמה (18.02.2021)',civil,"caselaw",'ע"א 2274/21',"18.02.2021");
    const id2 = await add('ע"פ 5121-98 דוגמה',criminal,"supreme_court_il");
    await db.exec("set role service_role");
    expect(await build()).toMatchObject({written:2,docketKeys:2,reordered:2,dated:2});
    for (const q of ["ע״א 2274/21","2274-21"]) {
      const r = (await lookupJudgment(db,q)).candidates[0];
      expect(r).toMatchObject({id,decision_on:"2023-01-01",supplied_date:"18.02.2021",reading_order:"reordered"});
      expect(r.warnings).toContain("decision_date_conflict");
      expect((await readOriginal(db,id,r.stamp))?.content).toBe(civil);
    }
    for (const q of ["5121/98","ע״פ 5121-98"]) {
      expect((await lookupJudgment(db,q)).candidates[0]).toMatchObject({id:id2,decision_on:"2006-05-04"});
    }
    const [result] = await searchCorpus(db,"לזכות המערער");
    expect(result.discovery_only).toBe(true);
    expect(result.display_text).toContain("יש לזכות את המערער");
    expect((await readOriginal(db,id2,result.stamp))?.content).toBe(criminal);
  },30000);

  it("keeps collisions across proceeding types visible without binding a wrong typed docket",async () => {
    await add("ע״א 204/20 דוגמה","ע״א 204/20\nנתון", "caselaw");
    await add("ע״פ 204/20 דוגמה","ע״פ 204/20\nנתון", "caselaw");
    await build();
    expect((await lookupJudgment(db,"204-20")).status).toBe("ambiguous");
    expect((await lookupJudgment(db,"ע״א 204-20")).candidates).toHaveLength(1);
    expect((await lookupJudgment(db,"רע״א 204/20")).status).toBe("missing");
  });

  it("never widens a dated title, numbered amendment or qualified court", async () => {
    await add(name+" (תיקון מס׳ 6), התשע״ז-2017", "16. תחולה.");
    await add('ע״א (מחוזי חיפה) 204/20 דוגמה','ע״א (מחוזי חיפה) 204/20\nהכרעה',"caselaw");
    await build();
    expect((await lookupLaw(db,{title:name,section:"16"})).status).toBe("missing");
    expect((await lookupLaw(db,{title:name+" (תיקון מס׳ 5)"})).status).toBe("missing");
    expect((await lookupLaw(db,{title:name+" (תיקון מס׳ 6)"})).status).toBe("candidate");
    expect((await lookupLaw(db,{title:name+" (תיקון מס׳ 6), התשע״ח–2018"})).status).toBe("missing");
    expect((await lookupJudgment(db,"ע״א (מחוזי חיפה) 204-20")).status).toBe("candidate");
    expect((await lookupJudgment(db,"ע״א (מחוזי מרכז) 204-20")).status).toBe("missing");
    await add(name+" (נוסח ליום 30.1.2020)","14. הוראה.");
    await build();
    expect((await lookupLaw(db,{title:name+" (נוסח ליום 30.1.2016)"})).status).toBe("missing");
    expect((await lookupLaw(db,{title:name+" (נוסח ליום 30.1.2020)"})).status).toBe("candidate");
  });

  it("bounds batches and excludes unfinished or non-library types", async () => {
    for (let i=0;i<3;i++) await add(name);
    await add(name, " ", "caselaw");
    await add(name, law, "journal_article");
    const id = await add(name);
    await db.query("update legal_documents set ingestion_status='partial' where id=$1", [id]);
    const first = await indexBatch(db,{mode:"build",limit:2});
    expect(first.written).toBe(2);
    const second = await indexBatch(db,{mode:"build",limit:2,after:first.nextAfter});
    expect(second).toMatchObject({written:1,nextAfter:null});
    expect((await build()).unchanged).toBe(3);
    await expect(indexBatch(db,{limit:0})).rejects.toThrow();
  });

  it("rolls the entire projection back on a failed write", async () => {
    await add(name);
    await build();
    const fail: Database = {
      query: db.query.bind(db),
      transaction: fn => db.transaction(tx => fn({
        query: async (sql,args) => {
          if (sql.includes("insert into research_corpus.discovery")) throw new Error("Simulated failure");
          return tx.query(sql,args);
        },
      })),
    };
    await expect(indexBatch(fail,{mode:"build",force:true})).rejects.toThrow("Simulated failure");
    expect((await lookupLaw(db,{title:name,section:"25ח"})).candidates[0].source_text).toContain("ליקויים");
  });

  it("keeps the derived data private and prevents readers from issuing reviews or mutating originals",async () => {
    for (const role of ["anon","authenticated","service_role"]) {
      const service = role === "service_role";
      expect((await db.query(`select has_schema_privilege($1,'research_corpus','usage') as usage,
         has_table_privilege($1,'research_corpus.documents','select') as docs,
         has_table_privilege($1,'research_corpus.edition_reviews','insert,update,delete') as review,
         has_table_privilege($1,'research_corpus.source_versions','update') as via_view`,[role])).rows)
        .toEqual([{usage:service,docs:service,review:false,via_view:false}]);
    }
    await db.exec("set role authenticated");
    await expect(lookupLaw(db,{title:name})).rejects.toBeTruthy();
  });

  it("does not silently ignore a malformed or conflicting filter",async () => {
    await expect(lookupLaw(db,{title:name,section:"14;select 1"})).rejects.toThrow();
    await expect(lookupLaw(db,{title:name,subsection:"א"})).rejects.toThrow();
    await expect(lookupLaw(db,{title:name+" (תיקון)",edition:"original"})).rejects.toThrow();
    await expect(lookupLaw(db,{title:name,asOf:"2023-02-29"})).rejects.toThrow();
    await expect(lookupJudgment(db,"bad/21")).rejects.toThrow();
  });

  it("resolves a short heading using its own year, with separate intact immediate parent context", async () => {
    const early = await add(name + ", 1911", "48. ישן (א) הגדרה שונה.");
    const text = 'class="mw-parser-output"> הורדה מתוך ויקיטקסט, מאגר הטקסטים החופשי ' +
      name + " מתוך " + name + ", התשס״ח–2007 2000123 📗 48. בדיקה (א) תנאי מקדים: (1) דוגמה. (2) אחרת. (ב) סייג.";
    const modern = await add(name,text);
    await build();
    expect((await lookupLaw(db,{title:name,section:"48(א)(1)"})).status).toBe("ambiguous");
    const q = {title:name + ", התשס״ח–2007",section:"48(א)(1)"};
    const result = await lookupLaw(db,q);
    expect(result.status).toBe("candidate");
    const item=result.candidates[0];
    expect(item).toMatchObject({id:modern, title:name, title_year:2007,year_basis:"heading",
      source_text:"(1) דוגמה.",parent_text:"(א) תנאי מקדים: (1) דוגמה. (2) אחרת."});
    expect([...text].slice(item.parent_start_char!,item.parent_end_char!).join("")).toBe(item.parent_text);
    expect((await lookupLaw(db,{title:name + ", 1911"})).candidates[0].id).toBe(early);
    expect((await lookupLaw(db,{title:name + ", 2008"})).status).toBe("missing");
    expect((await lookupLaw(db,{...q,asOf:"2007-12-30"})).status).toBe("no_reviewed_edition");
    expect((await lookupLaw(db,{...q,section:"48(ד)"})).candidates[0].parent_text).toBeNull();
    const first = (await lookupLaw(db,{...q,section:"48(א)"})).candidates[0];
    expect(first.parent_text).toMatch(/^48\. בדיקה .+סייג\.$/u);
    expect((await lookupLaw(db,{...q,section:"48"})).candidates[0].parent_text).toBeNull();
    await db.query("update legal_documents set content=$2 where id=$1",[modern,text.replace("2007","2008")]);
    expect((await lookupLaw(db,q)).status).toBe("missing");
    expect(await build()).toMatchObject({written:1,unchanged:1});
    expect((await lookupLaw(db,q)).status).toBe("missing");
  });

  it("will not silently use either of two conflicting title years", async () => {
    await add(name + ", 1999", name + ", 1989\n7. דוגמה.");
    await build();
    const conflict = await lookupLaw(db,{title:name});
    expect(conflict.status).toBe("ambiguous");
    expect(conflict.candidates[0].warnings).toContain("title_year_conflict");
    for(const year of [1999,1989]) {
      expect((await lookupLaw(db,{title:name+", "+year})).status).toBe("missing");
    }
  });

  it("offers dated publications separately without granting historical coverage",async () => {
    const title = "חוק השכירות והשאילה";
    await add(title+" [נוסח משולב]", "16. תוכן החוק העיקרי בלבד.");
    await build();
    const prior = await lookupLaw(db,{title,section:"7",asOf:"2016-04-03"});
    expect(prior).toMatchObject({status:"no_reviewed_edition",dateBasis:"unverified",candidates:[]});
    expect(prior.related_publications.map(p=>p.form)).toEqual(["original","amendment"]);
    const transition = await lookupLaw(db,{title:title+" (תיקון), 2017",section:"16(ב)"});
    expect(transition.status).toBe("missing");
    expect(transition.related_publications).toHaveLength(1);
    expect(transition.related_publications[0].locators).toContain("16(ב)");
    expect((await lookupLaw(db,{title,section:"16"})).candidates[0].source_text).toContain("העיקרי");
  });
});
