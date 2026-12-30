import { describe, expect, it, vi } from "vitest";
import { quickHint } from "@/lib/quickCitationApi";
import { handleQuickGroup, type QuickDb } from "../../supabase/functions/citation-chat/quickGroup";
import type { QuickPart } from "../../supabase/functions/_shared/quickSplit";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

const groupId = "00000000-0000-4000-8000-000000000003";

// Stop at the boundary where SQL decides which positions reserve a unit.
async function inspectPlan(parts: QuickPart[], hints: unknown[]) {
  const db = vi.fn<QuickDb>(async () => ({ ok: false, error: "STOP_BEFORE_RESERVATION" }));
  const run = vi.fn();
  const result = await handleQuickGroup({
    action: "create", version: 1, groupId, projectId: null,
    raw: parts.map(part => part.text).join("; "), parts, hints,
  }, { userId: "offline", db, run, verify: vi.fn(), propose: vi.fn() });
  expect(result).toEqual({ ok: false, error: "STOP_BEFORE_RESERVATION" });
  expect(run).not.toHaveBeenCalled();
  expect(db).toHaveBeenCalledOnce();
  expect(db.mock.calls[0][0]).toBe("begin_quick_group");
  return db.mock.calls[0][1]._plan;
}

describe("quick group planner safety", () => {
  it("stores a malformed ISBN without a reservation while keeping the next source routable", async () => {
    const parts: QuickPart[] = [
      { kind: "source", text: "ISBN: 9780306406158" },
      { kind: "source", text: "חוק העונשין" },
    ];
    const hints = parts.map(quickHint);
    expect(hints[0]).toEqual({ type: "foreign_book", preserve: true });
    expect(await inspectPlan(parts, hints)).toEqual([null, expect.objectContaining({ rawInput: parts[1].text })]);
  });

  it("only a server catalog match may override a preserve hint", async () => {
    const parts: QuickPart[] = [
      { kind: "source", text: "GDPR" },
      { kind: "source", text: "חוק־יסוד: כבוד האדם וחירותו" },
      { kind: "source", text: "חוק העונשין, 1978" },
    ];
    const plan = await inspectPlan(parts, parts.map(() => ({ preserve: true })));
    expect(plan).toEqual([
      expect.objectContaining({ rawInput: parts[0].text }),
      expect.objectContaining({ rawInput: parts[1].text }),
      null,
    ]);
  });
});
