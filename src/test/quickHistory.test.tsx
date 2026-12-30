import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CitationHistorySidebar } from "@/components/CitationHistorySidebar";
import { escapeCitationLiteral } from "@/lib/citationSegments";

const db = vi.hoisted(() => ({
  user: { id: "fixture-owner" }, from: vi.fn(), eq: vi.fn(),
  rows: [] as Record<string, unknown>[], is: vi.fn(),
  failure: false, delay: null as Promise<void> | null,
}));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: db.user }) }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { from: db.from } }));

// Exercise the production serializers and clipboard fallback. Only replace the
// browser clipboard boundary: no host clipboard, Supabase client or external I/O.
class TestItem {
  constructor(readonly data: Record<string, Blob>) {}
}
const write = vi.fn(async (_items: TestItem[]) => {});
const writeText = vi.fn(async (_plain: string) => {});
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const row = {
  id: "history-id", raw_input: "GDPR\nשם בס׳ 5(1).",
  source_type: "אזכור מהיר מרובה", citation_request_id: "quick-group:2ca547ac-5b47-4a04-b89e-ce1517ab0451",
  is_verified: false, created_at: "2026-12-29T00:00:00Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  db.failure = false;
  db.delay = null;
  db.user.id = "fixture-owner";
  vi.stubGlobal("ClipboardItem", TestItem);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write, writeText } });
  db.from.mockImplementation(() => {
    let projection: string[];
    const query = {
      select: (fields: string) => { projection = fields.split(",").map(s => s.trim()); return query; },
      eq: db.eq.mockReturnThis(), is: db.is.mockReturnThis(),
      order: () => query,
      limit: async () => {
        const data = db.rows.map(item => Object.fromEntries(projection.map(k => [k, item[k]])));
        if (db.delay) await db.delay;
        return db.failure ? { data: null, error: { message: "no access" } } : { data, error: null };
      },
    };
    return query;
  });
});
afterEach(() => {
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
});

function read(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

async function copy(button: HTMLElement) {
  fireEvent.click(button);
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  const item = write.mock.calls[0][0][0];
  const html = document.createElement("div");
  html.innerHTML = await read(item.data["text/html"]);
  html.querySelectorAll("br").forEach(br => br.replaceWith("\n"));
  return { html, plain: await read(item.data["text/plain"]) };
}

describe("Quick Citation history", () => {
  it("shows a complete group and copies identical content and styles, including unfinished inputs", async () => {
    const literal = '<img src=x onerror="alert(1)"> & C## Guide **';
    const formatted = `**חוק העונשין**; ##Regulation (EU) 2016/679##, 2016 O.J. (L 119) 1; ${escapeCitationLiteral(literal)}\nחלק שני [לא הושלם]; שם בס׳ 5(1). [חסר הקשר להפניה]`;
    const expected = `חוק העונשין; Regulation (EU) 2016/679, 2016 O.J. (L 119) 1; ${literal}\nחלק שני [לא הושלם]; שם בס׳ 5(1). [חסר הקשר להפניה]`;
    db.rows = [{ ...row, formatted_output: formatted }];
    render(<CitationHistorySidebar projectId="fixture-project" />);
    const button = await screen.findByRole("button", { name: /אזכור מהיר מרובה/ });
    expect(db.from).toHaveBeenCalledWith("citation_history");
    expect(db.eq).toHaveBeenCalledWith("user_id", db.user.id);
    expect(db.eq).toHaveBeenCalledWith("project_id", "fixture-project");
    const display = button.cloneNode(true) as HTMLElement;
    display.querySelectorAll("br").forEach(br => br.replaceWith("\n"));
    expect(display.textContent).toContain(expected);
    expect(button.querySelector(".line-clamp-4")).toBeNull();
    expect(button.title).toContain(expected);
    expect(button.querySelector("img")).toBeNull();
    const { html, plain } = await copy(button);
    expect(plain).toBe(expected);
    expect(html.textContent).toBe(expected);
    expect(html.querySelector("img")).toBeNull();
    expect(html.querySelector("strong,b")).toHaveTextContent("חוק העונשין");
    expect(html.querySelector("em,i")).toHaveTextContent("Regulation (EU) 2016/679");
  });

  it("copies every part as plain text when the browser declines rich clipboard access", async () => {
    const output = "לעיל ה״ש 3 [חסר הקשר להפניה]; Regulation (EU) 2016/679; שם בס׳ 5(1).";
    db.rows = [{ ...row, formatted_output: output }];
    write.mockRejectedValueOnce(new Error("No rich clipboard"));
    render(<CitationHistorySidebar projectId="fixture-project" />);
    fireEvent.click(await screen.findByRole("button", { name: /אזכור מהיר מרובה/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(output));
    expect(writeText).toHaveBeenCalledOnce();
  });

  it("refreshes the same group after retry without duplicating the previous answer", async () => {
    db.rows = [{ ...row, formatted_output: "חוק העונשין; חוק המכר [לא הושלם]" }];
    const { rerender } = render(<CitationHistorySidebar projectId="fixture-project" refreshKey={1} />);
    await screen.findByRole("button", { name: /לא הושלם/ });
    const output = "חוק העונשין; חוק המכר";
    db.rows = [{ ...row, formatted_output: output }];
    rerender(<CitationHistorySidebar projectId="fixture-project" refreshKey={2} />);
    const current = await screen.findByRole("button", { name: /חוק המכר/ });
    expect(current).not.toHaveTextContent("לא הושלם");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect((await copy(current)).plain).toBe(output);
  });

  it("keeps source URLs as text inside the copy button, including query parameters", async () => {
    const link = "https://fixture.invalid/record?a=1&b=2";
    const output = `מקור ${link}; שם`;
    db.rows = [{ ...row, formatted_output: output }];
    render(<CitationHistorySidebar projectId="fixture-project" />);
    const button = await screen.findByRole("button", { name: /אזכור מהיר מרובה/ });
    expect(button.querySelector("a")).toBeNull();
    const { html, plain } = await copy(button);
    expect(plain).toBe(output);
    expect(html.textContent).toBe(output);
    expect(html.querySelector("a")).toHaveAttribute("href", link);
  });

  it("reopens a group by its exact ID separately from copying; scopes unfiled requests to owner and group", async () => {
    const onReviewGroup = vi.fn();
    db.rows = [{ ...row, formatted_output: "חוק העונשין; חוק המכר [לא הושלם]" }];
    const { rerender } = render(<CitationHistorySidebar projectId={null} />);
    expect(db.from).not.toHaveBeenCalled();
    rerender(<CitationHistorySidebar projectId={null} onReviewGroup={onReviewGroup} />);
    const review = await screen.findByRole("button", { name: "פתיחת הקבוצה" });
    expect(db.eq).toHaveBeenCalledWith("user_id", db.user.id);
    expect(db.is).toHaveBeenCalledWith("project_id", null);
    expect(db.eq).toHaveBeenCalledWith("source_type", row.source_type);
    fireEvent.click(review);
    expect(onReviewGroup).toHaveBeenCalledWith("2ca547ac-5b47-4a04-b89e-ce1517ab0451");
    expect(write).not.toHaveBeenCalled();
    await copy(screen.getByRole("button", { name: /חוק המכר/ }));
    expect(onReviewGroup).toHaveBeenCalledOnce();
  });

  it("does not expose prior rows on failed reads after a scope change", async () => {
    db.rows = [{ ...row, formatted_output: "פרטי הפרויקט הקודם" }];
    const { rerender } = render(<CitationHistorySidebar projectId="previous" onReviewGroup={vi.fn()} />);
    await screen.findByRole("button", { name: /פרטי הפרויקט הקודם/ });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "פרטי" } });
    db.failure = true;
    rerender(<CitationHistorySidebar projectId="current" onReviewGroup={vi.fn()} />);
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(await screen.findByRole("alert")).toHaveTextContent("טעינת ההיסטוריה נכשלה");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("rejects late responses from a previous account, and malformed handles cannot be reopened", async () => {
    let release: () => void;
    db.delay = new Promise<void>(resolve => { release = resolve; });
    db.rows = [{ ...row, formatted_output: "מקור קודם" }];
    const { rerender } = render(<CitationHistorySidebar projectId="fixture-project" onReviewGroup={vi.fn()} />);
    db.delay = null;
    db.user.id = "new-scope";
    db.rows = [{ ...row, formatted_output: "מקור נוכחי", citation_request_id: "quick-group:not-a-uuid" }];
    rerender(<CitationHistorySidebar projectId="fixture-project" onReviewGroup={vi.fn()} />);
    await screen.findByRole("button", { name: /מקור נוכחי/ });
    await act(async () => { release(); });
    expect(screen.queryByText("מקור קודם")).toBeNull();
    expect(screen.queryByRole("button", { name: "פתיחת הקבוצה" })).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("retains the legacy single-source wrapper filtering and style rules", async () => {
    db.rows = [{ ...row, raw_input: "מאמר", citation_request_id: null, source_type: "article",
      formatted_output: "✓ מקור מאומת\n🏷️ מאמר\n**כותרת** _כתב עת_\n⚠️ הערת ממשק" }];
    render(<CitationHistorySidebar projectId="fixture-project" />);
    const button = await screen.findByRole("button", { name: /כותרת/ });
    expect(button).not.toHaveTextContent(/מקור מאומת|הערת ממשק/);
    const { html, plain } = await copy(button);
    expect(plain).toBe("כותרת כתב עת");
    expect(html.querySelector("b")).toHaveTextContent("כותרת");
    expect(html.querySelector("i")).toHaveTextContent("כתב עת");
  });
});
