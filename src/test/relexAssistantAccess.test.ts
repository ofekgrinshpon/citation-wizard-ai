import { describe, it, expect } from "vitest";
import { assistantAccess } from "../../supabase/functions/legal-research-v2/beta/adminAccess.ts";

function db(user: string, role: string, error = false) {
  const filters = new Map<string, string>();
  return {
    from(table: string) {
      if (table !== "user_roles") throw new Error("unexpected table");
      return {
        select() { return this; },
        eq(k: string, v: string) { filters.set(k,v); return this; },
        async maybeSingle() {
          const match = filters.get("user_id") === user && filters.get("role") === role;
          return { data: match ? { role } : null, error: error ? "unavailable" : null };
        },
      };
    },
  } as never;
}

describe("admin-only legal assistant", () => {
  it("requires an authenticated admin even when someone is named in the planner cohort", async () => {
    expect(await assistantAccess(db("x","user"), "x", "x")).toEqual({ allowed: false, status: 403 });
    expect(await assistantAccess(db("x","admin"), "y", "y")).toEqual({ allowed: false, status: 403 });
    expect(await assistantAccess(db("x","admin"), "")).toEqual({ allowed: false, status: 403 });
  });
  it("closes on an uncertain, missing, or failed role lookup", async () => {
    expect(await assistantAccess(db("x","admin",true), "x")).toEqual({ allowed: false, status: 503 });
    expect(await assistantAccess({} as never, "x")).toEqual({ allowed: false, status: 503 });
  });
  it("allows the planner by default for confirmed admins and honors an explicit narrower cohort", async () => {
    expect(await assistantAccess(db("a","admin"), "a")).toEqual({ allowed: true, plan: true });
    expect(await assistantAccess(db("a","admin"), "a", "a,b")).toEqual({ allowed: true, plan: true });
    expect(await assistantAccess(db("a","admin"), "a", "off")).toEqual({ allowed: true, plan: false });
    expect(await assistantAccess(db("a","admin"), "a", "")).toEqual({ allowed: true, plan: false });
  });
});
