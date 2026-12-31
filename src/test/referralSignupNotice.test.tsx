import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Auth from "@/pages/Auth";

const { rpc, oauth, info } = vi.hoisted(() => ({ rpc: vi.fn(), oauth: vi.fn(), info: vi.fn() }));
const { signUp } = vi.hoisted(() => ({ signUp: vi.fn() }));
vi.mock("sonner", () => ({ toast: { info, error: vi.fn(), success: vi.fn() } }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc } }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: null, loading: false, signIn: vi.fn(), signUp }) }));
vi.mock("@/hooks/useOffice", () => ({ useOffice: () => ({ isOfficeAddin: false }) }));
vi.mock("@/lib/officeAuth", () => ({ signInWithOfficeDialog: vi.fn() }));
vi.mock("@/lib/publicUrl", () => ({
  isCanonicalHost: () => true, PUBLIC_SITE_URL: "https://relexlm.com", shouldRedirectOAuthToCanonicalHost: () => false,
}));
vi.mock("@/integrations/lovable/index", () => ({ lovable: { auth: { signInWithOAuth: oauth } } }));
beforeEach(() => {
  signUp.mockReset().mockResolvedValue({ error: null });
  rpc.mockReset().mockResolvedValue({ data: false, error: null });
  info.mockClear();
  oauth.mockReset().mockResolvedValue({ redirected: true, error: null });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); });

function open(url: string) {
  render(<MemoryRouter initialEntries={[url]}><Auth /></MemoryRouter>);
}

it("starts at the top after a scrolled landing page and preserves the mode on reload", () => {
  vi.stubGlobal("scrollY", 178);
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  function Route() {
    return <output data-testid="route">{useLocation().search}</output>;
  }
  const view = render(<MemoryRouter initialEntries={["/auth?mode=signup&ref=abcd2345&addin=1"]}>
    <Route /><Auth />
  </MemoryRouter>);
  expect(scroll).toHaveBeenCalledWith(0, 0);
  fireEvent.click(screen.getByRole("button", {name: /יש לך חשבון/}));
  const query = screen.getByTestId("route").textContent!;
  const params = new URLSearchParams(query);
  expect(params.get("mode")).toBe("login");
  expect(params.get("ref")).toBe("abcd2345");
  expect(params.get("addin")).toBe("1");
  view.unmount();
  open("/auth" + query);
  expect(screen.getByText("התחברות")).toBeVisible();
  expect(screen.queryByLabelText(/שם מלא/)).toBeNull();
});

it("shows both signup methods without storage and keeps the consent requirement", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw Error("storage unavailable"); });
  open("/auth?mode=signup");
  const google = screen.getByRole("button", {name: /הרשמה עם Google/});
  expect(screen.queryByLabelText("אימייל")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "הרשמה באימייל" }));
  const email = screen.getByLabelText("אימייל");
  expect(google.compareDocumentPosition(email) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  expect(screen.getByRole("checkbox")).toBeRequired();
  expect(screen.getByRole("button", { name: "יצירת חשבון בחינם" })).toBeDisabled();
  expect(screen.getByLabelText(/שם מלא/)).not.toBeRequired();
  expect(screen.getByLabelText(/לפחות 6 תווים/)).toHaveAttribute("minlength", "6");
  expect(screen.queryByText(/מותנית במנוי/)).toBeNull();
  fireEvent.click(google);
  expect(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByRole("checkbox")).toHaveFocus();
  expect(oauth).not.toHaveBeenCalled();
  fireEvent.submit(email.closest("form")!);
  expect(signUp).not.toHaveBeenCalled();
});

function submitSignup() {
  fireEvent.click(screen.getByRole("button", { name: "הרשמה באימייל" }));
  fireEvent.change(screen.getByLabelText("אימייל"), {target:{value:"test@example.invalid"}});
  fireEvent.change(screen.getByLabelText(/לפחות 6 תווים/), {target:{value:"sample"}});
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", {name:"יצירת חשבון בחינם"}));
}

it("shows an email verification screen and clears password and consent before a new signup", async () => {
  open("/auth?mode=signup&ref=abcd2345");
  submitSignup();
  expect(await screen.findByRole("status")).toHaveTextContent("test@example.invalid");
  expect(signUp).toHaveBeenCalledWith("test@example.invalid", "sample", "", "ABCD2345", true);
  expect(screen.queryByLabelText(/לפחות 6 תווים/)).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"הרשמה עם כתובת אחרת"}));
  expect(screen.getByLabelText(/לפחות 6 תווים/)).toHaveValue("");
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  expect(signUp).toHaveBeenCalledTimes(1);
});

it("keeps the existing address when moving from verification to login", async () => {
  open("/auth?mode=signup");
  submitSignup();
  fireEvent.click(await screen.findByRole("button", {name:/עברו להתחברות/}));
  expect(screen.getByLabelText("אימייל")).toHaveValue("test@example.invalid");
  expect(screen.getByLabelText("סיסמה")).toHaveValue("");
  expect(screen.queryByRole("status")).toBeNull();
});

it("keeps the form available after an unsuccessful signup", async () => {
  signUp.mockResolvedValueOnce({error:new Error("rejected")});
  open("/auth?mode=signup");
  submitSignup();
  await waitFor(() => expect(screen.getByRole("button", {name:"יצירת חשבון בחינם"})).toBeEnabled());
  expect(signUp).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("status")).toBeNull();
});

it("explains the email-only invitation bonus before activation without disabling Google", () => {
  open("/auth?mode=signup&ref=abcd2345");
  expect(screen.getByText(/כדי לקבל את בונוס ההזמנה, יש להירשם עם אימייל וסיסמה, לא דרך Google/)).toBeTruthy();
  expect(screen.getByText("ABCD2345")).toBeTruthy();
  expect((screen.getByRole("button", { name: /הרשמה עם Google/ }) as HTMLButtonElement).disabled).toBe(false);
});

it.each(["/auth?mode=signup", "/auth?mode=login&ref=ABCD2345"])("does not show or prepare the signup bonus for %s", url => {
  open(url);
  expect(screen.queryByText(/כדי לקבל את בונוס ההזמנה/)).toBeNull();
  expect(screen.getByRole("button", { name: url.includes("login") ? /התחברו עם Google/ : /הרשמה עם Google/ })).toBeTruthy();
  expect(rpc).not.toHaveBeenCalled();
});

it("prepares the opaque intent before invited Google signup with the existing legal-consent and callback flow", async () => {
  rpc.mockResolvedValueOnce({ data: true, error: null }).mockResolvedValueOnce({
    data: { ok: true, token: "long-opaque-test-intent" }, error: null,
  });
  open("/auth?mode=signup&ref=abcd2345");
  expect(await screen.findByText(/אפשר להירשם עם אימייל וסיסמה או עם Google/)).toBeTruthy();
  const button = screen.getByRole("button", { name: /הרשמה עם Google/ });
  fireEvent.click(button);
  expect(oauth).not.toHaveBeenCalled();
  expect(rpc.mock.calls).toEqual([["get_google_referral_enabled", undefined]]);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(button);
  await waitFor(() => expect(oauth).toHaveBeenCalledTimes(1));
  expect(rpc).toHaveBeenLastCalledWith("begin_google_referral_intent", { _referral_code: "ABCD2345" });
  expect(oauth).toHaveBeenCalledWith("google", {
    redirect_uri: `${window.location.origin}/auth-redirect`, extraParams: { prompt: "select_account" },
  });
});

it("carries the explicit signup code when arriving from the canonical preview handoff", async () => {
  rpc.mockImplementation(async name => ({ data: name === "get_google_referral_enabled" ? true : { ok: true, token: "long-opaque-test-intent" }, error: null }));
  open("/auth?mode=signup&ref=abcd2345&oauth=google");
  await waitFor(() => expect(oauth).toHaveBeenCalledTimes(1));
  expect(rpc).toHaveBeenCalledWith("begin_google_referral_intent", { _referral_code: "ABCD2345" });
  expect(oauth).toHaveBeenCalledWith("google", expect.objectContaining({ redirect_uri: `${window.location.origin}/auth-redirect` }));
});

it("silently keeps OAuth working when invitation minting is disabled during rollout", async () => {
  open("/auth?mode=signup&ref=abcd2345");
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: /הרשמה עם Google/ }));
  await waitFor(() => expect(oauth).toHaveBeenCalledTimes(1));
  expect(rpc).toHaveBeenCalledWith("begin_google_referral_intent", { _referral_code: "ABCD2345" });
  expect(info).not.toHaveBeenCalled();
});
it("starts ordinary Google sign-in without a feature or mint request", async () => {
  open("/auth?mode=login&ref=ABCD2345");
  fireEvent.click(screen.getByRole("button", { name: /התחברו עם Google/ }));
  await waitFor(() => expect(oauth).toHaveBeenCalledTimes(1));
  expect(rpc).not.toHaveBeenCalled();
});

it("keeps the privacy notice and consent visible before both signup routes", () => {
  open("/auth?mode=signup");
  const notice = document.getElementById("signup-notice")!;
  expect(notice).toBeVisible();
  expect(notice).toHaveTextContent("פנו לבעל השליטה במאגר בכתובת privacy@relexlm.com.");
  for (const phrase of ["אין חובה חוקית", "בלי פרטי האימות לא ניתן לפתוח חשבון", "האימות והאירוח", "Google", "לעיין", "תיקון"]) {
    expect(notice).toHaveTextContent(phrase);
  }
  expect(screen.getByRole("link", { name: "privacy@relexlm.com" })).toHaveAttribute("href", "mailto:privacy@relexlm.com");
  expect(screen.getByRole("link", { name: "תנאי השימוש" })).toHaveAttribute("href", "/terms");
  expect(screen.getByRole("link", { name: "מדיניות הפרטיות" })).toHaveAttribute("href", "/privacy");
  const check = screen.getByRole("checkbox");
  expect(notice.compareDocumentPosition(check) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  for (const name of ["הרשמה באימייל", "הרשמה עם Google"]) {
    const button = screen.getByRole("button", { name });
    expect(check.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
});

it("retains the typed address when toggling the form and helps find missing consent", () => {
  open("/auth?mode=signup");
  const mail = screen.getByRole("button", { name: "הרשמה באימייל" });
  expect(mail).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(mail);
  expect(mail).toHaveAttribute("aria-expanded", "true");
  const checkbox = screen.getByRole("checkbox");
  expect(checkbox).not.toBeChecked();
  fireEvent.change(screen.getByLabelText("אימייל"), { target: { value: "draft@example.invalid" } });
  fireEvent.click(mail);
  fireEvent.click(mail);
  expect(screen.getByLabelText("אימייל")).toHaveValue("draft@example.invalid");
  fireEvent.click(screen.getByRole("button", { name: /יש לאשר את התנאים למעלה/ }));
  expect(checkbox).toHaveFocus();
  expect(checkbox).not.toBeChecked();
  fireEvent.click(checkbox);
  expect(screen.queryByRole("button", { name: /יש לאשר את התנאים למעלה/ })).toBeNull();
  expect(signUp).not.toHaveBeenCalled();
  expect(oauth).not.toHaveBeenCalled();
});

it("consent can be revoked after revealing email", () => {
  open("/auth?mode=signup");
  const checkbox = screen.getByRole("checkbox");
  fireEvent.click(checkbox);
  fireEvent.click(screen.getByRole("button", { name: "הרשמה באימייל" }));
  fireEvent.click(checkbox);
  expect(screen.getByRole("button", { name: "יצירת חשבון בחינם" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "הרשמה עם Google" }));
  expect(oauth).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toBeVisible();
  fireEvent.click(checkbox);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(oauth).not.toHaveBeenCalled();
  expect(signUp).not.toHaveBeenCalled();
});
