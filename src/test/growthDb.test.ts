// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchGrowthReport, type GrowthReport } from "@/lib/growthReport";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));

let db: PGlite;
const admin = randomUUID(), user = randomUUID(), other = randomUUID(), tab = randomUUID();
const migration = (name: string) => readFileSync(`drizzle/migrations/${name}.sql`, "utf8");
const owner = () => db.exec("RESET ROLE");
async function value<T = unknown>(expression: string, args: unknown[] = []) {
  return (await db.query<{ v: T }>(`SELECT ${expression} AS v`, args)).rows[0].v;
}
async function login(id?: string) {
  await owner();
  await value("set_config('test.uid',$1,true)", [id ?? ""]);
  await db.exec(id ? "SET LOCAL ROLE authenticated" : "SET LOCAL ROLE anon");
}
async function account(id: string, days = 3, email = "account@fixture.test", name = "Member") {
  await owner();
  await db.query(`INSERT INTO auth.users(id,created_at,email_confirmed_at,email)
    VALUES ($1,now()-$2::float*interval '24 hours',now(),$3)`, [id, days, email]);
  await db.query("INSERT INTO public.profiles(id,full_name) VALUES ($1,$2)", [id, name]);
}
async function denied(sql: string, code = "42501") {
  await db.exec("SAVEPOINT denied");
  await expect(db.exec(sql)).rejects.toMatchObject({ code });
  await db.exec("ROLLBACK TO denied");
}
function log(event: string, { session = tab as string, device = "mobile", channel = "whatsapp_faculty",
  method = "email", origin = "unknown", action = null as string | null } = {}) {
  return value("public.record_growth_event($1,$2,$3,$4,$5,$6,$7)",
    [event,session,device,channel,method,origin,action]);
}
async function copy(session: string, origin = "own", action: string = randomUUID()) {
  for (const event of ["submit", "result_ready", "copy_ok"]) await log(event, { session, action, origin });
  return action;
}
async function report(days = 60, device = "all", channel = "all") {
  await login(admin);
  return value<GrowthReport>("public.admin_growth_report($1,$2,$3)", [days,device,channel]);
}
async function eventCount() {
  await owner();
  return value("(SELECT count(*)::int FROM private.growth_events)");
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(readFileSync("src/test/fixtures/citationPassBaseline.sql", "utf8"));
  // Use the real order schema and constraints. Only Supabase auth/roles and
  // the pg_cron scheduler boundary are local fixtures. Run the actual job below.
  await db.exec(migration("0012_citation_pass_checkout").split("CREATE TABLE public.citation_pass_usage")[0]);
  await db.exec(`
    CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, created_at timestamptz,
      email_confirmed_at timestamptz, deleted_at timestamptz, is_anonymous boolean DEFAULT false,
      raw_user_meta_data jsonb);
    ALTER TABLE public.profiles ADD COLUMN full_name text;
    CREATE TABLE public.user_roles(user_id uuid, role public.app_role);
    CREATE SCHEMA cron;
    CREATE TABLE cron.job(jobname text, schedule text, command text);
    CREATE FUNCTION cron.schedule(text,text,text) RETURNS void LANGUAGE sql AS
      $$ INSERT INTO cron.job VALUES ($1,$2,$3) $$;
  `);
  await db.exec(migration("0019_growth_events"));
}, 45000);
beforeEach(async () => {
  await db.exec("BEGIN; UPDATE private.growth_config SET started_at = now() - interval '70 days'");
  await account(admin);
  await db.query("INSERT INTO public.user_roles VALUES ($1,'admin')", [admin]);
});
afterEach(async () => { await db.exec("ROLLBACK"); });
afterAll(async () => { await db?.close(); });

describe("growth SQL under actual PostgreSQL roles", () => {
  it("returns real database JSON accepted by the production dashboard parser", async () => {
    await account(user);
    await login(user);
    await log("app_ready");
    await copy(tab);
    await login(admin);
    rpc.mockImplementationOnce((name, params) => ({
      async abortSignal() {
        expect(name).toBe("admin_growth_report");
        return { data: await value("public.admin_growth_report(_days=>$1,_device=>$2,_channel=>$3)",
          [params._days,params._device,params._channel]), error: null };
      },
    }));
    const r = await fetchGrowthReport({ days: 7, device: "mobile", channel: "whatsapp_faculty" });
    expect(r.funnel.copied).toBe(1);
    expect(r.channels[0].copied).toBe(1);
  });
  it("returns an empty, complete report without implying zero time to value", async () => {
    const r = await report();
    expect(r.funnel).toEqual({ accounts: 0, verified: 0, ready: 0, submitted: 0, result: 0, copied: 0 });
    expect(r.activation).toEqual({ eligible: 0, copied24h: 0, medianSeconds: null });
    expect(r.retention).toEqual([7,14,30].map(days => ({ days, eligible: 0, returned: 0 })));
    expect(r.channels).toEqual([]);
    expect(r.methods).toEqual([]);
    expect(r.commerce.revenue).toBe(0);
  });
  it("guards all private reads and writes, admin RPCs and filter bounds", async () => {
    await account(user);
    for (const id of [undefined, user, admin]) {
      await login(id);
      await denied("SELECT * FROM private.growth_events");
      await denied("DELETE FROM private.growth_sessions");
      await denied("INSERT INTO private.growth_exclusions VALUES (gen_random_uuid())");
      await denied("SELECT * FROM private.growth_accounts");
      if (id !== admin) await denied("SELECT public.admin_growth_report(30,'all','all')");
    }
    for (const args of ["2,'all','all'", "30,'all','name@host'", "30,NULL,'all'", "30,'phone','all'"]) {
      await denied(`SELECT public.admin_growth_report(${args})`, "22023");
    }
    await owner();
    expect(await value(`(SELECT count(*)::int FROM pg_class
      WHERE relnamespace='private'::regnamespace AND relname LIKE 'growth_%' AND relrowsecurity)`)).toBe(4);
  });
  it("accepts only the public UI vocabulary, no spoofed identities, timestamps, URLs or revenue", async () => {
    await login();
    for (const event of ["app_ready", "submit", "checkout_start", "copy_ok", "paid", "some source text"]) await log(event);
    for (const params of [{ channel: "https://host/secret" }, { method: "personal@site" }, { device: "browser/123" },
      { origin: "source text" }, { session: "00000000-0000-0000-0000-000000000000" }, { action: randomUUID() }]) {
      await log("landing_view", params);
    }
    await denied("SELECT public.record_growth_event(_user_id=>gen_random_uuid(),_at=>now())", "42883");
    expect(await eventCount()).toBe(0);
    await login();
    for (const event of ["landing_view","landing_view","demo_view","signup_view","signup_start",
      "signup_error","signup_sent","pack_view"]) await log(event);
    expect(await eventCount()).toBe(7);
    const r = await report();
    expect(r.reach).toEqual({ landing: 1, demo: 1, signupView: 1, signupStart: 1, signupSent: 1, signupError: 1 });
    expect(r.commerce.packView).toBe(0);
    expect(r.funnel.accounts).toBe(0);
  });
});

describe("growth populations, history and boundaries", () => {
  it("defaults to off, rejects a future start and never backfills older accounts", async () => {
    await account(user, 8);
    await db.exec("UPDATE private.growth_config SET started_at = DEFAULT");
    expect(await value("(SELECT started_at FROM private.growth_config)")).toBeNull();
    await login(user);
    await log("app_ready");
    await login();
    await log("landing_view");
    expect(await eventCount()).toBe(0);
    await login(admin);
    await db.exec("SAVEPOINT disabled");
    await expect(db.exec("SELECT public.admin_growth_report(7,'all','all')")).rejects.toThrow("growth_disabled");
    await db.exec("ROLLBACK TO disabled");
    await owner();
    await db.exec("UPDATE private.growth_config SET started_at = now() + interval '1 hour'");
    await login();
    await log("landing_view");
    expect(await eventCount()).toBe(0);
    await db.exec("UPDATE private.growth_config SET started_at = now() - interval '4 days'");
    await account(other, 1);
    const r = await report();
    expect(r.funnel.accounts).toBe(1);
    await owner();
    expect(Date.parse(r.since)).toBe(await value("(SELECT floor(extract(epoch FROM started_at)*1000) FROM private.growth_config)").then(Number));
  });
  it("removes linked admin and QA traffic and rechecks exclusions at read time", async () => {
    await account(user, 1, "tester+Relex-Test@fixture.test");
    await account(other, 1, "alias@fixture.test", "ReLex Test");
    const manual = randomUUID(), promoted = randomUUID(), metadata = randomUUID();
    await account(metadata);
    await db.query(`UPDATE auth.users SET raw_user_meta_data='{"full_name":"ReLex Test"}' WHERE id=$1`, [metadata]);
    await account(manual);
    await account(promoted);
    for (const id of [user, other, admin, manual, promoted, metadata]) {
      const session = randomUUID();
      await login();
      await log("landing_view", { session });
      await login(id);
      await log("session_ready", { session });
    }
    expect((await report()).reach.landing).toBe(2);
    await owner();
    await db.query("INSERT INTO private.growth_exclusions VALUES ($1)", [manual]);
    await db.query("INSERT INTO public.user_roles VALUES ($1,'admin')", [promoted]);
    const r = await report();
    expect(r.reach.landing).toBe(0);
    expect(r.funnel.accounts).toBe(0);
    expect(r.channels).toEqual([]);
  });
  it("attributes first-touch visits only within the same tab, retaining unobserved and unverified accounts", async () => {
    await account(user);
    await account(other);
    await db.query("UPDATE auth.users SET email_confirmed_at=NULL WHERE id=$1", [other]);
    await login();
    await log("landing_view");
    await log("signup_start");
    await login(user);
    await log("session_ready", { channel: "direct", method: "google" });
    await log("app_ready", { session: randomUUID(), device: "desktop", channel: "linkedin" });
    await login(other);
    await log("app_ready"); // Cannot claim the other account's tab.
    const r = await report();
    expect(r.funnel).toMatchObject({ accounts: 2, verified: 1, ready: 1 });
    expect(r.channels).toContainEqual({ channel: "unknown", accounts: 1, copied: 0, paid: 0 });
    expect(r.methods).toContainEqual({ method: "google", accounts: 1, copied: 0 });
    for (const text of [user,other,tab,"fixture.test","Member"]) expect(JSON.stringify(r)).not.toContain(text);
    expect((await report(7, "mobile", "whatsapp_faculty")).funnel.ready).toBe(1);
    expect((await report(7, "desktop")).funnel.accounts).toBe(0);
    expect((await report(7, "unknown")).funnel.accounts).toBe(1);
    expect((await report(7, "all", "direct")).reach.landing).toBe(0);
  });
  it("bounds writes across rotating UUIDs and rejects stale sessions and replayed actions", async () => {
    await account(user);
    await login();
    await db.exec(`SELECT public.record_growth_event('signup_view',gen_random_uuid(),'mobile','direct',
      'unknown','unknown',NULL) FROM generate_series(1,245)`);
    expect(await eventCount()).toBe(240);
    await login(user);
    const action = randomUUID();
    await log("submit", { action, origin: "own" });
    await log("submit", { action, origin: "own", session: randomUUID() });
    await owner();
    expect(await value("(SELECT count(*)::int FROM private.growth_sessions WHERE user_id IS NOT NULL)")).toBe(1);
    await db.query("UPDATE private.growth_sessions SET started_at=now()-interval '25 hours' WHERE session_id=$1", [tab]);
    await login(user);
    await log("app_ready");
    expect(await eventCount()).toBe(241);
    await login(user);
    await db.exec(`SELECT public.record_growth_event('submit',gen_random_uuid(),'mobile','direct',
      'unknown','own',gen_random_uuid()) FROM generate_series(1,124)`);
    expect(await eventCount()).toBe(360);
  });
  it("deletes raw events on account deletion and the scheduled 64-day sweep", async () => {
    await account(user);
    await login();
    await log("landing_view");
    await login(user);
    await log("session_ready");
    await login();
    await log("demo_view", { session: randomUUID() });
    expect(await eventCount()).toBe(3);
    const purge = await value<string>("(SELECT command FROM cron.job WHERE jobname='relex-growth-expiry')");
    await db.exec(purge);
    expect(await eventCount()).toBe(3);
    await db.query("DELETE FROM auth.users WHERE id=$1", [user]);
    expect(await eventCount()).toBe(1);
    await db.exec("UPDATE private.growth_sessions SET started_at=now()-interval '65 days'");
    await db.exec(purge);
    expect(await eventCount()).toBe(0);
  });
});

describe("account-based outcomes", () => {
  it("separates examples, partial responses and failed copies; matches action IDs even out of order", async () => {
    await account(user);
    await account(other);
    await login(user);
    for (const event of ["app_ready", "quota_ready", "input_started", "example_selected"]) await log(event);
    await log("input_started", { session: randomUUID(), origin: "example" });
    await copy(tab, "example");
    const own = randomUUID();
    for (const event of ["submit", "result_partial", "citation_error", "copy_failed", "copy_ok"]) {
      await log(event, { origin: "own", action: own });
    }
    await log("result_ready", { origin: "own", action: randomUUID() });
    await login(other);
    const second = randomUUID();
    await log("app_ready", { session: second });
    await log("result_ready", { session: second, action: own, origin: "own" });
    const r = await report();
    expect(r.signals).toEqual({ examples: 1, inputStarted: 1, quotaReady: 1, errors: 1, copyFailed: 1, partial: 1 });
    expect(r.funnel).toEqual({ accounts: 2, verified: 2, ready: 2, submitted: 1, result: 0, copied: 0 });
    await login(other);
    await log("copy_ok", { session: second, action: own, origin: "own" });
    await log("submit", { session: second, action: own, origin: "own" });
    expect((await report()).funnel).toEqual({ accounts: 2, verified: 2, ready: 2, submitted: 2, result: 1, copied: 1 });
  });
  it("requires a full 24h and full return windows, counting only later local dates and distinct actions", async () => {
    const late = randomUUID(), recent = randomUUID();
    // Dates at local noon avoid clock-boundary flakiness. The second account
    // returned after 8 days, the third has not yet completed 7 days.
    for (const [id, days, delay, returns] of [
      [user, 42, 1, ["1 minute", "5 days"]],
      [other, 21, 36, ["1 minute", "8 days"]],
      [late, 8, 72, ["1 day"]],
      [recent, 0, 0, []],
    ] as const) {
      await account(id, days);
      if (days) await db.query(`UPDATE auth.users SET created_at =
        ((now() AT TIME ZONE 'Asia/Jerusalem')::date - $2::int + time '12:00') AT TIME ZONE 'Asia/Jerusalem'
        WHERE id=$1`, [id, days]);
      await login(id);
      const session = randomUUID();
      await log("app_ready", { session });
      for (const elapsed of ["0 days", ...returns]) {
        const action = await copy(session);
        await owner();
        await db.query(`UPDATE private.growth_events e SET occurred_at =
          a.created_at + $2::int * interval '1 hour' + $3::interval FROM auth.users a
          WHERE e.user_id=a.id AND e.action_id=$1`, [action, delay, elapsed]);
        await login(id);
      }
    }
    const r = await report();
    expect(r.funnel.copied).toBe(4);
    expect(r.activation).toEqual({ eligible: 3, copied24h: 1, medianSeconds: (3600 + 36 * 3600) / 2 });
    expect(r.retention).toEqual([
      { days: 7, eligible: 2, returned: 1 },
      { days: 14, eligible: 2, returned: 2 },
      { days: 30, eligible: 1, returned: 1 },
    ]);
    expect((await report(7)).funnel.accounts).toBe(1);
    expect((await report(14)).funnel.accounts).toBe(2);
    expect((await report(30)).funnel.accounts).toBe(3);
  });
  it("counts only settled, activated real orders and never writes to credit or checkout data", async () => {
    await account(user);
    await account(other);
    await login(user);
    for (const event of ["pack_view","checkout_start","redirect_sent","checkout_error","paid","order_created"]) await log(event);
    expect((await report()).commerce).toEqual({
      packView: 1, checkout: 1, redirected: 1, errors: 1, orders: 0, paid: 0, revenue: 0,
    });
    await owner();
    await db.query(`INSERT INTO public.citation_pass_orders
      (user_id,offer_id,amount_ils,source_count,sources_remaining,status,transaction_id,provider_order_number,activated_at,expires_at)
      VALUES ($1,'citation_week_pass_v1',39,100,91,'settled','1','10',now(),now()+interval '7 days'),
             ($1,'citation_month_pass_v1',65,250,250,'settled','2','20',now(),now()+interval '30 days'),
             ($2,'citation_week_pass_v1',39,100,0,'pending',NULL,NULL,NULL,NULL),
             ($3,'citation_week_pass_v1',39,100,100,'settled','3','30',now(),now()+interval '7 days')`, [user,other,admin]);
    const r = await report();
    expect(r.commerce).toMatchObject({ orders: 2, paid: 1, revenue: 104 });
    expect(r.channels).toContainEqual({ channel: "whatsapp_faculty", accounts: 1, copied: 0, paid: 1 });
    expect((await report(7, "unknown")).commerce).toMatchObject({ orders: 1, paid: 0, revenue: 0 });
    await owner();
    expect(await value("(SELECT sum(sources_remaining)::int FROM public.citation_pass_orders)")).toBe(441);
    expect(await value("(SELECT count(*)::int FROM public.credit_ledger)")).toBe(0);
  });
});
