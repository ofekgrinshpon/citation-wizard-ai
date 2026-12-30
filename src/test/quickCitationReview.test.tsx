import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { QuickCitationReview, type QuickCitationReviewProps } from "@/components/QuickCitationReview";
import { QUICK_MAX_LENGTH, QUICK_MAX_PARTS, splitQuickInput } from "../../supabase/functions/_shared/quickSplit";

const laws = "חוק־יסוד: כבוד האדם וחירותו; חוק העונשין";
const eu = "Regulation (EU) 2016/679 (GDPR)";
const propsFor = (raw: string = laws): QuickCitationReviewProps => ({
  raw, parts: splitQuickInput(raw), combined: "", busy: false,
  onConfirm: vi.fn(), onChange: vi.fn(), onCopy: vi.fn(), onRetry: vi.fn(),
  onCancel: vi.fn(), onRefresh: vi.fn(),
});

function ControlledReview(props: QuickCitationReviewProps) {
  const [parts, update] = useState(props.parts);
  return <QuickCitationReview {...props} parts={parts} onChange={next => {
    props.onChange(next);
    update(next);
  }} />;
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const generateTwo = "צור 2 אזכורים (עד 2 יחידות)";

describe("QuickCitationReview", () => {
  it("shows every source and the approved maximum before any work", () => {
    const props = propsFor();
    render(<QuickCitationReview {...props} />);
    expect(screen.getByRole("heading")).toHaveTextContent("זוהו 2 מקורות");
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("חוק־יסוד: כבוד האדם וחירותו");
    expect(rows[1]).toHaveTextContent("חוק העונשין");
    expect(props.onConfirm).not.toHaveBeenCalled();
    fireEvent.click(button(generateTwo));
    expect(props.onConfirm).toHaveBeenCalledOnce();
    expect(props.onConfirm).toHaveBeenCalledWith();
    expect(screen.queryByRole("button", { name: /AI/ })).not.toBeInTheDocument();
  });

  it("cancels or requests a suggestion without confirming or rewriting the original", () => {
    const props = { ...propsFor(), onSuggest: vi.fn() };
    render(<QuickCitationReview {...props} />);
    fireEvent.click(button(/AI/));
    expect(props.onSuggest).toHaveBeenCalledOnce();
    fireEvent.click(button("ביטול"));
    expect(props.onCancel).toHaveBeenCalledOnce();
    expect(props.onConfirm).not.toHaveBeenCalled();
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("rejoins exact separators, then splits at the selected occurrence and re-quotes", () => {
    const raw = "חוק העונשין; חוק העונשין;\r\nחוק המכר";
    const props = propsFor(raw);
    render(<ControlledReview {...props} />);
    fireEvent.click(button("עריכת הפיצול"));
    fireEvent.click(button("איחוד עם פריט 3"));
    expect(props.onChange).toHaveBeenLastCalledWith([
      { kind: "source", text: "חוק העונשין" },
      { kind: "source", text: "חוק העונשין;\r\nחוק המכר" },
    ]);
    expect(button(generateTwo)).toBeEnabled();
    const select = screen.getByRole("combobox", { name: /פיצול פריט 2/ });
    const option = within(select).getByRole("option", { name: /\. חוק המכר$/ }) as HTMLOptionElement;
    fireEvent.change(select, { target: { value: option.value } });
    expect(props.onChange).toHaveBeenLastCalledWith(props.parts);
    expect(button("צור 3 אזכורים (עד 3 יחידות)")).toBeEnabled();
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it("does not bill unknowns automatically, and upgrades only an explicit approval", () => {
    const props = propsFor("מקור לא ברור; מילה נוספת");
    expect(props.parts[0].kind).toBe("unknown");
    render(<ControlledReview {...props} />);
    expect(button("שמירה ללא חיוב")).toBeEnabled();
    fireEvent.click(button("עריכת הפיצול"));
    fireEvent.click(button("סמן כמקור עצמאי"));
    expect(button("צור אזכור אחד (עד יחידה אחת)")).toBeEnabled();
    expect(props.onConfirm).not.toHaveBeenCalled();
    fireEvent.click(button("שחזור החלוקה המקורית"));
    expect(button("שמירה ללא חיוב")).toBeEnabled();
  });

  it("offers no manual cut inside quotes or parentheses", () => {
    const props = propsFor('כהן "כותרת; חוק העונשין" (תיקון; סעיף 3) (2020); חוק המכר');
    render(<QuickCitationReview {...props} />);
    fireEvent.click(button("עריכת הפיצול"));
    const select = screen.getByRole("combobox", { name: /פיצול פריט 1/ });
    const options = within(select).getAllByRole("option");
    expect(options.some(o => /\. (?:חוק העונשין|סעיף 3)/.test(o.textContent || ""))).toBe(false);
  });

  it("keeps the original detached referral with no bill and no new generation", () => {
    const props = propsFor("לעיל ה״ש 3");
    const { rerender } = render(<QuickCitationReview {...props} />);
    fireEvent.click(button("שמירה ללא חיוב"));
    expect(props.onConfirm).toHaveBeenCalledOnce();
    const combined = "לעיל ה״ש 3 [חסר הקשר להפניה]";
    rerender(<QuickCitationReview {...props} combined={combined} results={[
      { status: "unresolved", output: combined, charged: 0 },
    ]} />);
    expect(screen.getByLabelText("הפלט המלא")).toHaveTextContent(combined);
    expect(screen.getByText("חסר הקשר להפניה · ללא חיוב")).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: /נסה שוב|צור אזכור/})).toBeNull();
  });

  it.each([`${eu}\nשם בס׳ 5(1).`, `שם בס׳ 5(1).\n${eu}`, `לעיל ה״ש 3; ${eu}`])(
    "quotes only the full GDPR and locks short references in %s", raw => {
      render(<QuickCitationReview {...propsFor(raw)} />);
      expect(button("צור אזכור אחד (עד יחידה אחת)")).toBeEnabled();
      expect(screen.getByText(eu)).toHaveAttribute("dir", "auto");
      fireEvent.click(button("עריכת הפיצול"));
      expect(screen.queryByRole("button", { name: /איחוד|סמן כמקור/ })).not.toBeInTheDocument();
      expect(screen.getAllByRole("combobox")).toHaveLength(1);
    }
  );

  it("does not submit a truncated or reclassified plan, and locks controls while busy", () => {
    const props = propsFor();
    const { rerender } = render(<QuickCitationReview {...props} parts={props.parts.slice(1)} />);
    expect(screen.getByRole("alert")).toHaveTextContent(laws);
    expect(button(/צור אזכור/)).toBeDisabled();
    rerender(<QuickCitationReview {...props} busy />);
    expect(button(generateTwo)).toBeDisabled();
    expect(button("ביטול")).toBeDisabled();
    expect(button("עריכת הפיצול")).toBeDisabled();
  });

  it("keeps an oversized draft visible without offering a charge", () => {
    const raw = Array.from({ length: QUICK_MAX_PARTS + 1 }, (_, i) => `חוק לדוגמה ${i + 1}`).join("; ");
    const props = propsFor(raw);
    const { rerender } = render(<QuickCitationReview {...props} />);
    expect(screen.getByRole("alert")).toHaveTextContent(`עד ${QUICK_MAX_PARTS} פריטים`);
    expect(screen.getAllByRole("listitem")).toHaveLength(QUICK_MAX_PARTS + 1);
    expect(button(/צור/)).toBeDisabled();
    const long = propsFor("GDPR " + "a".repeat(QUICK_MAX_LENGTH));
    rerender(<QuickCitationReview {...long} />);
    expect(screen.getByRole("alert")).toHaveTextContent("תווים");
    expect(button(/צור/)).toBeDisabled();
    expect(button("ביטול")).toBeEnabled();
  });

  it("displays one styled, safe result and charges one for partial success; retries only failed index", () => {
    const props = propsFor();
    const combined = "**חוק־יסוד**: כבוד האדם וחירותו; [לא הושלם] חוק העונשין <script>alert(1)</script>";
    const { container } = render(<QuickCitationReview {...props} combined={combined}
      results={[{ status: "success", output: "**חוק־יסוד**: כבוד האדם וחירותו", charged: 1 },
        { status: "failed", output: "חוק העונשין", charged: 0 }]} />);
    const output = screen.getByLabelText("הפלט המלא");
    expect(output.textContent).toBe(combined.replace(/\*\*/g, ""));
    expect(output.querySelector("strong")).toHaveTextContent("חוק־יסוד");
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByRole("heading")).toHaveTextContent("נוצר אזכור אחד מתוך 2");
    expect(screen.getByText("נוכתה יחידה אחת")).toBeInTheDocument();
    fireEvent.click(button("העתק את כל הפלט"));
    expect(props.onCopy).toHaveBeenCalledOnce();
    expect(screen.getAllByRole("button", { name: /נסה שוב/ })).toHaveLength(1);
    fireEvent.click(button(/נסה שוב את פריט 2/));
    expect(props.onRetry).toHaveBeenCalledWith(1);
    expect(screen.queryByRole("button", { name: /צור |עריכת הפיצול/ })).not.toBeInTheDocument();
  });

  it("keeps a linked pinpoint visible without adding an extra unit or retry", () => {
    const props = propsFor(`${eu}\nשם בס׳ 5(1).`);
    render(<QuickCitationReview {...props} combined={`${eu}; שם בס׳ 5(1).`}
      results={[{ status: "success", output: eu, charged: 1 },
        { status: "linked", output: "שם בס׳ 5(1).", charged: 0 }]} />);
    expect(screen.getByText("נוכתה יחידה אחת")).toBeInTheDocument();
    expect(screen.getByLabelText("הפלט המלא")).toHaveTextContent(`${eu}; שם בס׳ 5(1).`);
    expect(screen.queryByRole("button", { name: /נסה שוב/ })).not.toBeInTheDocument();
  });

  it("shows actual charges separately from holds and allows copying a complete marked snapshot", () => {
    const props = propsFor();
    const combined = "חוק־יסוד; חוק העונשין [ממתין לבירור]";
    render(<QuickCitationReview {...props} reserved={1} combined={combined} results={[
      { status: "success", output: "חוק־יסוד", charged: 1 },
      { status: "pending", output: "חוק העונשין [ממתין לבירור]", charged: 0 },
    ]}/>);
    expect(screen.getByText("נוכתה יחידה אחת")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("יחידה אחת שמורה עד לבירור");
    fireEvent.click(button("העתק את הפלט כולל סימוני ההמתנה"));
    expect(props.onCopy).toHaveBeenCalledOnce();
    expect(props.onRetry).not.toHaveBeenCalled();
  });

  it("allows retry only for a confirmed failure when another position is on hold", () => {
    const props = propsFor();
    const combined = "חוק־יסוד [לא הושלם]; חוק העונשין [ממתין לבירור]";
    render(<QuickCitationReview {...props} reserved={1} combined={combined} results={[
      { status: "failed", output: "חוק־יסוד [לא הושלם]", charged: 0 },
      { status: "pending", output: "חוק העונשין [ממתין לבירור]", charged: 0 },
    ]}/>);
    const retries=screen.getAllByRole("button", { name: /נסה שוב/ });
    expect(retries).toHaveLength(1);
    fireEvent.click(retries[0]);
    expect(props.onRetry).toHaveBeenCalledWith(0);
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it("can check status without re-dispatching on pending or incomplete receipts", () => {
    const props = propsFor();
    const { rerender } = render(<QuickCitationReview {...props} results={[]} combined="חוק העונשין" />);
    expect(button("העתק את כל הפלט")).toBeDisabled();
    expect(screen.queryByLabelText("הפלט המלא")).toBeNull();
    rerender(<QuickCitationReview {...props} results={[
      { status: "success", output: "חוק־יסוד", charged: 1 }, { status: "pending", output: "", charged: 0 },
    ]} />);
    expect(screen.queryByText("נוכתה יחידה אחת")).not.toBeInTheDocument();
    fireEvent.click(button("בדיקת מצב"));
    expect(props.onRefresh).toHaveBeenCalledOnce();
    expect(props.onConfirm).not.toHaveBeenCalled();
    expect(props.onRetry).not.toHaveBeenCalled();
  });
});
