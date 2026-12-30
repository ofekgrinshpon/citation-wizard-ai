// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleQuickGroup, type QuickDb, type QuickServices } from "../../supabase/functions/citation-chat/quickGroup";
import { citationFingerprint } from "../../supabase/functions/_shared/citationUsageGuard";
import { splitQuickInput } from "../../supabase/functions/_shared/quickSplit";
import { RULEPACK_MANIFEST } from "../../supabase/functions/_shared/citationPure/rulepack";
import { escapeCitationLiteral } from "../../supabase/functions/_shared/citationPure/segments";

const user = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const group = "00000000-0000-4000-8000-000000000003";
const project = "00000000-0000-4000-8000-000000000004";
const sqlFile = (name: string) => readFileSync("supabase/migration-drafts/" + name + ".sql", "utf8");
let db: PGlite;
type Claim = {index: number; requestId: string; attemptToken: string};
type Receipt = {
  ok: boolean; error?: string; charged: number; reserved: number; output: string;
  items: {status: string; text: string; requestId: string | null; output: string}[];
  claims: Claim[];
};
async function value<T = unknown>(sql: string, params: unknown[] = []) {
  return (await db.query<{value: T}>("select " + sql + " as value", params)).rows[0]?.value;
}
const parts = [
  {kind: "source", text: "חוק ראשון"},
  {kind: "source", text: "חוק שני"},
  {kind: "ibid", text: "שם בס' 5 (1)."},
];
const planFor = (rows: typeof parts) => rows.map(p => p.kind === "source"
  ? {messages: [{role: "user", content: p.text}], rawInput: p.text, foreignLookup: null, batchId: null}
  : null);
function begin(retry: string[] = [], rows = parts, plan: unknown = planFor(rows), projectId: string | null = null, groupId = group) {
  return value<Receipt>("public.begin_quick_group($1,$2,$3,$4,$5,$6,$7)", [
    user, groupId, projectId, rows.map(p => p.text).join("; "), JSON.stringify(rows), JSON.stringify(plan), JSON.stringify(retry),
  ]);
}
function start(c: Claim) {
  return value("public.start_quick_item($1,$2,$3,$4)", [user, group, c.requestId, c.attemptToken]);
}
async function finish(c: Claim, status: "succeeded" | "failed" | "unknown", text: string | null = null, result = text) {
  if (status !== "failed") await start(c);
  return value<Receipt>("public.finish_quick_item($1,$2,$3,$4,$5,$6,$7)", [
    user, group, c.requestId, c.attemptToken, status, text, result === null ? null : JSON.stringify({content: result}),
  ]);
}
const read = (owner = user) => value<Receipt>("public.get_quick_group($1,$2)", [owner, group]);

// Feed real, named parameters to the PostgreSQL functions. The only simulated
// boundary is the external provider. No database/network credentials are read.
const localDb: QuickDb = (name,args) => {
  if (!["get_quick_group","begin_quick_group","start_quick_item","finish_quick_item"].includes(name)) {
    throw new Error("Unexpected RPC");
  }
  const named = Object.keys(args).map((k,i) => {
    if (!/^_[a-z_]+$/.test(k)) throw new Error("Unexpected parameter");
    return k + " => $" + (i + 1);
  });
  return value<Awaited<ReturnType<QuickDb>>>("public." + name + "(" + named.join(",") + ")",
    Object.values(args).map(a => a && typeof a === "object" ? JSON.stringify(a) : a));
};
const localServices: QuickServices = {
  userId:user,db:localDb,
  run:async () => { throw new Error("Unexpected engine call"); },
  verify:async () => false,propose:async () => null,
};
function action(raw: string) {
  const sourceParts = splitQuickInput(raw);
  return {version:1,action:"create",groupId:group,projectId:project,raw,parts:sourceParts,hints:sourceParts.map(() => null)};
}
beforeAll(async () => {
  db = new PGlite();
  await db.exec(readFileSync("src/test/fixtures/citationPassBaseline.sql", "utf8"));
  // The shared fixture stubs fingerprint, validator and legacy refund.
  // Exercise the actual SQL definitions here, including the 24h contract.
  const guards = sqlFile("20261013100000_citation_request_refund_guards");
  await db.exec(`
    alter table public.credit_ledger add column id uuid default gen_random_uuid();
    drop function public.refund_credits_for_user(uuid,text,text);
    drop function public._citation_canonical_json(jsonb);
    drop function public._citation_execution_fingerprint(jsonb);
    drop function public._citation_recovery_valid(jsonb,text);
    create table public.projects (id uuid primary key,user_id uuid);
    create table public.citation_history (
      id uuid primary key default gen_random_uuid(),user_id uuid, project_id uuid references public.projects(id) on delete cascade,
      source_type text, raw_input text not null, formatted_output text not null
    );
  `);
  await db.exec(guards.slice(guards.indexOf("CREATE OR REPLACE FUNCTION public._citation_canonical_json("),
    guards.indexOf("CREATE OR REPLACE FUNCTION public.begin_citation_request(")));
  await db.exec(guards.slice(guards.indexOf("CREATE OR REPLACE FUNCTION public.refund_credits_for_user("),
    guards.indexOf("CREATE OR REPLACE FUNCTION public.finish_citation_request(")));
  await db.exec(sqlFile("20261013163000_citation_recovery_history_identity"));
  // pg_get_functiondef hashes on hosted PostgreSQL differ from the fixture.
  await db.exec(sqlFile("20261124180000_citation_pass_checkout").replace(/DO \$gate\$[\s\S]*?\$gate\$;/, ""));
  for (const name of ["20261125195300_takbull_page_completed_status","20261124181500_citation_pass_owner_pilot",
    "20261125220000_takbull_settle_paid_package","20261125223000_pool_free_sources_after_pass"]) await db.exec(sqlFile(name));
  await db.exec(sqlFile("20261130140000_open_ended_citation_passes").replace(/DO \$guard\$[\s\S]*?\$guard\$;/, ""));
  await db.exec(sqlFile("20261229000000_quick_citation_groups"));
  await db.exec(sqlFile("20261230000000_quick_country_compat"));
}, 30000);
beforeEach(async () => {
  await db.exec("BEGIN; select set_config('test.role','service_role',true)");
  await db.query("select set_config('test.uid',$1,true)", [user]);
  await db.query("insert into public.profiles(id) values($1),($2)", [user,other]);
  await db.query("insert into public.projects(id,user_id) values($1,$2)", [project,user]);
});
afterEach(async () => { await db.exec("ROLLBACK"); });
afterAll(async () => { await db?.close(); });

describe("Quick Citation groups, real local SQL with synthetic accounts", () => {
  it("executes the handler through the real RPCs, with two locally verified laws and no public plan or permits", async () => {
    const body = action("חוק־יסוד: כבוד האדם וחירותו; חוק העונשין");
    const done = await handleQuickGroup(body,localServices);
    expect(done).toMatchObject({ok:true,charged:2,reserved:0});
    expect(done).not.toHaveProperty("claims");
    expect(done).not.toHaveProperty("plan");
    expect(JSON.stringify(done)).not.toContain("attemptToken");
    expect(await handleQuickGroup(body,localServices)).toEqual(done);
    const history = await value("(select formatted_output from public.citation_history)");
    expect(history).toMatch(/כבוד האדם וחירותו.*150; .*חוק העונשין.*226/);
    expect(done).toMatchObject({output:history});
  });

  it.each([
    ["חוק העונשין; ע״א 1111/01 פלוני נ׳ אלמוני", ["primary_legislation","case_law_database"],
      ["", "ע״א 1111/01 פלוני נ׳ אלמוני (נבו 1.1.2002)."], ["פסיקה (מאגר)"]],
    ['אפרת כהן "על חירות; ועל כבוד" משפטים (1999); משה לוי מבוא למשפט (2021)', ["article","book"],
      ['אפרת כהן "על חירות; ועל כבוד" משפטים א 12 (1999).',"משה לוי **מבוא למשפט** (2021)."], ["מאמר בכתב עת","ספר"]],
  ] as const)("keeps independent engine inputs, verifications, history and quota for %s", async (raw, types, outputs, labels) => {
    const body = {...action(raw),hints:types.map(type=>({type}))};
    const calls: string[] = [];
    const verifyCalls: string[] = [];
    const deps: QuickServices = {...localServices,
      run: async ({input}) => {
        const i = body.parts.findIndex(p=>p.text===input.rawInput);
        calls.push(input.rawInput!);
        return {candidate:outputs[i]};
      },
      verify: async (original,formatted,label) => {
        verifyCalls.push(label);
        return outputs[body.parts.findIndex(p=>p.text===original)]===formatted;
      },
    };
    const done = await handleQuickGroup(body,deps);
    expect(done).toMatchObject({ok:true,charged:2,reserved:0,items:[{status:"succeeded"},{status:"succeeded"}]});
    expect(await handleQuickGroup(body,deps)).toEqual(done);
    expect(verifyCalls.sort()).toEqual([...labels].sort());
    expect(calls.sort()).toEqual(body.parts.filter((_,i)=>outputs[i]).map(p=>p.text).sort());
    const stored = await read();
    expect(stored.output).toBe(stored.items.map(i=>i.output).join("; "));
    expect(stored.items[1].output).toBe(outputs[1]);
    expect(await value("(select formatted_output from public.citation_history)")).toBe(stored.output);
    expect(await value("(select count(*)::int from public.citation_trial_sources where state='succeeded')")).toBe(2);
  });

  const jordan = "R v Jordan, 2016 SCC 27, [2016] 1 S.C.R. 631 (Can.).";
  it.each([jordan, jordan.slice(0, -1)])("verifies a complete Canadian citation even when already formatted: %s", async raw => {
    const body = action("חוק העונשין; " + raw);
    const checks: string[][] = [];
    const deps: QuickServices = {...localServices, verify: async (...args) => {
      checks.push(args);
      return true;
    }};
    const done = await handleQuickGroup(body, deps);
    expect(done).toMatchObject({ok:true, charged:2, reserved:0, items:[
      {status:"succeeded"}, {status:"succeeded", output:jordan, charged:1},
    ]});
    expect(await handleQuickGroup(body, deps)).toEqual(done);
    expect(checks).toEqual([[raw, jordan, "לועזי"]]);
    expect(await value("(select formatted_output from public.citation_history)")).toBe((await read()).output);
    expect(await value("(select count(*)::int from public.citation_trial_sources where state='succeeded')")).toBe(2);
  });

  it("refunds an unchanged citation on rejection and retries only that source once", async () => {
    let checks = 0;
    const deps: QuickServices = {...localServices, verify: async () => ++checks === 2};
    const body = action("חוק העונשין; " + jordan);
    const partial = await handleQuickGroup(body, deps);
    expect(partial).toMatchObject({ok:true, charged:1, reserved:0, items:[
      {status:"succeeded"}, {status:"failed", charged:0, output:jordan + " [לא הושלם]"},
    ]});
    const [law, failed] = (await read()).items;
    const retry = {version:1, action:"retry", groupId:group, projectId:project, retryOf:failed.requestId};
    const done = await handleQuickGroup(retry, deps);
    expect(done).toMatchObject({ok:true, charged:2, reserved:0, items:[
      {requestId:law.requestId, status:"succeeded"}, {status:"succeeded", output:jordan},
    ]});
    expect(await handleQuickGroup(retry, deps)).toEqual(done);
    expect(checks).toBe(2);
    expect(await value("(select count(*)::int from public.citation_history)")).toBe(1);
    expect(await value("(select count(*)::int from public.citation_trial_sources where state<>'failed')")).toBe(2);
  });

  it("never sends a disabled template's raw fallback to verification or charges for it", async () => {
    const template = RULEPACK_MANIFEST.find(entry => entry.id === "ca.case.scc_neutral")!;
    const status = template.status;
    let calls = 0;
    try {
      template.status = "planned_disabled";
      const result = await handleQuickGroup(action("חוק העונשין; " + jordan), {
        ...localServices, verify: async () => { calls++; return true; },
      });
      expect(result).toMatchObject({ok:true, charged:1, reserved:0, items:[
        {status:"succeeded"}, {status:"failed", charged:0},
      ]});
      expect(calls).toBe(0);
    } finally {
      template.status = status;
    }
  });

  it("does not debit a plausible unverified citation or silently reduce a multi-line provider answer", async () => {
    let checks = 0;
    const deps: QuickServices = {...localServices,
      run:async ({ input })=>({candidate:input.rawInput==="ספר ראשון (2001)" ?
        "ספר ראשון (2001)." : "כותרת אחרת\nספר שני (2002)."}),
      verify:async ()=>{ checks++; return false; },
    };
    const body = action("חוק העונשין; ספר ראשון (2001); ספר שני (2002)");
    const done = await handleQuickGroup(body,deps);
    expect(done).toMatchObject({ok:true,charged:1,reserved:0,items:[
      {status:"succeeded"},{status:"failed",charged:0},{status:"failed",charged:0},
    ]});
    expect(checks).toBe(1);
    expect(await value("(select formatted_output from public.citation_history)"))
      .toContain("ספר ראשון (2001) [לא הושלם]; ספר שני (2002) [לא הושלם]");
  });

  it("saves all short forms around a GDPR input with exactly one net unit", async () => {
    const body = action('שם; לעיל ה״ש 5; Regulation (EU) 2016/679; שם בס׳ 5(1).');
    const done = await handleQuickGroup(body,localServices);
    expect(done).toMatchObject({ok:true,charged:1,reserved:0,items:[
      {status:"preserved"},{status:"preserved"},{status:"succeeded"},{status:"linked"},
    ]});
    expect(await value("(select raw_input from public.citation_history)")).toBe(body.raw);
    const full = await value("(select formatted_output from public.citation_history)");
    expect(full).toMatch(/^שם .*לעיל ה״ש 5.*2016\/679.*; שם בס׳ 5\(1\)\.$/);
    expect(done).toMatchObject({output:full});
  });

  it("retains seven positions from a multiline paste including a malformed RTL alias, without charging for backlinks", async () => {
    const raw = `דו"ח לדוגמה, לעיל ה"ש 32; ס' 6 (א) לחוק לדוגמה, לעיל ה"ש 8.
  עניין ראשון, לעיל ה"ש 1; עניין שני, לעיל ה"ש 6.
  מחבר, לעיל ה"ש 5.
  Regulation (EU) 2016/679 of the European Parliament and of the Council on the protection of natural persons with regard to the processing of personal data and on the free movement of such data (General Data Protection), 2016 O.J. (L 119) 1, art 6(1) (d)-(e) (להלן .(GDPR
  שם בס' 5 (1).`;
    const done = await handleQuickGroup(action(raw),localServices);
    expect(done).toMatchObject({ok:true,charged:1,reserved:0});
    const stored = await read();
    expect(stored.items.map(i => i.status)).toEqual([...Array(5).fill("preserved"),"succeeded","linked"]);
    expect(stored.output).toContain("Regulation (EU) 2016/679, art. 6(1)(d)–(e)");
    expect(stored.output).toContain("; שם בס' 5 (1).");
    expect(stored.output).toBe(stored.items.map(i => i.output).join("; "));
    for (const p of stored.items.slice(0,5)) expect(stored.output).toContain(p.text);
    expect(await value("(select formatted_output from public.citation_history)")).toEqual(stored.output);
    expect(await value("(select raw_input from public.citation_history)")).toBe(raw);
    expect(await value("(select count(*)::int from public.citation_trial_sources)")).toBe(1);
  });

  it("recovers a lost settlement acknowledgement through a single group read", async () => {
    let completed = 0;
    const deps: QuickServices = {...localServices,db:async (name,args) => {
      const reply = await localDb(name,args);
      if (name === "finish_quick_item") {
        completed++;
        throw new Error("Disconnected after commit");
      }
      return reply;
    }};
    const body = action("GDPR; חוק העונשין");
    const done = await handleQuickGroup(body,deps);
    expect(done).toMatchObject({ok:true,charged:2,reserved:0});
    expect(await handleQuickGroup(body,deps)).toEqual(done);
    expect(completed).toBe(4); // two slots, at most two identical finish calls per slot
  });

  it("retries exactly the same settlement after a connection failure before commit, without executing again", async () => {
    let invoked = 0;
    const calls: unknown[] = [];
    const deps: QuickServices = {...localServices, run: async () => {
      invoked++;
      return {approved:"Synthetic sample (2010)."};
    }, db:async (name,args) => {
      if (name === "finish_quick_item") {
        calls.push(structuredClone(args));
        if (calls.length === 1) throw new Error("Failure before commit");
      }
      return localDb(name,args);
    }};
    const body = action("ספר לדוגמה (2010); שם.");
    const done = await handleQuickGroup(body,deps);
    expect(done).toMatchObject({ok:true,charged:1,reserved:0});
    expect(invoked).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });

  it("grants each side a referral once using the exact fingerprint after a confirmed success", async () => {
    const referral = readFileSync("supabase/migrations/20261119020000_citation_referral_sources.sql","utf8");
    await db.exec(`
      alter table public.profiles add column created_at timestamptz default now(),
        add column referred_by_user_id uuid, add column referral_bonus_granted boolean default false,
        add column referral_first_action_at timestamptz;
      alter table public.citation_referral_config add column activated_at timestamptz;
      update public.citation_referral_config set enabled=true,activated_at=now()-interval '1 day';
      drop table public.citation_source_grants;
    `);
    await db.exec(referral.slice(referral.indexOf("CREATE TABLE public.citation_referral_awards"),
      referral.indexOf("CREATE FUNCTION public._citation_source_bonus")));
    await db.exec(referral.slice(referral.indexOf("CREATE FUNCTION public.confirm_citation_referral_success"),
      referral.indexOf("CREATE OR REPLACE FUNCTION public.grant_referral_bonus_if_eligible")));
    await db.query("update public.profiles set referred_by_user_id=$2 where id=$1",[user,other]);
    const events: unknown[] = [];
    const deps: QuickServices = {...localServices,onSuccess:async ({requestId,input}) => {
      events.push(await value("public.confirm_citation_referral_success($1,$2,$3,'provider')",
        [user,requestId,await citationFingerprint(input)]));
    }};
    const body = action("GDPR; חוק העונשין");
    const done = await handleQuickGroup(body,deps);
    expect(await handleQuickGroup(body,deps)).toEqual(done);
    expect(events).toEqual([{ok:true,granted:true,sources_each:10}]);
    expect(await value("public._citation_source_bonus($1)",[user])).toBe(10);
    expect(await value("public._citation_source_bonus($1)",[other])).toBe(10);
  });

  it("does not award on unresolved, failed, unknown or pending outcomes", async () => {
    let events = 0;
    const deps: QuickServices = {...localServices,onSuccess:async () => { events++; },
      run:async ({input}) => ({uncertain:input.rawInput === "חוק לדוגמה"})};
    const done = await handleQuickGroup(action("חוק לדוגמה; ספר לדוגמה (2010); שם."),deps);
    expect(done).toMatchObject({ok:true,charged:0,reserved:1});
    expect(events).toBe(0);
  });

  it("keeps the delivered citation when referral service is unavailable", async () => {
    const deps: QuickServices = {...localServices,onSuccess:async () => { throw new Error("Referral unavailable"); }};
    const done = await handleQuickGroup(action("GDPR; שם."),deps);
    expect(done).toMatchObject({ok:true,charged:1,reserved:0});
  });

  it("permits six proposals per rolling minute and account, only on ambiguous input, without billing", async () => {
    const gate = (owner = user) => value<boolean>("public.allow_quick_suggestion($1)",[owner]);
    let calls = 0;
    const deps: QuickServices = {...localServices,allowSuggestion:() => gate(),
      propose:async (_,offsets) => { calls++; return [offsets[0]]; }};
    const body = {action:"suggest",version:1,raw:"כותרת חופשית; חלק שני"};
    expect(await handleQuickGroup({...body,raw:"חוק העונשין; חוק החוזים"},deps)).toMatchObject({ok:false});
    expect(await handleQuickGroup(body,{...deps,allowSuggestion:undefined})).toEqual({ok:false,error:"SUGGESTION_LIMIT"});
    expect(await handleQuickGroup(body,{...deps,allowSuggestion:async () => { throw new Error("Offline"); }}))
      .toEqual({ok:false,error:"SUGGESTION_LIMIT"});
    expect(calls).toBe(0);
    for (let i=0;i<6;i++) await handleQuickGroup(body,deps);
    expect(await handleQuickGroup(body,deps)).toEqual({ok:false,error:"SUGGESTION_LIMIT"});
    expect(calls).toBe(6);
    expect(await gate(other)).toBe(true);
    expect(await gate(group)).toBe(false);
    await db.query("update public.quick_suggestion_limits set hits[1]=now()-interval '65 seconds' where user_id=$1",[user]);
    expect(await gate()).toBe(true);
    expect(await gate()).toBe(false);
    expect(await value("(select cardinality(hits) from public.quick_suggestion_limits where user_id=$1)",[user])).toBe(6);
    expect(await value("(select count(*)::int from public.citation_usage_requests)")).toBe(0);
    expect(await value("(select count(*)::int from public.citation_history)")).toBe(0);
  });

  it.each([
    ["AU","Wattle v Harbour [2020] FCA","case",{neutralYear:"2020",court:"FCA"}],
    ["CA","R v Jordan, 2016 SCC","case",{neutralYear:"2016"}],
    ["AU","Racial Discrimination Act (Cth)","statute",{code:"Cth"}],
    ["CA","Sample Act, RSC","statute",{revisionYear:"1985"}],
  ] as const)("retains %s input when the recovery schema lacks the lookup for %s",async (jurisdiction,text,kind,parsedFields)=>{
    // The installed recovery enum differs from the old fixture. Simulate the
    // observed set inside this test's rolled-back transaction only.
    const definition=await value<string>("pg_get_functiondef('public._citation_recovery_valid(jsonb,text)'::regprocedure)");
    const installed=definition.replace('["US","UK","OTHER","UNKNOWN","AU","CA"]',
      '["US","UK","OTHER","UNKNOWN","SG","NZ","IE","DE","ES"]');
    expect(installed).not.toEqual(definition);
    await db.exec(installed);
    const rows=[parts[0],{kind:"source",text},parts[2]];
    const plan=planFor(rows);
    const lookup={enabled:true,kind,rawInput:text,jurisdiction,parsedFields};
    const inputs=[plan[0],{...plan[1],foreignLookup:lookup},null];
    const r=await begin([],rows,inputs);
    expect(r.claims.map(c=>c.index)).toEqual([0]);
    const done=await finish(r.claims[0],"succeeded","First 2026.");
    expect(done).toMatchObject({charged:1,reserved:0,items:[
      {status:"succeeded"},{status:"preserved",text,requestId:null},{status:"preserved"},
    ]});
    expect(done.output).toContain(text+" [נשמר ללא עיבוד]");
    expect(await begin([],rows,inputs)).toEqual(done);
    expect(await value("(select count(*)::int from public.citation_usage_requests)")).toBe(1);
    expect(await value("(select formatted_output from public.citation_history)")).toBe(done.output);
  });

  it("does not change the shared validator or drop a lookup when the installed schema accepts it", async () => {
    const rows=[{kind:"source",text:"R v Jordan, 2016 SCC"},parts[0]];
    const [first,second]=planFor(rows);
    const lookup={enabled:true,kind:"case",rawInput:rows[0].text,jurisdiction:"CA"};
    const inputs=[{...first,foreignLookup:lookup},second];
    // The fixture already accepts CA. Preserve the exact qualified lookup.
    const r=await begin([],rows,inputs);
    expect(r.claims.map(c=>c.index)).toEqual([0,1]);
    expect(await value("(select plan #>> '{0,foreignLookup,jurisdiction}' from public.quick_citation_groups)")).toBe("CA");
  });

  it("on older validators preserves an unsupported country free and completes the other source", async () => {
    const rows = [{kind:"source",text:"[2014] SGCA 1"},parts[0]];
    const [first,second] = planFor(rows);
    const plan = [{...first,foreignLookup:{enabled:true,rawInput:rows[0].text,kind:"case",jurisdiction:"SG"}},second];
    const r = await begin([],rows,plan);
    expect(r.items.map(i => i.status)).toEqual(["preserved","pending"]);
    expect(r.claims.map(c => c.index)).toEqual([1]);
    expect(await finish(r.claims[0],"succeeded","second")).toMatchObject({ok:true,charged:1,reserved:0});
    expect(await value("(select count(*)::int from public.citation_usage_requests)")).toBe(1);
  });

  it("releases both reservations when the sole worker loses its permits before invoking an engine", async () => {
    let called = 0;
    const deps: QuickServices = {...localServices,
      run:async () => { called++; return {}; },
      db:async (name,args) => {
        const reply = await localDb(name,args);
        if (name === "start_quick_item") throw new Error("Unknown dispatch");
        return reply;
      }};
    const body = action("חוק לדוגמה; ספר לדוגמה (2010)");
    const result = await handleQuickGroup(body,deps);
    expect(result).toMatchObject({ok:true,charged:0,reserved:0});
    expect((await read()).items.map(i=>i.status)).toEqual(["failed","failed"]);
    expect(await value("(select count(*)::int from public.citation_trial_sources where state='failed')")).toBe(2);
    expect(await handleQuickGroup(body,deps)).toEqual(result);
    expect(called).toBe(0);
  });

  it("coalesces two concurrent handler retries, never re-dispatches a successful sibling, and publishes just once", async () => {
    let providerRuns = 0;
    const deps: QuickServices = {...localServices,run:async () => {
      providerRuns++;
      return providerRuns === 1 ? {} : {approved:"Synthetic sample (2010)."};
    }};
    const body = action("חוק העונשין; ספר לדוגמה (2010)");
    expect(await handleQuickGroup(body,deps)).toMatchObject({ok:true,charged:1,reserved:0});
    const partial = await read();
    expect(partial.items[1].status).toBe("failed");
    const retry = {version:1,action:"retry",groupId:group,projectId:project,retryOf:partial.items[1].requestId};
    await Promise.all([handleQuickGroup(retry,deps),handleQuickGroup(retry,deps)]);
    const done = await handleQuickGroup(retry,deps);
    expect(done).toMatchObject({ok:true,charged:2,reserved:0});
    expect(providerRuns).toBe(2);
    expect(await value("(select count(*)::int from public.citation_history)")).toBe(1);
    expect(await value("(select count(*)::int from public.citation_trial_sources where state='succeeded')")).toBe(2);
  });

  it("reserves by source, publishes in input order, links only a succeeding predecessor and replays once", async () => {
    const r = await begin();
    expect(r).toMatchObject({ok: true, charged: 0, reserved: 2, plan: planFor(parts)});
    expect(r.claims.map(c => c.index)).toEqual([0,1]);
    expect(await begin()).toMatchObject({claims: [], reserved: 2});
    expect(await finish(r.claims[1],"succeeded","שני.")).toMatchObject({charged: 1,reserved: 1});
    const done = await finish(r.claims[0],"succeeded","ראשון.");
    expect(done.output).toBe("ראשון; שני; שם בס' 5 (1).");
    expect(done.items.map(i => i.status)).toEqual(["succeeded","succeeded","linked"]);
    expect(done).toMatchObject({charged: 2, reserved: 0, claims: []});
    expect(await begin()).toEqual(done);
    expect(await finish(r.claims[0],"succeeded","ראשון.")).toEqual(done);
    expect(await finish(r.claims[0],"succeeded","different")).toMatchObject({ok:false,error:"RESULT_CONFLICT"});
    expect(await read()).toEqual(done);
    expect(await value("(select count(*)::int from public.citation_usage_requests where batch_id is null)")).toBe(2);
    expect(await value("(select count(*)::int from public.citation_history)")).toBe(1);
    expect(await value("(select formatted_output from public.citation_history)")).toBe(done.output);
    expect(await value("(select citation_request_id from public.citation_history)")).toBe("quick-group:" + group);
    expect(await value("(select source_type from public.citation_history)")).toBe("אזכור מהיר מרובה");
  });

  it("refunds only the failure, binds its explicit retry to one child and never advances stale retries", async () => {
    const [a,b] = (await begin()).claims;
    await finish(a,"succeeded","first");
    const partial = await finish(b,"failed");
    expect(partial).toMatchObject({charged:1,reserved:0});
    expect(partial.items.map(i => i.status)).toEqual(["succeeded","failed","preserved"]);
    expect(partial.output).toContain("חוק שני [לא הושלם]");
    expect(partial.output).toContain("שם בס' 5 (1). [חסר הקשר להפניה]");
    expect(await begin()).toEqual(partial);
    const retry = await begin([a.requestId,b.requestId]);
    expect(retry.claims.map(c => c.index)).toEqual([1]);
    expect(await begin([b.requestId])).toMatchObject({claims: [], charged: 1, reserved: 1});
    const [child] = retry.claims;
    await finish(child,"failed");
    expect(await begin([b.requestId])).toMatchObject({claims: [], charged: 1, reserved: 0});
    const next = await begin([child.requestId]);
    const done = await finish(next.claims[0],"succeeded","second");
    expect(await begin([child.requestId])).toEqual(done);
    expect(done.items[0].requestId).toEqual(a.requestId);
    expect(done).toMatchObject({charged:2,reserved:0, output:"first; second; שם בס' 5 (1)."});
    expect(await value("(select count(*)::int from public.citation_trial_sources where state <> 'failed')")).toBe(2);
    expect(await value("(select count(*)::int from public.citation_history)")).toBe(1);
  });

  it("rolls back every reservation, payload and history row when just one credit is left", async () => {
    await db.exec("update public.citation_trial_config set enabled=false; update public.profiles set included_credits_remaining=1");
    expect(await begin()).toEqual({ok:false,error:"INSUFFICIENT_CREDITS"});
    for (const table of ["citation_usage_requests","citation_recovery_payloads","quick_citation_groups","credit_ledger","citation_history"]) {
      expect(await value("(select count(*)::int from public." + table + ")")).toBe(0);
    }
    expect(await value("(select included_credits_remaining from public.profiles where id=$1)", [user])).toBe(1);
  });

  it("releases a mixed purchase and trial reservation atomically when the last source cannot be started", async () => {
    await db.query(`insert into public.citation_pass_orders
      (user_id,offer_id,amount_ils,source_count,sources_remaining,status,transaction_id,provider_order_number,activated_at,expires_at)
      values($1,'citation_pro_v1',39,100,1,'settled','301','101',now(),null)`, [user]);
    const rows = Array.from({length: 7}, (_, i) => ({kind: "source", text: "source " + i}));
    expect(await begin([],rows)).toEqual({ok:false,error:"INSUFFICIENT_CREDITS"});
    expect(await value("(select sources_remaining from public.citation_pass_orders)")).toBe(1);
    for (const table of ["citation_pass_usage","citation_trial_sources","citation_recovery_payloads","citation_usage_requests","citation_history"]) {
      expect(await value("(select count(*)::int from public." + table + ")")).toBe(0);
    }
  });

  it("rejects invalid plans, charging references, legacy batch grouping and extra wire fields before commit", async () => {
    const [a,b] = planFor(parts);
    for (const badPlan of [[a,b,{...a,rawInput:parts[2].text}], [a,{...b,batchId:"legacy-batch"},null],
      [a,{...b,rawInput:"different"},null], [a,{...b,unexpected:"opaque metadata"},null]]) {
      expect((await begin([],parts,badPlan)).ok).toBe(false);
      expect(await value("(select count(*)::int from public.citation_usage_requests)")).toBe(0);
      expect(await value("(select count(*)::int from public.quick_citation_groups)")).toBe(0);
    }
  });

  it("keeps published output and group replay after the separate recovery TTL, with no new charge", async () => {
    const [a,b] = (await begin()).claims;
    await finish(a,"succeeded","First 2026.");
    const receipt = await finish(b,"succeeded","Second 2026.");
    await db.exec("delete from public.citation_recovery_payloads");
    expect(await read()).toEqual(receipt);
    expect(await begin()).toEqual(receipt);
    expect(await value("(select count(*)::int from public.citation_recovery_payloads)")).toBe(0);
    expect(await value("(select count(*)::int from public.citation_trial_sources)")).toBe(2);
  });

  it("preserves final punctuation, literal style markers and repeated text at distinct positions", async () => {
    const repeated = [parts[0],parts[0]];
    const receipt = await begin([],repeated);
    expect(receipt.claims[0].requestId).not.toBe(receipt.claims[1].requestId);
    await finish(receipt.claims[1],"succeeded","**law** (2010).");
    const done = await finish(receipt.claims[0],"succeeded","Theory, 42 U.S.");
    expect(done.output).toBe("Theory, 42 U.S.; **law** (2010).");
    expect(done.charged).toBe(2);
    for (const raw of ["abc **x**", "1^2", "a ##title## b", "C###", String.raw`\*###^^`, String.raw`x\\x`, "100 %"]) {
      expect(await value("public._quick_literal($1)",[raw])).toBe(escapeCitationLiteral(raw));
    }
  });

  it("locks owner, project, text, plan, recovery content and attempt identity", async () => {
    expect(await begin([],parts,planFor(parts),other)).toMatchObject({ok:false,error:"PROJECT_NOT_FOUND"});
    const r = await begin([],parts,planFor(parts),project);
    expect(await begin()).toMatchObject({ok:false,error:"GROUP_CONFLICT"});
    expect(await begin([],parts.slice().reverse(),undefined,project)).toMatchObject({ok:false,error:"GROUP_CONFLICT"});
    expect(await begin([],parts,[null,null,null],project)).toMatchObject({ok:false,error:"GROUP_CONFLICT"});
    expect(await read(other)).toEqual({ok:false,error:"GROUP_NOT_FOUND"});
    expect(await finish({...r.claims[0],attemptToken:other},"failed")).toMatchObject({ok:false,error:"ATTEMPT_TOKEN_MISMATCH"});
    expect(await finish(r.claims[0],"succeeded","A","B")).toMatchObject({ok:false,error:"INVALID_OUTCOME"});
    expect(await read()).toMatchObject({reserved:2, charged:0, claims:[]});
  });

  it("grants exactly one dispatch and reclaims only the untouched queue on polling", async () => {
    const [a,b] = (await begin()).claims;
    expect(await start({...a,attemptToken:other})).toEqual({ok:false,error:"INVALID_DISPATCH"});
    expect(await start(a)).toEqual({ok:true,execute:true});
    expect(await start(a)).toEqual({ok:true,execute:false});
    expect(await value("public.finish_quick_item($1,$2,$3,$4,'succeeded','done',$5)",
      [user,group,b.requestId,b.attemptToken,JSON.stringify({content:"done"})])).toEqual({ok:false,error:"DISPATCH_REQUIRED"});
    await db.exec(`update public.quick_citation_groups set items =
      jsonb_set(jsonb_set(items,'{0,startBy}',to_jsonb(now()-interval '1 second')),
        '{1,startBy}',to_jsonb(now()-interval '1 second'))`);
    const receipt = await read();
    expect(receipt.items.map(i => i.status)).toEqual(["pending","failed","preserved"]);
    expect(receipt).toMatchObject({charged:0,reserved:1,claims:[]});
    expect(await read()).toEqual(receipt);
    expect(await begin()).toEqual(receipt);
    expect(await start(b)).toEqual({ok:true,execute:false});
    expect(await value("(select count(*)::int from public.citation_trial_sources where state='failed')")).toBe(1);
    expect(await finish(a,"succeeded","first")).toMatchObject({charged:1,reserved:0});
    expect((await begin([b.requestId])).claims.map(c => c.index)).toEqual([1]);
  });

  it("does not hand an expired slot to a worker even before a poll", async () => {
    const [a] = (await begin()).claims;
    await db.exec("update public.quick_citation_groups set items=jsonb_set(items,'{0,startBy}',to_jsonb(now()-interval '1 second'))");
    expect(await start(a)).toEqual({ok:true,execute:false});
    expect(await read()).toMatchObject({reserved:1,charged:0});
  });

  it("does not retry uncertain, pending or already successful outcomes", async () => {
    const [a,b] = (await begin()).claims;
    await finish(a,"unknown");
    expect(await begin([a.requestId,b.requestId])).toMatchObject({reserved:2, charged:0, claims:[]});
    await finish(b,"succeeded","ready");
    expect(await begin([a.requestId,b.requestId])).toMatchObject({reserved:1, charged:1, claims:[]});
    expect(await finish(a,"failed")).toMatchObject({ok:false,error:"TERMINAL_STATE_CONFLICT"});
  });

  it("preserves short forms and unsupported sources literally at zero cost", async () => {
    const inputs = [{kind:"ibid", text:"שם."}, {kind:"source",text:"Regulation (EU) 2016/679"},
      {kind:"supra",text:'לעיל ה"ש 3'}, {kind:"unknown",text:String.raw`x\\**# ^^##*** y^2`}];
    const r = await begin([],inputs,inputs.map(() => null));
    expect(r).toMatchObject({charged:0,reserved:0,claims:[]});
    expect(r.items.map(i => i.status)).toEqual(inputs.map(() => "preserved"));
    for (const p of inputs) expect(r.output).toContain(escapeCitationLiteral(p.text));
    expect(await value("(select count(*)::int from public.citation_usage_requests)")).toBe(0);
  });

  it("persists no billing tokens, scrubs history on project removal, settles in-flight failures and refuses resurrection", async () => {
    const r = await begin([],parts,planFor(parts),project);
    expect(JSON.stringify(await read())).not.toContain(r.claims[0].attemptToken);
    await finish(r.claims[0],"succeeded","first");
    await db.query("delete from public.projects where id=$1",[project]);
    expect(await read()).toEqual({ok:false,error:"GROUP_NOT_FOUND"});
    expect(await finish(r.claims[1],"failed")).toEqual({ok:false,error:"GROUP_NOT_FOUND"});
    expect(await value("(select count(*)::int from public.citation_trial_sources where state='failed')")).toBe(1);
    expect(await value("(select plan is null and not (items->0 ? 'text') and not (items->0 ? 'result') from public.quick_citation_groups)")).toBe(true);
    expect(await begin()).toEqual({ok:false,error:"GROUP_NOT_FOUND"});
  });

  it("refunds to the original purchase even when the next item uses the free trial", async () => {
    await db.query(`insert into public.citation_pass_orders
      (user_id,offer_id,amount_ils,source_count,sources_remaining,status,transaction_id,provider_order_number,activated_at,expires_at)
      values($1,'citation_pro_v1',39,100,1,'settled','301','101',now(),null)`,[user]);
    const [a,b] = (await begin()).claims;
    expect(await value("(select sources_remaining from public.citation_pass_orders)")).toBe(0);
    await finish(b,"succeeded","done");
    expect(await finish(a,"failed")).toMatchObject({charged:1,reserved:0});
    expect(await value("(select sources_remaining from public.citation_pass_orders)")).toBe(1);
    expect(await value("(select state from public.citation_trial_sources)")).toBe("succeeded");
  });

  it("does not use legacy batch discounts, and restores a failed included unit", async () => {
    await db.exec("update public.citation_trial_config set enabled=false");
    const [a,b] = (await begin()).claims;
    expect(await value("(select included_credits_remaining from public.profiles where id=$1)",[user])).toBe(3);
    await finish(a,"succeeded","first");
    expect(await finish(b,"failed")).toMatchObject({charged:1,reserved:0});
    expect(await value("(select included_credits_remaining from public.profiles where id=$1)",[user])).toBe(4);
    expect(await value("(select window_units_used from public.profiles where id=$1)",[user])).toBe(1);
  });

  it("holds ambiguous legacy refunds for review instead of allowing a second charge", async () => {
    await db.exec("update public.citation_trial_config set enabled=false");
    const [a] = (await begin()).claims;
    await db.exec("update public.profiles set billing_period_started_at=now()");
    await finish(a,"failed");
    expect(await begin([a.requestId])).toMatchObject({charged:0,reserved:2,claims:[]});
  });

  it("admins pay zero and receive all usable results", async () => {
    await db.exec("select set_config('test.admin','true',true)");
    const {claims,reserved} = await begin();
    expect(reserved).toBe(0);
    await finish(claims[0],"succeeded","first");
    expect(await finish(claims[1],"succeeded","second")).toMatchObject({charged:0,reserved:0});
    expect(await value("(select sum(amount)::int from public.credit_ledger)")).toBe(0);
  });

  it("charges no top-up if a prior unit is available and restores a failed top-up to its original bucket", async () => {
    await db.exec("update public.profiles set plan='week',included_credits_remaining=1,topup_credits_remaining=1");
    const [a,b] = (await begin()).claims;
    expect(await value("(select topup_credits_remaining from public.profiles where id=$1)",[user])).toBe(0);
    await finish(b,"failed");
    await finish(a,"succeeded","First");
    expect(await value("(select topup_credits_remaining from public.profiles where id=$1)",[user])).toBe(1);
    expect(await value("(select included_credits_remaining from public.profiles where id=$1)",[user])).toBe(0);
  });

  it("denies direct ledger access and RPC calls from normal roles", async () => {
    for (const role of ["authenticated","anon"]) {
      expect(await value("has_table_privilege($1,'public.quick_citation_groups','SELECT')",[role])).toBe(false);
      for (const name of ["begin_quick_group","finish_quick_item","get_quick_group","start_quick_item","allow_quick_suggestion"]) {
        expect(await value("has_function_privilege($1,(select oid from pg_proc where proname=$2),'EXECUTE')",[role,name])).toBe(false);
      }
    }
  });
});
