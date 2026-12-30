// @vitest-environment node
import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import { buildSync } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { splitQuickInput } from "../../supabase/functions/_shared/quickSplit";

// Bundle even the dynamic imports. Only Deno, auth, transport and the SQL
// boundary are fixtures. The router, group workers and inner engine are real.
const edge = buildSync({
  entryPoints: [resolve(__dirname, "../../supabase/functions/citation-chat/index.ts")],
  bundle: true, write: false, platform: "node", format: "cjs", external: ["npm:*", "https:*"],
}).outputFiles[0].text;

const user = "00000000-0000-4000-a000-000000000001";
const groupId = "00000000-0000-4000-a000-000000000002";
const law = "חוק החוזים האחידים";
const raw = law + "; GDPR";
const parts = splitQuickInput(raw);
const quickGroup = { version: 1, action: "create", groupId, projectId: null, raw, parts, hints: parts.map(() => null) };
const single = { citationRequestVersion: 3, requestId: "ordinary-request-123", rawInput: law,
  messages: [{ role: "user", content: law }] };
const itemId = (index: number) => "quick-item:00000000-0000-4000-a000-00000000001" + index;
type Handler = (request: Request) => Promise<Response>;

function fixture(enabled = true) {
  let handler: Handler;
  const env: Record<string, string> = {
    SUPABASE_URL: "https://fixture.invalid", SUPABASE_ANON_KEY: "anon",
    SUPABASE_SERVICE_ROLE_KEY: "service", LOVABLE_API_KEY: "dummy",
    QUICK_CITATION_GROUPS: enabled ? "1" : "0",
  };
  const items = parts.map((part, index) => ({
    ...part, index, requestId: itemId(index), charged: 0, output: part.text, status: "reserved",
  }));
  let plan: unknown;
  function snapshot() {
    const charged = items.reduce((sum, item) => sum + item.charged, 0);
    return structuredClone({ ok: true, groupId, projectId: null, raw, items, charged, plan,
      reserved: items.filter(item => item.status === "reserved").length,
      output: items.map(item => item.output).join("; ") });
  }
  const rpc = vi.fn((name: string, args: Record<string, unknown>) => {
    const reply = (data: unknown) => ({ data, error: null });
    switch (name) {
      case "begin_quick_group": {
        if (plan) return reply(snapshot());
        plan = args._plan;
        return reply({ ...snapshot(), claims: items.map(({ index, requestId }) =>
          ({ index, requestId, attemptToken: "private-token-" + index })) });
      }
      case "get_quick_group": return reply(snapshot());
      case "start_quick_item": {
        const slot = items.find(item => item.requestId === args._request_id);
        const execute = slot?.status === "reserved" && args._attempt_token === "private-token-" + slot.index;
        if (execute) slot.status = "running";
        return reply({ ok: true, execute });
      }
      case "finish_quick_item": {
        const slot = items.find(item => item.requestId === args._request_id);
        if (!slot || slot.status !== "running" || args._attempt_token !== "private-token-" + slot.index)
          throw new Error("Invalid settlement");
        slot.status = String(args._status);
        slot.charged = Number(slot.status === "succeeded");
        const citation = String(args._output ?? slot.text);
        slot.output = slot.index < items.length - 1 ? citation.replace(/\.$/, "") : citation;
        return reply(snapshot());
      }
      case "begin_citation_request":
        return reply({ ok: true, execute: true, status: "in_progress", request_id: args._request_id,
          retry_of_request_id: null, attempt_token: "ordinary-token" });
      case "finish_citation_request":
        return reply({ ok: true, status: args._outcome, result_stored: true, refunded: false });
      case "confirm_citation_referral_success": return { abortSignal: async () => reply({ granted: false }) };
      default: throw new Error("Unexpected RPC " + name);
    }
  });
  const getClaims = vi.fn(async (token: string) => token === "valid"
    ? { data: { claims: { sub: user } }, error: null }
    : { data: null, error: { message: "Invalid token" } });
  const fetch = vi.fn(async () => { throw new Error("Network disabled"); });
  const context = createContext({
    crypto, console, Request, Response, Headers, AbortController, AbortSignal, URL, URLSearchParams,
    TextEncoder, TextDecoder, structuredClone, setTimeout, clearTimeout, fetch,
    Deno: { env: { get: (name: string) => env[name] } },
    require(name: string) {
      if (name === "node:async_hooks") return { AsyncLocalStorage };
      if (name.startsWith("https://deno.land/std@") && name.endsWith("/http/server.ts"))
        return { serve: (fn: Handler) => { handler = fn; } };
      if (name.startsWith("npm:@supabase/supabase-js@"))
        return { createClient: () => ({ auth: { getClaims }, rpc }) };
      throw new Error("Unexpected external module " + name);
    },
  });
  runInContext(edge, context);
  async function post(body: unknown, token = "valid") {
    const response = await handler(new Request(env.SUPABASE_URL + "/functions/v1/citation-chat", {
      method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, "X-Quick-Permit": itemId(0) },
    }));
    return { status: response.status, body: await response.json() };
  }
  const calls = () => rpc.mock.calls.map(([name]) => name);
  return { post, calls, rpc, fetch, getClaims };
}

describe("citation-chat quick group HTTP boundary", () => {
  it("authenticates before dispatch and respects the disabled switch", async () => {
    const { post, rpc, fetch } = fixture(false);
    expect((await post({ quickGroup }, "invalid")).status).toBe(401);
    expect(await post({ quickGroup })).toEqual({ status: 200, body: { ok: false, error: "QUICK_DISABLED" } });
    expect(rpc).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects reserved IDs even with a purported HTTP permit, and keeps single-source accounting", async () => {
    const { post, calls, fetch } = fixture();
    const permit = { userId: user, requestId: itemId(0) };
    for (const field of ["requestId", "retryOfRequestId"]) {
      expect(await post({ ...single, [field]: itemId(0), permit })).toEqual({
        status: 400, body: { error: "INVALID_REQUEST_ID" },
      });
    }
    expect(calls()).toEqual([]);
    const result = await post({ ...single, permit: { ...permit, requestId: single.requestId } });
    expect(result).toMatchObject({ status: 200, body: { publicationVerified: true, content: expect.stringContaining("1982") } });
    expect(calls().filter(name => name !== "confirm_citation_referral_success"))
      .toEqual(["begin_citation_request", "finish_citation_request"]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("routes a catalog law through the authenticated inner handler alongside GDPR, settling each once", async () => {
    const { post, rpc, calls, fetch, getClaims } = fixture();
    const result = await post({ quickGroup, userId: "spoofed" });
    expect(result).toMatchObject({ status: 200, body: { ok: true, raw, charged: 2, reserved: 0, items: [
      { text: law, status: "succeeded", charged: 1, output: expect.stringContaining("1982") },
      { text: "GDPR", status: "succeeded", charged: 1, output: expect.stringContaining("2016/679") },
    ] } });
    expect(result.body.output).toBe(result.body.items.map((item: { output: string }) => item.output).join("; "));
    expect(rpc).toHaveBeenCalledWith("begin_quick_group", expect.objectContaining({
      _user_id: user, _parts: parts, _plan: [expect.objectContaining({ rawInput: law }), expect.objectContaining({ rawInput: "GDPR" })],
    }));
    expect(await post({ quickGroup })).toEqual(result);
    expect(await post({ quickGroup: { ...quickGroup, action: "get" } })).toEqual(result);
    expect(JSON.stringify(result.body)).not.toMatch(/"plan"|"claims"|attemptToken|private-token|rawInput/);
    expect(getClaims).toHaveBeenCalledTimes(4); // create, inner law request, replay and get
    expect(calls().sort()).toEqual(["begin_quick_group", "begin_quick_group", "start_quick_item", "start_quick_item",
      "finish_quick_item", "finish_quick_item", "confirm_citation_referral_success", "get_quick_group", "get_quick_group"].sort());
    expect(fetch).not.toHaveBeenCalled();
  });
});
