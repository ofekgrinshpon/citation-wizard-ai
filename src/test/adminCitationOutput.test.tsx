import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import UserUsageDrilldown from "@/components/admin/UserUsageDrilldown";
import { TooltipProvider } from "@/components/ui/tooltip";

const rows = vi.hoisted(() => vi.fn());
vi.mock("recharts", () => ({
  ResponsiveContainer: () => null, BarChart: () => null, Bar: () => null,
  XAxis: () => null, YAxis: () => null, Tooltip: () => null, CartesianGrid: () => null,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      let id: string;
      const query = {
        select: () => query, eq: (_key: string, value: string) => { id = value; return query; },
        order: () => query, gte: () => query,
        limit: () => rows(table, id),
        maybeSingle: () => rows(table, id),
      };
      return query;
    },
  },
}));

const users = ["A", "B"].map(id => ({ id, name: id, email: "", plan: "trial", actions: 1, credits: 0 }));
const row = (input: string, output: string | null) => ({
  raw_input: input, formatted_output: output, created_at: "2026-11-29T10:00:00Z",
});
const select = (id: string) => fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${id} ·`) }));

beforeEach(() => rows.mockReset());
describe("Admin saved citation output", () => {
  it("counts a legacy journal-cover byline as an incomplete result, not an answer", async () => {
    const input = "Washington Law Review\nVolume 79\nIssue 1\n2-1-2004\nPrivacy as Contextual Integrity\nHelen Nissenbaum";
    rows.mockImplementation((table: string) => Promise.resolve({ data: table === "citation_history"
      ? [row(input, "Helen Nissenbaum")] : table === "profiles" ? null : [] }));
    render(<TooltipProvider><UserUsageDrilldown users={users} range="all" /></TooltipProvider>);
    select("A");
    const output = await screen.findByText("פלט ReLex");
    const result = output.closest("details")?.parentElement?.parentElement;
    expect(result).toHaveTextContent("ללא תוצאה");
  });

  it("shows the existing saved result on expansion, including missing fields and an empty-state", async () => {
    rows.mockImplementation((table: string) => Promise.resolve({ data:
      table === "citation_history" ? [row("Sample citation", "אזכור [חסר: שנה]"), row("Empty citation", null)]
        : table === "qa_logs" ? [{ question: "Sample question", answer: "Not a citation", created_at: "2026-11-29T09:00:00Z" }]
        : table === "profiles" ? null : [],
    }));
    render(<TooltipProvider><UserUsageDrilldown users={users} range="all" /></TooltipProvider>);
    select("A");
    const controls = await screen.findAllByText("פלט ReLex");
    expect(controls).toHaveLength(2);
    const details = controls[0].closest("details")!;
    expect(details).not.toHaveAttribute("open");
    fireEvent.click(controls[0]);
    expect(details).toHaveAttribute("open");
    expect(within(details).getByText("[חסר: שנה]")).toBeVisible();
    fireEvent.click(controls[1]);
    expect(screen.getByText("לא נשמר פלט לפעולה הזו.")).toBeVisible();
    expect(screen.queryByText("Not a citation")).not.toBeInTheDocument();
  });

  it("ignores a slower response for a previously selected user", async () => {
    let finishA!: (value: { data: ReturnType<typeof row>[] }) => void;
    rows.mockImplementation((table: string, id: string) => {
      if (table === "citation_history" && id === "A") return new Promise(resolve => { finishA = resolve; });
      return Promise.resolve({ data: table === "citation_history" ? [row("B activity", "B result")] : table === "profiles" ? null : [] });
    });
    render(<TooltipProvider><UserUsageDrilldown users={users} range="all" /></TooltipProvider>);
    select("A");
    select("B");
    await screen.findByText("B activity");
    await act(async () => finishA({ data: [row("A activity", "A result")] }));
    expect(screen.getByText("B activity")).toBeVisible();
    expect(screen.queryByText("A result")).not.toBeInTheDocument();
  });
});
