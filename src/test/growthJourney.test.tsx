import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrowthObserver } from "@/components/GrowthObserver";
import { HomeCitationDemo } from "@/components/launch/HomeCitationDemo";
import { CitationPassPurchaseOptions } from "@/components/CitationPassAccount";
import Auth from "@/pages/Auth";
import { setGrowthContext, type GrowthPayload } from "@/lib/growth";

const { rpc, oauth, signUp, checkout, signIn, state } = vi.hoisted(() => ({
  rpc: vi.fn(), oauth: vi.fn(), signUp: vi.fn(), checkout: vi.fn(), signIn: vi.fn(),
  state: { office: false, admin: false, user: null as { id: string; email: string } | null },
}));
vi.mock("sonner", () => ({ toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }));
vi.mock("@/hooks/useOffice", () => ({ useOffice: () => ({ isOfficeAddin: state.office }) }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({
  user: state.user, loading: false, signUp, signIn, isAdmin: state.admin, isAdminResolved: true,
}) }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
vi.mock("@/integrations/lovable/index", () => ({ lovable: { auth: { signInWithOAuth: oauth } } }));
vi.mock("@/lib/citationPassClient", () => ({ startCitationPassCheckout: checkout }));
vi.mock("@/lib/officeAuth", () => ({ signInWithOfficeDialog: vi.fn() }));
vi.mock("@/lib/publicUrl", () => ({
  isCanonicalHost: () => true, PUBLIC_SITE_URL: "https://relexlm.com", shouldRedirectOAuthToCanonicalHost: () => false,
}));

function payloads(): GrowthPayload[] {
  return rpc.mock.calls.filter(([name]) => name === "record_growth_event").map(([, data]) => data);
}
const events = () => payloads().map(e => e._event);
const openAuth = (mode = "signup") => render(
  <MemoryRouter initialEntries={["/auth?mode=" + mode]}><GrowthObserver /><Auth /></MemoryRouter>,
);
beforeEach(() => {
  vi.stubEnv("VITE_GROWTH_ENABLED", "true");
  rpc.mockReturnValue({ abortSignal: async () => ({ error: null }) });
  signUp.mockResolvedValue({ error: null });
  oauth.mockResolvedValue({ redirected: true });
});
afterEach(() => {
  cleanup();
  setGrowthContext({ status: "excluded", send: async () => {} });
  state.user = null;
  state.admin = state.office = false;
  sessionStorage.clear();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("growth on the real entry points with no external services", () => {
  it("records landing and actual demo activation once, without treating it as a citation", () => {
    render(<MemoryRouter><GrowthObserver /><HomeCitationDemo /></MemoryRouter>);
    const reveal = screen.getByRole("button", { name: "הצגת האזכור לדוגמה" });
    expect(events()).toEqual(["landing_view"]);
    fireEvent.click(reveal);
    fireEvent.click(reveal);
    expect(events()).toEqual(["landing_view", "demo_view"]);
  });

  it("measures an email signup, never passing form fields to analytics", async () => {
    openAuth();
    fireEvent.click(screen.getByRole("button", { name: "הרשמה באימייל" }));
    const field = screen.getByLabelText("אימייל");
    fireEvent.change(field, { target: { value: "private@example.org" } });
    fireEvent.change(screen.getByLabelText(/לפחות 6 תווים/), { target: { value: "private-password" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.submit(field.closest("form")!);
    await screen.findByText("בדקו את האימייל להשלמת ההרשמה");
    expect(events()).toEqual(["signup_view", "signup_start", "signup_sent"]);
    expect(JSON.stringify(payloads())).not.toContain("private");
    expect(payloads()[2]._method).toBe("email");
  });

  it("keeps failed OAuth separate from accepted signups and does not record a blocked attempt", async () => {
    oauth.mockResolvedValue({ error: new Error("private") });
    vi.spyOn(console, "error").mockImplementation(() => {});
    openAuth();
    const google = screen.getByRole("button", { name: /הרשמה עם Google/ });
    fireEvent.click(google);
    expect(events()).toEqual(["signup_view"]);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(google);
    await waitFor(() => expect(events()).toEqual(["signup_view", "signup_start", "signup_error"]));
    expect(payloads()[2]._method).toBe("google");
    expect(JSON.stringify(payloads())).not.toContain("private");
    vi.restoreAllMocks();
  });

  it("does not count a login as registration", async () => {
    openAuth("login");
    fireEvent.click(screen.getByRole("button", { name: /התחברו עם Google/ }));
    await waitFor(() => expect(oauth).toHaveBeenCalledOnce());
    expect(events()).toEqual([]);
  });

  it.each(["office", "admin", "test"])("excludes %s", kind => {
    state.office = kind === "office";
    state.admin = kind === "admin";
    if (!state.office) state.user = { id: "id", email: kind === "test" ? "pilot+Relex-Test@example.org" : "admin@example.org" };
    render(<MemoryRouter><GrowthObserver /><HomeCitationDemo /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "הצגת האזכור לדוגמה" }));
    expect(events()).toEqual([]);
  });

  it("requires a visible offer and an enabled checkout, never labels a failed checkout paid", async () => {
    state.user = { id: "member", email: "member@example.org" };
    checkout.mockRejectedValue(new Error("offline"));
    let visible: (entries: { isIntersecting: boolean; intersectionRatio: number }[]) => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: typeof visible) { visible = cb; }
      observe = vi.fn();
      disconnect = vi.fn();
    });
    const view = (ready: boolean) => <MemoryRouter initialEntries={["/profile"]}>
      <GrowthObserver /><CitationPassPurchaseOptions ready={ready} />
    </MemoryRouter>;
    const { rerender } = render(view(false));
    visible!([{ isIntersecting: false, intersectionRatio: 0 }]);
    fireEvent.click(screen.getAllByRole("button")[0]);
    expect(events()).toEqual(["session_ready"]);
    expect(checkout).not.toHaveBeenCalled();
    visible!([{ isIntersecting: true, intersectionRatio: 0.5 }]);
    rerender(view(true));
    fireEvent.click(screen.getAllByRole("button")[0]);
    await waitFor(() => expect(events()).toEqual(["session_ready", "pack_view", "checkout_start", "checkout_error"]));
  });
});
