import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import GrowthDashboard, { GrowthReportView } from "@/components/admin/GrowthDashboard";
import type { GrowthReport } from "@/lib/growthReport";
import Admin from "@/pages/Admin";

const fetchReport = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ isAdmin: true, isAdminResolved: true, user: { id: "admin" } }));
vi.mock("@/lib/growthReport", () => ({ fetchGrowthReport: fetchReport }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => auth }));
vi.mock("react-router-dom", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@/components/admin/UsageDashboard", () => ({ default: () => null }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { from: () => ({ select: () => ({ order: () => ({ data: [], limit: () => ({ data: [] }) }) }) }) },
}));

const report: GrowthReport = {
  since: "2026-12-02T22:30:00Z", asOf: "2026-12-31T10:00:00Z",
  reach: { landing: 55, demo: 9, signupView: 30, signupStart: 15, signupSent: 10, signupError: 0 },
  funnel: { accounts: 10, verified: 9, ready: 7, submitted: 6, result: 5, copied: 4 },
  activation: { eligible: 8, copied24h: 3, medianSeconds: 240 },
  signals: { examples: 5, inputStarted: 6, quotaReady: 7, errors: 1, copyFailed: 1, partial: 2 },
  retention: [{ days: 7, eligible: 3, returned: 1 }, { days: 14, eligible: 2, returned: 0 }, { days: 30, eligible: 0, returned: 0 }],
  commerce: { packView: 3, checkout: 2, orders: 2, redirected: 2, errors: 0, paid: 1, revenue: 39 },
  channels: [{ channel: "direct", accounts: 10, copied: 4, paid: 1 }],
  methods: [{ method: "google", accounts: 10, copied: 4 }],
};
const noAccounts = { ...report, funnel: { accounts: 0, verified: 0, ready: 0, submitted: 0, result: 0, copied: 0 } };
const empty = { ...noAccounts, reach: { landing: 0, demo: 0, signupView: 0, signupStart: 0, signupSent: 0, signupError: 0 } };

describe("Growth dashboard", () => {
  beforeEach(() => { fetchReport.mockReset(); });

  it("uses distinct denominators for visits, cohort, 24h activation, retention and verified payers", () => {
    render(<GrowthReportView report={report} />);
    const activation = screen.getByRole("region", { name: "העתקה תוך 24 שעות" });
    expect(activation).toHaveTextContent("37.5%");
    expect(activation).toHaveTextContent("3 מתוך 8");
    expect(screen.getByRole("region", { name: "חשבונות משלמים" })).toHaveTextContent("1הכנסות מאומתות בסך 39 ₪");
    expect(screen.getByRole("table", { name: "התקדמות חשבונות חדשים" })).toHaveTextContent("40%");
    expect(screen.getByRole("region", { name: "ביקורים והרשמה" })).not.toHaveTextContent("%");
    expect(screen.getByText("התחילו להזין מקור").nextElementSibling).toHaveTextContent("6");
    const retention = within(screen.getByRole("table", { name: "חזרה להעתקה" }));
    expect(retention.getByText("33.3%")).toBeInTheDocument();
    expect(retention.getByRole("row", { name: /14 ימים/ })).toHaveTextContent("0%");
    expect(retention.getByRole("row", { name: /30 ימים/ })).not.toHaveTextContent("%");
    expect(screen.getByRole("table", { name: "ערוצי הגעה" })).toHaveTextContent("ללא מפנה");
    expect(screen.getByRole("table", { name: "דרך ההרשמה" })).toHaveTextContent("Google");
  });

  it("distinguishes an empty report, visits without accounts, and immature cohorts", () => {
    const { rerender } = render(<GrowthReportView report={empty} />);
    expect(screen.getByRole("status")).toHaveTextContent("אין נתונים");
    rerender(<GrowthReportView report={noAccounts} />);
    expect(screen.getByRole("status")).toHaveTextContent("נמדדו ביקורים");
    expect(screen.getByText("55")).toBeInTheDocument();
    rerender(<GrowthReportView report={{ ...report, activation: { eligible: 0, copied24h: 0, medianSeconds: null } }} />);
    expect(screen.getByRole("region", { name: "העתקה תוך 24 שעות" })).not.toHaveTextContent("%");
    expect(screen.getByRole("region", { name: "זמן עד העתקה" })).toHaveTextContent("—");
  });

  it("clears previous data when filtering and ignores late responses from earlier requests", async () => {
    let resolve: (r: GrowthReport) => void;
    fetchReport.mockResolvedValueOnce(report).mockReturnValueOnce(new Promise<GrowthReport>(r => { resolve = r; }))
      .mockResolvedValueOnce(noAccounts).mockResolvedValueOnce(empty);
    render(<GrowthDashboard />);
    expect(await screen.findByText("37.5%")).toBeInTheDocument();
    expect(fetchReport).toHaveBeenCalledWith({ days: 30, device: "all", channel: "all" });
    const select = (name: string, value: string) =>
      fireEvent.change(screen.getByRole("combobox", { name }), { target: { value } });
    select("תקופה", "7");
    expect(screen.queryByText("37.5%")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("טוענים");
    select("מכשיר", "mobile");
    await screen.findByText(/נמדדו ביקורים/);
    select("ערוץ הגעה", "whatsapp_faculty");
    await screen.findByText(/אין נתונים/);
    expect(fetchReport).toHaveBeenLastCalledWith({ days: 7, channel: "whatsapp_faculty", device: "mobile" });
    await act(async () => { resolve(report); });
    expect(screen.queryByText("37.5%")).not.toBeInTheDocument();
    expect(fetchReport).toHaveBeenCalledTimes(4);
  });

  it("distinguishes a disabled measurement service from errors and zero counts", async () => {
    fetchReport.mockRejectedValueOnce(new Error("growth_disabled"));
    render(<GrowthDashboard />);
    expect(await screen.findByText("המדידה כבויה")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("allows an explicit retry or refresh without exposing errors or keeping stale data", async () => {
    fetchReport.mockRejectedValueOnce(new Error("private details")).mockResolvedValueOnce(report).mockResolvedValueOnce(empty);
    render(<GrowthDashboard />);
    expect(await screen.findByRole("alert")).not.toHaveTextContent("private details");
    fireEvent.click(screen.getByRole("button", { name: "ניסיון נוסף" }));
    await screen.findByText("37.5%");
    fireEvent.click(screen.getByRole("button", { name: "רענון" }));
    await screen.findByText(/אין נתונים/);
    expect(fetchReport).toHaveBeenCalledTimes(3);
  });

  it("loads only on the active admin tab and removes data when role resolution changes", async () => {
    fetchReport.mockResolvedValue(report);
    const { rerender } = render(<Admin />);
    expect(fetchReport).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /שיווק וצמיחה/ }));
    await screen.findByText("37.5%");
    auth.isAdminResolved = false;
    rerender(<Admin />);
    expect(screen.queryByText("37.5%")).not.toBeInTheDocument();
    auth.isAdminResolved = true;
    auth.isAdmin = false;
    rerender(<Admin />);
    expect(fetchReport).toHaveBeenCalledTimes(1);
    auth.isAdmin = true;
    rerender(<Admin />);
    await screen.findByText("37.5%");
    expect(fetchReport).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: /סטטיסטיקות/ }));
    expect(screen.queryByText("37.5%")).not.toBeInTheDocument();
  });
});
