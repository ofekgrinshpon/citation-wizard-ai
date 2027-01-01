import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import Landing from "@/pages/Landing";
import { CITATION_UNIT_DISCLOSURE } from "@/lib/citationOffers";

const state = vi.hoisted(() => ({ office: false, signedIn: false, checkout: false as boolean | null }));
vi.mock("@/hooks/useOffice", () => ({ useOffice: () => ({ isOfficeAddin: state.office }) }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: state.signedIn ? { id: "member" } : null, loading: false }) }));
vi.mock("@/hooks/useCitationPasses", () => ({ useCitationCheckoutReady: () => state.checkout }));
vi.mock("@/components/ContactSection", () => ({ ContactSection: () => <form /> }));
vi.mock("@/components/GrowthChoice", () => ({ GrowthChoice: () => <p>measurement choice</p> }));

function Destination() {
  const { pathname, search } = useLocation();
  return <p>{pathname + search}</p>;
}

function openLanding() {
  render(
    <MemoryRouter initialEntries={["/?utm_source=whatsapp&utm_medium=social"]}>
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="*" element={<Destination />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  state.office = state.signedIn = state.checkout = false;
});

describe("landing quick citation", () => {
  it("offers a direct signup, discloses the free allowance and leaves measurement optional", () => {
    openLanding();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("יש לכם מספר הליך?");
    expect(screen.getByText("5 אזכורים ראשונים בחינם בהרשמה")).toBeVisible();
    expect(screen.getByText("measurement choice")).toBeVisible();
    expect(screen.queryByText(/אזכורים כבר נוצרו/)).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "לנסות עם מקור משלי" }));
    expect(screen.getByText("/auth?mode=signup")).toBeVisible();
  });

  it("keeps the example local and leads from its result to a clean signup", () => {
    openLanding();
    const box = within(screen.getByRole("region", { name: "נסו אזכור מהיר" }));
    expect(box.getByText(/דוגמה מוכנה, ללא הרשמה/)).toBeVisible();
    expect(box.queryByRole("link")).toBeNull();
    const reveal = box.getByRole("button", { name: "הצגת האזכור לדוגמה" });
    fireEvent.click(reveal);
    expect(box.getByRole("button", { name: "העתקת האזכור" })).toBeVisible();
    expect(box.getByRole("link")).toHaveAttribute("href", "/auth?mode=signup");
    fireEvent.click(reveal);
    expect(box.queryByRole("link")).toBeNull();
    fireEvent.keyDown(box.getByRole("textbox"), { key: "Enter" });
    fireEvent.click(box.getByRole("link"));
    expect(screen.getByText("/auth?mode=signup")).toBeVisible();
  });

  it("keeps the sign-in labels while waiting for checkout, without an unavailable message", () => {
    state.checkout = null;
    openLanding();
    const buttons = screen.getAllByRole("button", { name: "כניסה לרכישה" });
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute("aria-busy", "true");
      expect(button).not.toHaveAttribute("aria-describedby");
    }
    expect(screen.queryByText(/לא ניתן להתחיל רכישה/)).toBeNull();
  });

  it("keeps login separate even when checkout is unavailable", () => {
    openLanding();
    const buttons = screen.getAllByRole("button", { name: "כניסה לרכישה" });
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(/לא ניתן להתחיל רכישה כרגע/);
    }
    fireEvent.click(screen.getByRole("link", { name: "התחברות" }));
    expect(screen.getByText("/auth?mode=login")).toBeVisible();
  });

  it("uses the existing sign-in route if offers are open", () => {
    state.checkout = true;
    openLanding();
    fireEvent.click(screen.getAllByRole("button", { name: "כניסה לרכישה" })[0]);
    expect(screen.getByText("/auth?mode=login")).toBeVisible();
  });

  it("keeps Word information consistent and supports RTL keyboard navigation", () => {
    openLanding();
    expect(screen.queryByText(/בהכנה להשקה/)).toBeNull();
    expect(screen.getByText(CITATION_UNIT_DISCLOSURE)).toBeVisible();
    const tabs = screen.getAllByRole("tab");
    fireEvent.keyDown(tabs[0], { key: "ArrowLeft" });
    expect(tabs[1]).toHaveFocus();
    expect(screen.getByRole("tabpanel", { name: /הערות שוליים/ })).toHaveTextContent("המסמך המקורי נשאר ללא שינוי");
    fireEvent.keyDown(tabs[1], { key: "End" });
    expect(tabs[2]).toHaveFocus();
    fireEvent.keyDown(tabs[2], { key: "ArrowRight" });
    expect(tabs[1]).toHaveFocus();
    fireEvent.keyDown(tabs[1], { key: "Home" });
    expect(tabs[0]).toHaveFocus();
  });

  it("does not show the measurement prompt in Office", () => {
    state.office = true;
    openLanding();
    expect(screen.queryByText("measurement choice")).toBeNull();
  });

  it.each([false, true])("redirects existing members to the app, Office=%s", office => {
    state.signedIn = true;
    state.office = office;
    openLanding();
    expect(screen.getByText(office ? "/app?addin=1" : "/app")).toBeVisible();
  });
});
