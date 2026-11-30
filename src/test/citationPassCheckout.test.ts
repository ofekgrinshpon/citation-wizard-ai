import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { ALLOWED_ORIGINS, handleCitationPassCheckout } from "../../supabase/functions/citation-pass-checkout/handler";
import { handleTakbullHostedWebhook } from "../../supabase/functions/takbull-hosted-webhook/handler";

const URL_ = "https://example.functions/citation-pass-checkout";
const ORIGIN = "https://relexlm.com";
const okUser = () => vi.fn(async () => ({ id: "00000000-0000-4000-8000-000000000001" }));

function req(init: { method?: string; headers?: Record<string, string>; body?: BodyInit | null } = {}) {
  const { method = "POST", headers = {}, body = JSON.stringify({ offerId: "citation_week_pass_v1" }) } = init;
  return new Request(URL_, {
    method,
    headers: { Origin: ORIGIN, Authorization: "Bearer good-token", "Content-Type": "application/json", ...headers },
    body: method === "GET" || method === "OPTIONS" ? undefined : body,
  });
}
async function call(r: Request, getUser = okUser()) {
  const res = await handleCitationPassCheckout(r, { getUser, timeCapMs: 50 });
  const text = await res.text();
  return { res, getUser, body: text ? JSON.parse(text) : null };
}

describe("citation-pass-checkout (not ready)", () => {
  it("a verified user with the week pass gets 503 NOT_READY with server-side ILS 39 / 100 sources / 7 days", async () => {
    const { res, body, getUser } = await call(req());
    expect(getUser).toHaveBeenCalledWith("Bearer good-token");
    expect(res.status).toBe(503);
    expect(body).toEqual({
      error: "CITATION_PASS_CHECKOUT_NOT_READY", activated: false,
      offer: { id: "citation_week_pass_v1", priceIls: 39, currency: "ILS", sourceCount: 100, term: { unit: "day", count: 7 }, billing: "one_time", autoRenew: false },
    });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
  });

  it("the month pass is ILS 65 / 250 sources / one calendar month, and is also not ready", async () => {
    const { res, body } = await call(req({ body: JSON.stringify({ offerId: "citation_month_pass_v1" }) }));
    expect(res.status).toBe(503);
    expect(body.offer).toMatchObject({ priceIls: 65, currency: "ILS", sourceCount: 250, term: { unit: "calendar_month", count: 1 } });
    expect(body.activated).toBe(false);
  });

  it("never returns a payment URL or order reference", async () => {
    const { body } = await call(req());
    expect(JSON.stringify(body)).not.toMatch(/https?:|url|order|takbull/i);
  });

  it("missing or malformed Authorization is 401 without calling the auth server", async () => {
    for (const h of [{ Authorization: "" }, { Authorization: "Basic abc" }, { Authorization: "Bearer " }]) {
      const { res, body, getUser } = await call(req({ headers: h }));
      expect(res.status).toBe(401);
      expect(body).toEqual({ error: "UNAUTHENTICATED", activated: false });
      expect(getUser).not.toHaveBeenCalled();
    }
  });

  it("a token the auth server rejects (or an auth error) is 401", async () => {
    expect((await call(req(), vi.fn(async () => null))).res.status).toBe(401);
    expect((await call(req(), vi.fn(async () => { throw new Error("down"); }))).body).toEqual({ error: "UNAUTHENTICATED", activated: false });
  });

  it("unknown, legacy or differently-cased offer ids are rejected", async () => {
    for (const offerId of ["week", "month", "trial", "citation_weekly_v1", "citation_monthly_v1", "CITATION_WEEK_PASS_V1", "", 39, null, ["citation_week_pass_v1"]]) {
      const { res, body } = await call(req({ body: JSON.stringify({ offerId }) }));
      expect(res.status).toBe(400);
      expect(body).toEqual({ error: "UNKNOWN_OFFER", activated: false });
    }
  });

  it("client-supplied price, currency, sources or extra fields are rejected, not trusted", async () => {
    for (const extra of [{ priceIls: 1 }, { currency: "USD" }, { sourceCount: 99999 }, { returnUrl: "https://evil.example" }]) {
      const { res, body } = await call(req({ body: JSON.stringify({ offerId: "citation_week_pass_v1", ...extra }) }));
      expect(res.status).toBe(400);
      expect(body).toEqual({ error: "INVALID_REQUEST", activated: false });
    }
  });

  it("bad JSON, non-object bodies, wrong content type and oversized bodies fail", async () => {
    expect((await call(req({ body: "{nope" }))).body.error).toBe("INVALID_JSON");
    for (const b of ["[]", "null", '"citation_week_pass_v1"', "{}"]) expect((await call(req({ body: b }))).res.status).toBe(400);
    expect((await call(req({ headers: { "Content-Type": "text/plain" } }))).res.status).toBe(415);
    const big = await call(req({ body: JSON.stringify({ offerId: "citation_week_pass_v1", pad: "x".repeat(2000) }) }));
    expect([big.res.status, big.body]).toEqual([413, { error: "BODY_TOO_LARGE", activated: false }]);
  });

  it("a stalled body times out", async () => {
    const stalled = new ReadableStream<Uint8Array>({ start() { /* never enqueues */ } });
    const r = new Request(URL_, { method: "POST", headers: { Origin: ORIGIN, Authorization: "Bearer t", "Content-Type": "application/json" }, body: stalled, duplex: "half" } as RequestInit);
    expect((await call(r)).res.status).toBe(408);
  });

  it("wrong methods are 405 and unknown origins are refused without CORS grant", async () => {
    expect((await call(req({ method: "GET" }))).res.status).toBe(405);
    const evil = await call(req({ headers: { Origin: "https://evil.example" } }));
    expect(evil.res.status).toBe(403);
    expect(evil.res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(evil.getUser).not.toHaveBeenCalled();
  });

  it("preflight is allowed only for production origins", async () => {
    for (const o of ALLOWED_ORIGINS) {
      const { res } = await call(req({ method: "OPTIONS", headers: { Origin: o } }));
      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(o);
      expect(res.headers.get("Access-Control-Allow-Methods")).toBe("POST, OPTIONS");
    }
    expect((await call(req({ method: "OPTIONS", headers: { Origin: "https://evil.example" } }))).res.status).toBe(403);
    expect(ALLOWED_ORIGINS).toEqual(expect.arrayContaining(["https://relexlm.com", "https://www.relexlm.com", "https://citation-wizard-ai.lovable.app"]));
  });

  it("creates a pending per-checkout order only when authenticated and the server contract is enabled", async () => {
    const createOrder = vi.fn(async () => ({ reference: `rlx_${"a".repeat(32)}`, orderId: "test-order", pageUrl: "https://paypage.takbull.co.il/3CxDl" }));
    const res = await handleCitationPassCheckout(req(), { getUser: okUser(), getConfig: async () => ({ enabled: true, pageUrl: "https://paypage.takbull.co.il/3CxDl" }), createOrder });
    expect(createOrder).toHaveBeenCalledWith("00000000-0000-4000-8000-000000000001", "citation_week_pass_v1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ activated: false, orderId: "test-order", offerId: "citation_week_pass_v1", checkoutUrl: `https://paypage.takbull.co.il/3CxDl?c_id=rlx_${"a".repeat(32)}` });
  });
  it("does not create an order for a rejected login, disabled contract or invalid configured URL", async () => {
    const createOrder = vi.fn(async () => null);
    const enabled = { getConfig: async () => ({ enabled: true, pageUrl: "https://paypage.takbull.co.il/3CxDl" }), createOrder };
    await handleCitationPassCheckout(req(), { ...enabled, getUser: async () => null });
    await handleCitationPassCheckout(req(), { ...enabled, getUser: okUser(), getConfig: async () => ({ enabled: false, pageUrl: "https://paypage.takbull.co.il/3CxDl" }) });
    await handleCitationPassCheckout(req(), { ...enabled, getUser: okUser(), getConfig: async () => ({ enabled: true, pageUrl: "https://evil.test/3CxDl" }) });
    expect(createOrder).not.toHaveBeenCalled();
  });
  it("a lost order-creation response never produces an unbound payment URL or auto-retry", async () => {
    const createOrder = vi.fn(async () => { throw new Error("unknown commit"); });
    const res = await handleCitationPassCheckout(req(), { getUser: okUser(), getConfig: async () => ({ enabled: true, pageUrl: "https://paypage.takbull.co.il/3CxDl" }), createOrder });
    expect(res.status).toBe(503);
    expect((await res.json()).activated).toBe(false);
    expect(createOrder).toHaveBeenCalledTimes(1);
  });
});

describe("takbull-hosted-webhook (closed)", () => {
  it("any request, including an unsigned success-looking event 20, gets 503 and grants nothing", async () => {
    const bodies = [
      JSON.stringify({ event: 20, status: "success", c_id: "123", order_reference: "x", amount: 39 }),
      "event=20&status=1&c_id=123", "",
    ];
    for (const body of bodies) for (const method of ["POST", "GET", "PUT"]) {
      const r = new Request("https://example.functions/takbull-hosted-webhook?event=20&status=success", { method, body: method === "GET" ? undefined : body });
      const res = await handleTakbullHostedWebhook(r);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "TAKBULL_WEBHOOK_NOT_READY", activated: false, grantedSources: 0 });
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      if (r.body) expect(r.bodyUsed).toBe(false);
    }
  });

  it("the webhook source stores nothing, calls nothing and only reads the one observation setting", () => {
    const dir = "supabase/functions/takbull-hosted-webhook/";
    for (const file of ["handler.ts", "observe.ts", "index.ts"]) {
      const src = readFileSync(dir + file, "utf8");
      for (const banned of [".json()", ".text()", ".formData()", "createClient", ".from(", ".rpc(", "fetch(", "SERVICE_ROLE", "Authorization", "req.url", "headers.entries", "headers.forEach"]) expect(src).not.toContain(banned);
    }
    for (const file of ["handler.ts", "observe.ts"]) {
      const src = readFileSync(dir + file, "utf8");
      expect(src).not.toContain("console.");
      expect(src).not.toContain("Deno.env");
    }
    const index = readFileSync(dir + "index.ts", "utf8");
    expect(index.match(/Deno\.env\.get\(/g)).toHaveLength(1);
    expect(index).toContain('Deno.env.get("TAKBULL_OBSERVE_CONFIG")');
  });

  it("existing function auth settings are not loosened for the new functions", () => {
    const toml = readFileSync("supabase/config.toml", "utf8");
    expect(toml).toContain("[functions.citation-pass-checkout]\nverify_jwt = false");
    expect(toml).not.toContain("takbull-hosted-webhook");
  });
});

describe("no-expiry checkout stays isolated from the legacy payment page", () => {
  const getUser = okUser();
  const reference = `rlx_${"a".repeat(32)}`;
  const newPage = "https://paypage.takbull.co.il/NewPage1";
  const oldPage = "https://paypage.takbull.co.il/3CxDl";
  const request = (id = "citation_pro_v1") => req({ body: JSON.stringify({ offerId: id }) });
  const newConfig = { enabled: true, pageUrl: oldPage, openEndedPageId: "NewPage1", openEndedPageUrl: newPage };
  it("cannot use an enabled legacy page for a new package or grant before payment", async () => {
    const createOrder = vi.fn();
    const res = await handleCitationPassCheckout(request(), { getUser, getConfig: async () => ({ enabled: true, pageUrl: oldPage }), createOrder });
    expect(res.status).toBe(503);
    expect(createOrder).not.toHaveBeenCalled();
    expect(await res.json()).toMatchObject({ activated: false });
  });
  it.each(["citation_pro_v1", "citation_master_v1"])("opens the pinned new page for %s", async offerId => {
    const createOrder = vi.fn(async () => ({ reference, orderId: "local", pageUrl: newPage }));
    const res = await handleCitationPassCheckout(request(offerId), { getUser, getConfig: async () => newConfig, createOrder });
    expect(await res.json()).toMatchObject({ checkoutUrl: `${newPage}?c_id=${reference}`, offerId, activated: false });
    expect(createOrder.mock.calls).toHaveLength(1);
  });
  it("fails closed on a stale or wrong order page", async () => {
    const res = await handleCitationPassCheckout(request(), { getUser, getConfig: async () => newConfig,
      createOrder: async () => ({ reference, orderId: "local", pageUrl: oldPage }) });
    expect(res.status).toBe(503);
  });
});
