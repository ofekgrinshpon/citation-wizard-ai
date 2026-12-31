import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { copyRichText } from "@/lib/clipboard";
import { isReadyCitation, useCitationGrowth } from "@/lib/growthCitation";

const mock = vi.hoisted(() => ({ track: vi.fn(), action: vi.fn(), enabled: true }));
vi.mock("@/lib/growth", () => ({ trackGrowth: mock.track, newGrowthAction: mock.action, growthEnabled: () => mock.enabled }));

afterEach(() => {
  mock.enabled = true;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "execCommand");
});

describe("citation activation", () => {
  const valid = { content: 'ע"א 5587/93 נחמני נ׳ נחמני, פ"ד מט(1) 485 (1995).' };

  it.each([
    { content: "נמצאו מספר פסקי דין תואמים. לאיזה פסק דין התכוונת?" },
    { content: "1. " + valid.content + "\n2. " + valid.content },
    { content: "אירעה שגיאה בעיבוד הבקשה." },
    { content: "אין מספיק מידע לצורך השלמת הבקשה" },
    { content: "✓ מקור מאומת\n🏷️ פסיקה\n📐 כלל 18" },
    { content: valid.content + " [חסר: עמוד]" },
    { content: valid.content + "\n⚠️ הערה" },
    { ...valid, countryQuestion: {} }, { ...valid, foreignChoice: {} },
    { ...valid, completion: { completeness: "partial" } },
    { ...valid, bookEditionChoice: {} }, { ...valid, hebrewBookChoice: {} },
  ])("does not count an incomplete reply %#", reply => {
    expect(isReadyCitation(reply)).toBe(false);
  });

  it("does no work without the growth flag", () => {
    mock.enabled = false;
    const { result } = renderHook(() => useCitationGrowth("u1", undefined, true));
    expect(result.current).toBeUndefined();
    expect(mock.track).not.toHaveBeenCalled();
    expect(mock.action).not.toHaveBeenCalled();
  });

  it("links each copy to its reply even if requests resolve out of order, and forgets on account change", () => {
    const { result, rerender } = renderHook(account => useCitationGrowth(account, "project", true),
      { initialProps: "u1" });
    mock.action.mockReturnValueOnce("a").mockReturnValueOnce("b");
    const first = result.current!.start('ע״א 4628/93')!;
    const second = result.current!.start("private text")!;
    const a = { ...valid }, b = { ...valid };
    second.result(b);
    first.result(a);
    result.current!.displayed(b);
    result.current!.displayed(a);
    result.current!.copy(a, true);
    result.current!.copy(b, true);
    expect(mock.track.mock.calls.slice(-2)).toEqual([
      ["copy_ok", { action: "a", origin: "example" }], ["copy_ok", { action: "b", origin: "own" }],
    ]);
    rerender("u2");
    first.error();
    result.current!.copy(a, true);
    expect(mock.track).toHaveBeenLastCalledWith("copy_ok", { origin: "unknown" });
    expect(JSON.stringify(mock.track.mock.calls)).not.toContain("private text");
    expect(mock.track.mock.calls.flat()).not.toContain("citation_error");
  });

  it("never counts a rolled-back result or a refunded reply as ready", () => {
    const { result } = renderHook(() => useCitationGrowth("u1", undefined, true));
    mock.action.mockReturnValueOnce("a").mockReturnValueOnce("b");
    const rolledBack = result.current!.start("private text")!;
    rolledBack.result({ ...valid });
    rolledBack.error();
    const rejected = result.current!.start("private text")!;
    rejected.refunded();
    rejected.result(valid);
    result.current!.displayed(valid);
    result.current!.copy(valid, true);
    expect(mock.track.mock.calls.map(([event]) => event)).toEqual([
      "app_ready", "quota_ready", "submit", "citation_error", "submit", "citation_error",
    ]);
  });

  it("does not infer success from a clean-looking warning or activation from an unknown reply", () => {
    const { result } = renderHook(() => useCitationGrowth("u1", undefined, true));
    mock.action.mockReturnValue("a");
    result.current!.start("private text")!.result(valid, "warning");
    result.current!.copy(valid, true);
    result.current!.copy({ content: "חסר מידע נוסף. נא לפרט?" }, true);
    expect(mock.track).toHaveBeenLastCalledWith("result_partial", { action: "a", origin: "own" });
  });
});

describe("clipboard acknowledgment", () => {
  it("falls back to a successful plain write when rich write is unavailable", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    expect(await copyRichText("<b>text</b>", "text")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("text");
  });

  it.each([true, false, "throw"])("cleans up and respects legacy command result %s", async outcome => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(Error()) } });
    document.execCommand = vi.fn(() => {
      if (outcome === "throw") throw new Error("blocked");
      return outcome === true;
    });
    const before = document.querySelectorAll("textarea").length;
    expect(await copyRichText("html", "plain")).toBe(outcome === true);
    expect(document.execCommand).toHaveBeenCalledWith("copy");
    expect(document.querySelectorAll("textarea")).toHaveLength(before);
  });
});
