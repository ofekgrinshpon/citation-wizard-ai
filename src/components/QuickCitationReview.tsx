import { useState } from "react";
import { CheckCircle2, Copy, ListChecks, Loader2, Merge, RefreshCw, Scissors, Sparkles } from "lucide-react";
import { FormattedCitation } from "@/components/FormattedCitation";
import { Button } from "@/components/ui/button";
import { lineDirection } from "@/lib/textDirection";
import { classifyQuickPart, QUICK_MAX_LENGTH, QUICK_MAX_PARTS, quickCutPoints, splitQuickInput, validateQuickParts, type QuickPart } from "../../supabase/functions/_shared/quickSplit";

export interface QuickReviewResult {
  status: "pending" | "success" | "failed" | "unresolved" | "linked";
  output: string;
  charged: number;
}

export interface QuickCitationReviewProps {
  raw: string;
  parts: QuickPart[];
  onChange: (parts: QuickPart[]) => void;
  onCancel: () => void;
  onConfirm: () => void;
  onRetry: (index: number) => void;
  onRefresh: () => void;
  onSuggest?: () => void;
  busy: boolean;
  error?: string;
  results?: QuickReviewResult[];
  reserved?: number;
  onCopy: () => void;
  combined: string;
}

const kindLabel = {
  source: "מקור",
  ibid: "הפניית ״שם״ · ללא חיוב",
  supra: "הפניית ״לעיל״ · ללא חיוב",
  unknown: "קטע שלא זוהה · ללא חיוב",
};

const statusLabel = {
  success: "נוצר אזכור",
  failed: "האזכור לא הושלם · ללא חיוב",
  linked: "הפניה מקושרת · ללא חיוב",
  pending: "ממתין לתוצאה",
  unresolved: "נשמר ללא עיבוד · ללא חיוב",
};

function chargeLabel(count: number) {
  return count === 0 ? "ללא חיוב" : count === 1 ? "נוכתה יחידה אחת" : `נוכו ${count} יחידות`;
}

function confirmLabel(count: number) {
  if (!count) return "שמירה ללא חיוב";
  return count === 1 ? "צור אזכור אחד (עד יחידה אחת)" : `צור ${count} אזכורים (עד ${count} יחידות)`;
}

function isReference(part: QuickPart) {
  return part.kind === "ibid" || part.kind === "supra";
}

// Find parts in sequence: the same phrase may appear more than once, and
// merging must restore the exact separator the user supplied, including CRLF.
function mergedText(raw: string, parts: QuickPart[], index: number) {
  let end = 0;
  let start = 0;
  for (let i = 0; i <= index + 1; i++) {
    const at = raw.indexOf(parts[i].text, end);
    if (at === -1) return "";
    if (i === index) start = at;
    end = at + parts[i].text.length;
  }
  return raw.slice(start, end);
}

function EditBoundaries({ raw, parts, onChange, busy }: Pick<QuickCitationReviewProps, "raw" | "parts" | "onChange" | "busy">) {
  const [issue, setIssue] = useState("");
  const replace = (index: number, count: number, texts: string[]) => {
    const next = parts.slice();
    next.splice(index, count, ...texts.map(text => ({ text, kind: classifyQuickPart(text) })));
    if (!validateQuickParts(raw, next)) {
      setIssue("אי אפשר לפצל או לאחד בנקודה הזאת. יש לוודא שכל מקור והפניה מופיעים בשלמותם.");
      return;
    }
    setIssue("");
    onChange(next);
  };

  return (
    <fieldset disabled={busy} className="min-w-0">
      <legend className="sr-only">עריכת גבולות המקורות</legend>
      <ol className="divide-y divide-border">
        {parts.map((part, index) => {
          const { text, kind } = part;
          const next = parts[index + 1];
          const cuts = isReference(part) ? [] : quickCutPoints(text);
          return (
            <li key={index} className="space-y-2 py-3">
              <p className="text-xs font-medium text-muted-foreground">{index + 1}. {kindLabel[kind]}</p>
              <p dir="auto" className="whitespace-pre-wrap text-start leading-relaxed">{text}</p>
              <div className="flex flex-wrap items-center gap-2">
                {kind === "unknown" && classifyQuickPart(text) === "source" && (
                  <Button type="button" size="sm" variant="outline" onClick={() => replace(index, 1, [text])}>
                    סמן כמקור עצמאי
                  </Button>
                )}
                {cuts.length > 0 && (
                  <select className="h-9 max-w-full rounded-md border border-input bg-card px-2 text-sm"
                    aria-label={`פיצול פריט ${index + 1} לפני המילים`} value=""
                    onChange={e => {
                      const cut = cuts[Number(e.target.value)];
                      if (cut) replace(index, 1, [text.slice(0, cut.start), text.slice(cut.end)]);
                    }}>
                    <option value="" disabled>פיצול לפני…</option>
                    {cuts.map((cut, i) => {
                      const offset = cut.end;
                      return <option key={offset} value={i}>{i + 1}. {text.slice(offset, offset + 34)}{offset + 34 < text.length && "…"}</option>;
                    })}
                  </select>
                )}
                {next && !isReference(part) && !isReference(next) && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => replace(index, 2, [mergedText(raw, parts, index)])}>
                    <Merge aria-hidden />איחוד עם פריט {index + 2}
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      <Button type="button" size="sm" variant="link" onClick={() => {
        setIssue("");
        onChange(splitQuickInput(raw));
      }}>
        שחזור החלוקה המקורית
      </Button>
      {issue && <p role="alert" className="text-destructive">{issue}</p>}
    </fieldset>
  );
}

export function QuickCitationReview({
  raw, parts, onChange, onCancel, onConfirm, onRetry, onRefresh, onSuggest, busy, error, results, onCopy, combined, reserved,
}: QuickCitationReviewProps) {
  const [editing, setEditing] = useState(false);
  const count = parts.filter(p => p.kind === "source").length;
  const limitIssue = raw.length > QUICK_MAX_LENGTH
    ? `אפשר לשלוח עד ${QUICK_MAX_LENGTH.toLocaleString("he-IL")} תווים בבקשה אחת. חזור לקלט ושלח אותו בכמה חלקים.`
    : parts.length > QUICK_MAX_PARTS
      ? `אפשר לשלוח עד ${QUICK_MAX_PARTS} פריטים בבקשה אחת. חזור לקלט ושלח אותו בכמה חלקים.`
      : "";
  const valid = !limitIssue && parts.length > 0 && validateQuickParts(raw, parts);
  const editable = !limitIssue && parts.some(p => !isReference(p));
  const complete = results && parts.length > 0 && parts.length === results.length && parts.every((_, i) => results[i]);
  const pending = results && (!complete || results.some(r => r.status === "pending"));
  const pendingReceipt = pending && complete && reserved !== undefined && !!combined.trim() &&
    results.every(r => r.output.trim()) && results.map(r => r.output).join("; ") === combined;
  const charged = complete ? results.reduce((n, item) => n + item.charged, 0) : 0;
  const success = complete ? results.filter(r => r.status === "success").length : 0;
  const detected = count === 0 ? "לא זוהו מקורות עצמאיים" : count === 1 ? "זוהה מקור אחד" : `זוהו ${count} מקורות`;
  const summary = count === 0 ? "הפריטים נשמרו"
    : count === 1 ? (success ? "נוצר אזכור אחד" : "האזכור לא הושלם")
    : success === 1 ? `נוצר אזכור אחד מתוך ${count}` : `הושלמו ${success} מתוך ${count} אזכורים`;

  return (
    <section aria-label="בדיקת המקורות" dir="rtl" aria-busy={busy}
      className="chat-bubble-assistant my-3 min-w-0 space-y-3 p-4 text-sm text-card-foreground [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 aria-live="polite" className="flex items-center gap-2 text-base font-semibold">
          {busy ? <Loader2 aria-hidden className="size-5 animate-spin text-primary" />
            : <ListChecks aria-hidden className="size-5 text-primary" />}
          {!results ? detected : pending ? "ממתינים להשלמת הבקשה" : summary}
        </h3>
        {results && (!pending || pendingReceipt) && (
          <span className="rounded-full bg-muted px-3 py-1 text-xs">
            {pending ? (charged ? chargeLabel(charged) : "טרם נוכו יחידות") : chargeLabel(charged)}
          </span>
        )}
        {!results && editable && (
          <Button type="button" variant="ghost" size="sm" disabled={busy} aria-pressed={editing}
            onClick={() => setEditing(!editing)}>
            <Scissors aria-hidden />{editing ? "סיום העריכה" : "עריכת הפיצול"}
          </Button>
        )}
      </div>

      {!results && (
        <p className="text-muted-foreground">
          {count > 0 && "לפני האישור, ודא שכל מקור מופיע בנפרד. יחידה תנוכה רק על אזכור שהושלם. "}
          {parts.some(isReference) && "הפניות קצרות יישמרו ללא חיוב ויקושרו רק כשהמקור ברור. "}
          {parts.some(p => p.kind === "unknown") && "קטעים שלא זוהו יישמרו כלשונם ללא חיוב. אפשר לסמן אותם כמקורות בעריכת הפיצול."}
        </p>
      )}
      {results && complete && combined && (
        <div role="group" aria-label="הפלט המלא" className="whitespace-pre-wrap rounded-lg border border-border bg-surface p-3 text-start leading-7"
          dir={lineDirection(combined)}>
          <FormattedCitation text={combined} />
        </div>
      )}
      {!results && editing && editable ? (
        <EditBoundaries {...{raw, parts, onChange, busy}} />
      ) : (
        <ol className="divide-y divide-border">
          {parts.map((part, index) => {
            const result = results?.[index];
            const label = result?.status === "unresolved" && isReference(part)
              ? "חסר הקשר להפניה · ללא חיוב"
              : result ? statusLabel[result.status] : results ? statusLabel.pending : kindLabel[part.kind];
            return (
              <li key={index} className="flex items-start gap-3 py-2.5">
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-medium text-accent-foreground">{index + 1}</span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    {result?.status === "success" && <CheckCircle2 aria-hidden className="size-4 text-success" />}
                    <span className={result?.status === "failed" ? "text-destructive" : ""}>{label}</span>
                  </div>
                  <p dir="auto" className="whitespace-pre-wrap text-start leading-relaxed">{part.text}</p>
                  {result?.status === "failed" && part.kind === "source" && (
                    <Button type="button" variant="outline" size="sm" disabled={busy || (pending && !pendingReceipt)} className="h-auto min-h-9 whitespace-normal" onClick={() => onRetry(index)}>
                      <RefreshCw aria-hidden />נסה שוב את פריט {index + 1} (עד יחידה אחת)
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {!results && !valid && (
        <div role="alert" className="space-y-1">
          <p className="text-destructive">{limitIssue || "הפיצול אינו תקין. חזור לקלט המקורי ובדוק את החלוקה."}</p>
          {!limitIssue && <p className="whitespace-pre-wrap" dir="auto">{raw}</p>}
        </div>
      )}
      {pending && (
        <p role="status" className="text-muted-foreground">
          {pendingReceipt && !!reserved && (reserved === 1 ? "יחידה אחת שמורה עד לבירור. " : `${reserved} יחידות שמורות עד לבירור. `)}
          אפשר לבדוק את המצב בלי לשלוח את המקורות שוב.
        </p>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        {results ? (
          <>
            {pending && <Button type="button" variant="outline" disabled={busy} onClick={() => onRefresh()}><RefreshCw aria-hidden />בדיקת מצב</Button>}
            <Button type="button" disabled={busy || (pending && !pendingReceipt) || !combined.trim()} onClick={() => onCopy()}>
              <Copy aria-hidden />{pendingReceipt ? "העתק את הפלט כולל סימוני ההמתנה" : "העתק את כל הפלט"}
            </Button>
          </>
        ) : (
          <>
            <Button type="button" className="h-auto min-h-10 whitespace-normal" disabled={busy || !valid} onClick={() => onConfirm()}>
              {confirmLabel(count)}
            </Button>
            {onSuggest && !limitIssue && <Button type="button" variant="outline" disabled={busy} onClick={() => onSuggest()}>
              <Sparkles aria-hidden />הצע פיצול בעזרת AI
            </Button>}
          </>
        )}
        <Button type="button" variant="ghost" disabled={busy} onClick={() => onCancel()}>{results ? "סגירה" : "ביטול"}</Button>
      </div>
    </section>
  );
}
