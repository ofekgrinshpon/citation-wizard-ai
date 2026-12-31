import { trackGrowth } from "@/lib/growth";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ArrowDown, ArrowLeft, Copy, Quote } from "lucide-react";
import { Link } from "react-router-dom";
import { copyHomeCitationDemo } from "./homeCitationDemoClipboard";

const sample = "ע״א 6821/93 פס׳ 3 לפסק דינו של השופט ברק.";
const docket = "ע״א 6821/93";
const parties = "בנק המזרחי המאוחד בע״מ נ׳ מגדל כפר שיתופי";
const locator = ", פ״ד מט(4) 221, פס׳ 3 לפסק דינו של הנשיא ברק (1995).";

export function HomeCitationDemo({ signupPath }: { signupPath?: string }) {
  const headingId = useId();
  const fieldId = useId();
  const hintId = useId();
  const statusId = useId();
  const [revealed, setRevealed] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const citationRef = useRef<HTMLParagraphElement>(null);

  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Only move the page if the newly revealed action is outside the viewport.
    if (revealed) resultRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [revealed]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCopyStatus("");
    setRevealed(!revealed);
    if (!revealed) trackGrowth("demo_view");
  }

  async function copyCitation() {
    try {
      const format = await copyHomeCitationDemo(docket, parties, locator);
      setCopyStatus(format === "rich" ? "האזכור הועתק עם עיצוב" : "האזכור הועתק כטקסט בלבד");
    } catch {
      citationRef.current?.focus();
      setCopyStatus("אפשר לסמן את האזכור ולהעתיק ידנית.");
    }
  }

  return (
    <section id="citation-demo" aria-labelledby={headingId} dir="rtl"
      className="relative isolate w-full min-w-0 max-w-lg text-start">
      <div aria-hidden="true" className="absolute inset-1 -z-10 -rotate-3 rounded-2xl border border-primary/25 bg-accent shadow-sm sm:-rotate-[4deg]" />
      <div className="relative rounded-2xl border border-slate-200 bg-white p-4 shadow-[0_14px_48px_-18px_rgba(20,68,98,0.25)] sm:p-8">
        <div className="flex items-center gap-2.5">
          <Quote aria-hidden="true" className="size-6 shrink-0 fill-primary text-primary" />
          <h2 id={headingId} className="font-sans text-xl font-bold text-slate-900 sm:text-2xl">נסו אזכור מהיר</h2>
        </div>
        <p id={hintId} className="mt-1 text-sm text-slate-600">דוגמה מוכנה, ללא הרשמה</p>
        <form onSubmit={submit} className="mt-4 sm:mt-6">
          <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 focus-within:ring-2 focus-within:ring-primary">
            <label htmlFor={fieldId} className="block text-sm font-medium text-slate-600">פרטי המקור לדוגמה</label>
            <textarea id={fieldId} value={sample} rows={2} readOnly inputMode="none"
              aria-describedby={hintId}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }}
              className="mt-1 block w-full resize-none [field-sizing:content] bg-transparent font-sans text-base leading-6 text-slate-900 outline-none sm:text-lg sm:leading-7" />
          </div>
          <button type="submit" aria-controls={statusId} aria-expanded={revealed}
            className="mt-3 flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-primary font-sans font-bold text-accent-foreground transition-colors hover:bg-primary/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-foreground">
            {revealed ? "הסתרת האזכור לדוגמה" : "הצגת האזכור לדוגמה"}
            <ArrowDown className={revealed ? "size-4 rotate-180" : "size-4"} aria-hidden="true" />
          </button>
        </form>
        <div id={statusId} aria-live="polite">
          {revealed && (
            <div ref={resultRef} className="mt-3 scroll-mb-8 scroll-mt-20">
              <div className="rounded-xl bg-primary/[0.07] px-4 pb-2 pt-3">
                <p className="mb-1 text-sm font-semibold text-accent-foreground">האזכור לדוגמה</p>
                <p ref={citationRef} tabIndex={-1} className="break-words text-base leading-relaxed text-slate-900">
                  {docket} <strong>{parties}</strong>{locator}
                </p>
                <div className="flex flex-wrap items-center gap-x-3">
                  <button type="button" onClick={copyCitation}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-md font-sans text-sm font-bold text-accent-foreground hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-foreground">
                    <Copy aria-hidden="true" className="size-4" /> העתקת האזכור
                  </button>
                  <p role="status" className="text-sm leading-relaxed text-slate-700">{copyStatus}</p>
                </div>
              </div>
              {signupPath && (
                <Link to={signupPath} className="mt-3 flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-accent-foreground px-3 py-2 font-bold text-primary-foreground hover:brightness-90">
                  להרשמה וניסיון עם מקור משלי
                  <ArrowLeft className="size-4" aria-hidden="true" />
                </Link>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
