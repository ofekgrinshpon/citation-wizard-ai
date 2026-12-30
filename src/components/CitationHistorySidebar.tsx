import { useState, useEffect } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import { normalizeHebrewNumberRanges } from "@/lib/hebrewNumberRange";
import { citationHistoryHtml } from "@/lib/citationHistoryMarkup";
import { FormattedCitation } from "./FormattedCitation";
import { citationToPlain, copyCitationRich } from "@/lib/citationRichText";
import { lineDirection } from "@/lib/textDirection";

interface CitationRecord {
  id: string;
  citation_request_id?: string | null;
  raw_input: string;
  formatted_output: string;
  source_type: string | null;
  is_verified: boolean | null;
  created_at: string;
}

interface Props {
  projectId: string | null;
  refreshKey?: number;
  onReviewGroup?: (groupId: string) => void;
}

const SOURCE_LABELS: Record<string, string> = {
  caselaw: "פסיקה",
  legislation_primary: "חקיקה ראשית",
  legislation_secondary: "חקיקה משנית",
  book: "ספר",
  article: "מאמר",
  treaty: "אמנה",
  bill: "הצעת חוק",
  regulations: "תקנות",
};

const GROUP_PREFIX = "quick-group:";
const GROUP_ID = /^quick-group:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i;
const isGroup = (entry: CitationRecord) => entry.citation_request_id?.startsWith(GROUP_PREFIX) === true;

export function CitationHistorySidebar(props: Props) {
  const { user } = useAuth();
  // Reset both the previous results and the search field before a new scope
  // can paint, even if the new history request fails or returns out of order.
  const scope = JSON.stringify([user?.id, props.projectId, !props.projectId && !!props.onReviewGroup]);
  return <ScopedHistory key={scope} {...props} ownerId={user?.id} />;
}

function ScopedHistory({ ownerId, projectId, refreshKey, onReviewGroup }: Props & { ownerId?: string }) {
  const [citations, setCitations] = useState<CitationRecord[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const groupsOnly = projectId === null && !!onReviewGroup;

  useEffect(() => {
    if (!ownerId || (!projectId && !groupsOnly)) return;

    let current = true;
    const fetchCitations = async () => {
      setLoading(true);
      setFailed(false);
      try {
        const query = supabase
          .from("citation_history")
          .select("id, raw_input, formatted_output, source_type, is_verified, created_at, citation_request_id")
          .eq("user_id", ownerId);
        const scoped = groupsOnly
          ? query.is("project_id", null).eq("source_type", "אזכור מהיר מרובה")
          : query.eq("project_id", projectId);
        const { data, error } = await scoped.order("created_at", { ascending: false }).limit(50);
        if (!current) return;
        if (error) throw error;
        setCitations(data ?? []);
      } catch {
        if (!current) return;
        setCitations([]);
        setFailed(true);
      } finally {
        if (current) setLoading(false);
      }
    };

    void fetchCitations();
    return () => { current = false; };
  }, [ownerId, projectId, refreshKey, groupsOnly]);

  const filtered = search.trim()
    ? citations.filter(
        (c) =>
          c.raw_input.includes(search) ||
          c.formatted_output.includes(search)
      )
    : citations;

  /** Extract only the citation line, stripping rules, warnings, labels.
   *  Applies Rule 1.10 normalization so cached rows render correctly. */
  const extractCitationOnly = (text: string) => {
    const normalized = normalizeHebrewNumberRanges(text);
    const lines = normalized.split("\n").map(l => l.trim()).filter(Boolean);
    const citationLines = lines.filter(line =>
      !line.startsWith("📐") &&
      !line.startsWith("⚠️") &&
      !line.startsWith("🏷️") &&
      !line.startsWith("✓") &&
      !/^שלב \d/.test(line) &&
      !/^העוזר המשפטי/.test(line) &&
      !/^מכיוון ש/.test(line) &&
      !/^הנוסחה ל/.test(line)
    );
    return citationLines.length > 0 ? citationLines[citationLines.length - 1] : normalized;
  };

  // Both the display and HTML clipboard accept only generated emphasis tags.
  // Stored text (including HTML-looking source titles) stays literal.
  const markdownToHtml = citationHistoryHtml;

  /** Strip markdown for plain text fallback */
  const stripMarkdown = (text: string) =>
    text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/\*(.+?)\*/g, "$1").replace(/_(.+?)_/g, "$1");

  const handleCopy = async (entry: CitationRecord) => {
    try {
      if (isGroup(entry)) {
        await copyCitationRich(entry.formatted_output);
        toast.success("הועתק ללוח");
        return;
      }
      const citation = extractCitationOnly(entry.formatted_output);
      const html = `<div dir="rtl" style="font-family: David, 'Times New Roman', serif;">${markdownToHtml(citation)}</div>`;
      const plain = stripMarkdown(citation);
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([plain], { type: "text/plain" }),
        }),
      ]);
      toast.success("הועתק ללוח");
    } catch {
      toast.error("שגיאה בהעתקה");
    }
  };

  const formatTime = (iso: string) => {
    const d = new Date(iso);
    return d.toLocaleDateString("he-IL", { day: "numeric", month: "short" });
  };

  return (
    <div
      className="w-72 shrink-0 border-l border-border bg-sidebar-background flex flex-col self-stretch"
      style={{ direction: "rtl" }}
    >
      <div className="px-3 py-3 border-b border-border">
        <h3 className="text-sm font-semibold text-sidebar-foreground mb-2">
          היסטוריית אזכורים
        </h3>
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="חיפוש..."
          className="h-8 text-xs bg-surface border-border"
        />
      </div>

      {/* Radix wraps content in a table-display div that grows to the longest
          line; force block layout so citations wrap inside the sidebar. */}
      <ScrollArea className="flex-1 [&>[data-radix-scroll-area-viewport]>div]:!block">
        {loading ? (
          <div className="p-4 text-center text-xs text-muted-foreground">
            טוען...
          </div>
        ) : failed ? (
          <p role="alert" className="p-4 text-center text-xs text-destructive">טעינת ההיסטוריה נכשלה.</p>
        ) : filtered.length === 0 ? (
          <div className="p-4 text-center text-xs text-muted-foreground">
            {search ? "לא נמצאו תוצאות" : "אין אזכורים עדיין"}
          </div>
        ) : (
          <div className="p-2 space-y-1.5">
            {filtered.map((c) => {
              const groupId = GROUP_ID.exec(c.citation_request_id ?? "")?.[1];
              return (
                <div key={c.id}>
                  <button
                    type="button"
                    onClick={() => handleCopy(c)}
                    className="w-full text-right p-2.5 rounded-lg hover:bg-sidebar-accent transition-colors group cursor-pointer"
                    title={`${isGroup(c) ? citationToPlain(c.formatted_output) : stripMarkdown(extractCitationOnly(c.formatted_output))}\n\nלחץ להעתקה`}
                  >
                    <div className="flex items-center gap-1.5 mb-1">
                      {c.source_type && (
                        <Badge
                          variant="secondary"
                          className="text-[10px] px-1.5 py-0 h-4 font-normal"
                        >
                          {SOURCE_LABELS[c.source_type] || c.source_type}
                        </Badge>
                      )}
                      {c.is_verified && (
                        <span className="text-[10px] text-secondary">✓</span>
                      )}
                      <span className="text-[10px] text-muted-foreground mr-auto">
                        {formatTime(c.created_at)}
                      </span>
                    </div>
                    {isGroup(c) ? (
                      <p dir={lineDirection(c.formatted_output)} className="text-xs text-sidebar-foreground leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] text-start">
                        <FormattedCitation text={c.formatted_output} />
                      </p>
                    ) : (
                      <p dir={lineDirection(extractCitationOnly(c.formatted_output))}
                        className="text-xs text-sidebar-foreground leading-relaxed line-clamp-4 [overflow-wrap:anywhere] text-start"
                        dangerouslySetInnerHTML={{ __html: markdownToHtml(extractCitationOnly(c.formatted_output)) }}
                      />
                    )}
                    <p className="text-[10px] text-muted-foreground mt-1 line-clamp-1 opacity-0 group-hover:opacity-100 transition-opacity">
                      📋 העתק
                    </p>
                  </button>
                  {groupId && onReviewGroup && (
                    <button
                      type="button"
                      className="mx-2 mb-1 rounded-md px-2 py-1.5 text-xs font-medium text-accent-foreground hover:bg-sidebar-accent"
                      onClick={() => onReviewGroup(groupId)}
                    >
                      פתיחת הקבוצה
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}
