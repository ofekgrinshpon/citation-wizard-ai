import { useState } from "react";
import { Copy, Check, FileText, Download, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { SourcePackView, type SourcePack } from "@/components/legal-research/SourcePackView";
import { Button } from "@/components/ui/button";
import { ReLexLogo } from "@/components/ReLexLogo";
import { renderAnswerMarkdown } from "@/lib/legalQa/renderAnswerMarkdown";
import { normalizeAnswerForDisplay } from "@/lib/legalQa/footnoteDisplay";
import { normalizeHebrewNumberRanges } from "@/lib/hebrewNumberRange";
import { copyPlainText } from "@/lib/clipboard";
import { researchContent, researchWarnings } from "@/lib/researchPresentation";
import type { MessageRow, ChatFootnote } from "@/lib/researchConversation";

function publicUrl(value?: string | null) {
  return value && /^https?:\/\//i.test(value) ? value : undefined;
}

function displayPack(raw: unknown): SourcePack | null {
  const p = raw as SourcePack | undefined;
  if (!Array.isArray(p?.groups) || !Array.isArray(p?.leads) || !Array.isArray(p?.recommended)) return null;
  if (p.groups.some(g => !Array.isArray(g?.sources) || g.sources.some(s => !s)) || p.leads.some(s => !s)) return null;
  return {
    ...p,
    groups: p.groups.map(g => ({ ...g, sources: g.sources.map(s => ({ ...s, url: publicUrl(s.url) })) })),
    leads: p.leads.map(s => ({ ...s, url: publicUrl(s.url) })),
  };
}

type DocumentCoverage = {
  notice?: string;
  documents?: Array<{
    file_name: string; kind: "pdf" | "docx"; total_units: number | null;
    readable_units: number; reviewed_units: number; unreadable_units: number[]; truncated: boolean;
  }>;
};

function ReviewDetails({ message }: { message: MessageRow }) {
  const { metadata } = message;
  const coverage = metadata?.document_coverage as DocumentCoverage | undefined;
  const academic = metadata?.academic as { kind?: string; revision?: number; words?: number } | undefined;
  const { title, missing } = researchWarnings(message);
  return <>
    {academic?.kind === "paper" && typeof academic.revision === "number" && typeof academic.words === "number" && (
      <p className="mb-2 text-xs font-medium text-muted-foreground">
        עבודה אקדמית · גרסה {academic.revision} · {academic.words.toLocaleString("he-IL")} מילים
      </p>
    )}
    {metadata?.credits_refunded === true && <p className="mb-2 text-xs text-muted-foreground">הקרדיטים הוחזרו לחשבון.</p>}
    {title && (
      <aside className="mb-3 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-sm" role="status">
        <strong>{title}</strong>
        {!!missing.length && <ul className="list-disc pr-4">{missing.map(g => <li key={g}>{g}</li>)}</ul>}
      </aside>
    )}
    {Array.isArray(coverage?.documents) && coverage.documents.length > 0 && (
      <details className="mb-3 rounded-lg border border-border bg-muted/30 p-2 text-xs">
        <summary className="cursor-pointer font-medium">היקף בדיקת המסמכים</summary>
        {coverage.documents.map((doc, i) => (
          <p key={i} className="mt-1 break-words leading-relaxed">
            <bdi>{doc.file_name}</bdi> · {doc.kind === "pdf" ? "עמודים" : "מקטעים"} ·
            {" "}סה״כ {doc.total_units ?? "לא ידוע"} · פוענחו {doc.readable_units} · נבדקו {doc.reviewed_units}
            {doc.truncated && " · חילוץ חלקי"}
            {doc.unreadable_units?.length > 0 && (" · לא פוענחו " + doc.unreadable_units.join(", "))}
          </p>
        ))}
      </details>
    )}
  </>;
}

function footnoteText(fn: ChatFootnote): string {
  if (fn.sources && fn.sources.length > 1) {
    return fn.sources.map((s) => `${s.title}${s.url ? ` ${s.url}` : ""}`).join("; ");
  }
  return `${fn.title}${fn.url ? ` — ${fn.url}` : ""}`;
}

function Footnotes({ footnotes }: { footnotes: ChatFootnote[] }) {
  return (
    <div className="mt-4 border-t border-border pt-3">
      <h4 className="text-xs font-bold text-muted-foreground mb-2">הערות שוליים</h4>
      <ol className="space-y-1.5 text-[13px] text-foreground">
        {footnotes.map((fn) => {
          const items = fn.sources && fn.sources.length > 1 ? fn.sources : [{ title: fn.title, url: fn.url }];
          return (
            <li key={fn.number} className="leading-relaxed">
              <span className="font-medium">{fn.number}.</span>{" "}
              {items.map((s, i) => (
                <span key={i}>
                  {normalizeHebrewNumberRanges(s.title)}
                  {publicUrl(s.url) ? (
                    <>
                      {" "}
                      <a href={publicUrl(s.url)} target="_blank" rel="noreferrer" className="text-primary underline break-all">
                        {s.url}
                      </a>
                    </>
                  ) : null}
                  {i < items.length - 1 ? "; " : ""}
                </span>
              ))}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export function ResearchChatMessage({
  message,
  onOptionClick,
  optionsEnabled = false,
}: {
  message: MessageRow;
  onOptionClick?: (option: string) => void;
  optionsEnabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);

  if (message.role === "user") {
    return (
      <div className="flex justify-start mb-4" dir="rtl">
        <div className="max-w-[85%] rounded-2xl rounded-tr-sm bg-primary text-primary-foreground px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap">
          {message.content}
          {message.attachments?.length ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {message.attachments.map((a, i) => (
                <span key={i} className="inline-flex items-center gap-1 rounded-md bg-primary-foreground/15 px-2 py-0.5 text-[11px]">
                  <FileText className="w-3 h-3" />
                  {a.file_name}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  const footnotes = Array.isArray(message.footnotes) ? message.footnotes : [];
  const options = Array.isArray(message.metadata?.options) ? (message.metadata!.options as string[]) : [];
  const isAnswer = message.kind === "research_answer";
  const content = isAnswer ? researchContent(message) : message.content;
  const pack = displayPack(message.metadata?.source_pack);
  const sourceOnly = message.metadata?.output_mode === "sources" && !!pack;
  const handleWord = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const { downloadResearchWord } = await import("@/lib/researchWord");
      await downloadResearchWord(message);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "לא הצלחנו ליצור מסמך Word.");
    } finally {
      setExporting(false);
    }
  };

  const handleCopy = async () => {
    const parts: string[] = [];
    const { title, missing } = researchWarnings(message);
    if (title) parts.push(title, ...missing, "");
    parts.push(normalizeAnswerForDisplay(content).trim());
    if (footnotes.length) {
      parts.push("", "הערות שוליים:");
      footnotes.forEach((fn) => parts.push(`${fn.number}. ${footnoteText(fn)}`));
    }
    await copyPlainText(parts.join("\n"));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex items-start gap-2.5 mb-5" dir="rtl">
      <div className="w-8 h-8 rounded-full bg-muted flex-shrink-0 flex items-center justify-center">
        <ReLexLogo size={16} showText={false} />
      </div>
      <div className="flex-1 min-w-0">
        <ReviewDetails message={message} />
        <div className="text-sm text-foreground leading-relaxed whitespace-pre-wrap">
          {isAnswer
            ? renderAnswerMarkdown(normalizeAnswerForDisplay(content))
            : content}
        </div>
        {pack && <div className="mt-3"><SourcePackView pack={pack} /></div>}
        {options.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {options.map((o) => (
              <Button
                key={o}
                variant="outline"
                size="sm"
                className="h-auto py-1.5 text-xs rounded-full"
                disabled={!optionsEnabled}
                onClick={() => onOptionClick?.(o)}
              >
                {o}
              </Button>
            ))}
          </div>
        )}
        {footnotes.length > 0 && <Footnotes footnotes={footnotes} />}
        {(isAnswer || message.metadata?.task_kind === "edit" || message.metadata?.task_kind === "draft") &&
          !sourceOnly && !message.metadata?.failed && content.trim() && (
          <div className="mt-2 flex flex-wrap items-center gap-1">
            <Button variant="ghost" size="sm" className="h-7 gap-1 text-xs text-muted-foreground" onClick={handleCopy}>
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? "הועתק" : "העתק"}
            </Button>
            <Button variant="ghost" size="sm" className="h-7 gap-1 text-xs text-muted-foreground"
              onClick={handleWord} disabled={exporting}>
              {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
              הורדה כקובץ Word
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
