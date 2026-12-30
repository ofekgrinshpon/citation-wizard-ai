import { FormattedCitation } from "@/components/FormattedCitation";
import { historyCitationMarkup } from "@/lib/citationHistoryMarkup";
import { copyCitationRich } from "@/lib/citationRichText";
import { isGoogleReferralEnabled } from "@/lib/googleReferralIntent";
import { useCitationSourceQuota } from "@/hooks/useCitationSourceQuota";
import { useState, useEffect } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";
import { useCredits } from "@/hooks/useCredits";
import { useAccountProfile } from "@/hooks/useAccountProfile";
import { useCreditLedger, type LedgerRow } from "@/hooks/useCreditLedger";
import { supabase } from "@/integrations/supabase/client";
import type { Tables } from "@/integrations/supabase/types";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { format } from "date-fns";
import { CitationPassAccount, PurchasedCitationPassSummary } from "@/components/CitationPassAccount";
import { useCitationPasses } from "@/hooks/useCitationPasses";
import { sidebarCitationPassLabel } from "@/lib/citationPassHeader";
import { useUsage, WINDOW_LEVEL_LABEL, PERIOD_LEVEL_LABEL } from "@/hooks/useUsage";
import { UsageLimitsInfoDialog } from "@/components/usage/UsageLimitsInfoDialog";
import { TopupOptions } from "@/components/usage/TopupOptions";
import { buildReferralLink } from "@/lib/publicUrl";
import { Copy as CopyIcon, Infinity as InfinityIcon } from "lucide-react";

interface ActivityLog {
  id: string;
  action: string;
  details: Record<string, unknown>;
  created_at: string;
  project_id: string | null;
}

const EVENT_LABEL: Record<string, string> = {
  consume: "שימוש",
  refund: "מכסת שימוש שהוחזרה",
  topup: "טעינת חבילה",
  renewal: "חידוש מסלול",
  admin_adjustment: "התאמה ידנית",
  referral_bonus: "בונוס הזמנה",
  signup_bonus: "בונוס הצטרפות",
};

const PLAN_LABELS_HE: Record<string, string> = {
  basic: "Basic",
  pro_monthly: "Pro חודשי",
  pro_semester: "Pro סמסטריאלי",
  pro_annual: "Pro שנתי",
  admin: "Admin",
};

/** Translate a raw ledger reason (English technical string) into Hebrew for display. */
function formatLedgerReason(raw: string | null): string {
  if (!raw) return "";
  const r = raw.trim();

  const direct: Record<string, string> = {
    "citation-chat": "אזכור אחיד",
    "legacy:incrementCount": "אזכור אחיד",
    "verified-autocomplete": "השלמה אוטומטית מאומתת",
    "batch-footnote": "מחולל הערות שוליים",
    "bibliography": "מחולל ביבליוגרפיה",
    "academic-writing": "כתיבה אקדמית",
    "invalid_input_refusal": "הקלט לא היה ברור דיו",
    "runtime-error": "שגיאה טכנית",
    "citation-chat exception": "שגיאה טכנית באזכור אחיד",
    "manual": "התאמה ידנית",
  };
  if (direct[r]) return direct[r];

  const qa = r.match(/^legal-qa:([a-z_]+)(\+doc)?$/i);
  if (qa) {
    const modes: Record<string, string> = {
      research: "עוזר משפטי – מחקר",
      legal_source_search: "עוזר משפטי – חיפוש מקורות",
      case_summary: "עוזר משפטי – סיכום פסק דין",
      academic_writing: "עוזר משפטי – כתיבה אקדמית",
    };
    const base = modes[qa[1]] ?? `עוזר משפטי – ${qa[1]}`;
    return qa[2] ? `${base} (עם מסמך מצורף)` : base;
  }

  const auto = r.match(/^auto-refund:\s*(.+)$/i);
  if (auto) return `החזר אוטומטי – ${formatLedgerReason(auto[1])}`;

  const plan = r.match(/^plan changed to\s+(\S+)/i);
  if (plan) return `שינוי מסלול ל-${PLAN_LABELS_HE[plan[1]] ?? plan[1]}`;

  if (/[\u0590-\u05FF]/.test(r)) return r;
  return "פעולת מערכת";
}


const Profile = () => {
  const { user, signOut, loading: authLoading } = useAuth();
  const { isAdmin, referralCode } = useCredits();
  const { sourceQuota, quotaError, referralSourcesEnabled, sourceReferralsGranted, refreshQuota } = useCitationSourceQuota(user?.id);
  const [googleReferralEnabled, setGoogleReferralEnabled] = useState(false);
  useEffect(() => {
    if (!referralSourcesEnabled) return;
    let active = true;
    void isGoogleReferralEnabled().then(enabled => { if (active) setGoogleReferralEnabled(enabled); });
    return () => { active = false; };
  }, [referralSourcesEnabled]);
  const {
    status: usage,
    loading: usageLoading,
    error: usageError,
    refresh: retryUsage,
    planMeta: usagePlanMeta,
    windowCountdown,
    planDaysLeft,
  } = useUsage();
  const [usageInfoOpen, setUsageInfoOpen] = useState(false);
  const { rows: ledger, loading: ledgerLoading, error: ledgerError, refresh: retryLedger } = useCreditLedger(50);
  const account = useAccountProfile();
  const passState = useCitationPasses(user?.id);
  const passLabel = passState.error ? null : sidebarCitationPassLabel(passState.passes);
  const showLegacyUsage = passState.resolved && !passState.error && !passLabel;
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const defaultTab = searchParams.get("tab") || "profile";
  const [activities, setActivities] = useState<ActivityLog[]>([]);
  const [citations, setCitations] = useState<Tables<"citation_history">[]>([]);
  const [referralsGranted, setReferralsGranted] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  useEffect(() => {
    if (authLoading) return;
    setActivities([]); setCitations([]); setReferralsGranted(0);
    if (!user) { navigate("/"); return; }
    loadActivity();
    loadCitations();
    loadReferralCount();
  }, [user]);

  const loadActivity = async () => {
    if (!user) return;
    const { data } = await supabase
      .from("activity_logs").select("*").eq("user_id", user.id)
      .order("created_at", { ascending: false }).limit(100);
    setActivities((data as ActivityLog[]) || []);
  };

  const loadCitations = async () => {
    if (!user) return;
    const { data } = await supabase
      .from("citation_history").select("*").eq("user_id", user.id)
      .order("created_at", { ascending: false }).limit(200);
    setCitations(data || []);
  };

  const loadReferralCount = async () => {
    if (!user) return;
    const { count } = await supabase
      .from("profiles").select("id", { count: "exact", head: true })
      .eq("referred_by_user_id", user.id).eq("referral_bonus_granted", true);
    setReferralsGranted(count ?? 0);
  };

  const filteredCitations = citations.filter((c) =>
    !searchQuery || c.raw_input?.includes(searchQuery) || c.formatted_output?.includes(searchQuery)
  );

  const referralLink = buildReferralLink(referralCode);

  const copyReferralLink = async () => {
    if (!referralLink) return;
    await navigator.clipboard.writeText(referralLink);
    toast.success("הקישור הועתק");
  };

  

  if (authLoading || account.loading) {
    return (
      <div className="flex items-center justify-center h-screen" role="status" aria-live="polite" aria-busy="true">
        <span className="sr-only">טוען את פרטי החשבון…</span>
        <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background" style={{ direction: "rtl" }}>
      <header className="flex items-center justify-between px-3 sm:px-4 py-2.5 sm:py-3 border-b border-border bg-card">
        <div className="flex items-center gap-2 sm:gap-3">
          <div className="text-2xl sm:text-3xl">👤</div>
          <h1 className="text-foreground text-base sm:text-lg font-bold">הפרופיל שלי</h1>
        </div>
        <div className="flex gap-1.5 sm:gap-2">
          <button onClick={() => navigate("/app")} className="text-[10px] sm:text-xs text-primary hover:bg-primary/10 px-2 sm:px-2.5 py-1 sm:py-1.5 rounded-lg transition-colors">← חזרה</button>
          <button onClick={async () => { await signOut(); navigate("/"); }} className="text-[10px] sm:text-xs text-destructive hover:bg-destructive/10 px-2 sm:px-2.5 py-1 sm:py-1.5 rounded-lg transition-colors">התנתק</button>
        </div>
      </header>

      <div className="max-w-3xl mx-auto p-3 sm:p-6">
        <Tabs defaultValue={defaultTab} dir="rtl">
          <TabsList className="w-full justify-start mb-4 sm:mb-6 overflow-x-auto no-scrollbar">
            <TabsTrigger value="profile" className="text-xs sm:text-sm">פרטים אישיים</TabsTrigger>
            <TabsTrigger value="account" className="text-xs sm:text-sm">ניהול חשבון</TabsTrigger>
            <TabsTrigger value="referral" className="text-xs sm:text-sm">הזמן חברים</TabsTrigger>
            <TabsTrigger value="history" className="text-xs sm:text-sm">היסטוריית אזכורים</TabsTrigger>
            <TabsTrigger value="activity" className="text-xs sm:text-sm">יומן פעילות</TabsTrigger>
          </TabsList>

          <TabsContent value="profile">
            <form
              className="bg-card border border-border rounded-xl p-6 space-y-4"
              onSubmit={(e) => { e.preventDefault(); void account.save(); }}
              aria-busy={account.saveState === "saving"}
            >
              {account.error && (
                <div role="alert" className="text-sm text-destructive flex items-center gap-3">
                  לא הצלחנו לטעון את פרטי החשבון.
                  <button type="button" onClick={() => account.reload()} className="underline font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded">נסה שוב</button>
                </div>
              )}
              <div>
                <label htmlFor="profile-full-name" className="block text-sm font-medium text-foreground mb-1">שם מלא</label>
                <Input id="profile-full-name" value={account.fullName} onChange={(e) => account.setFullName(e.target.value)} disabled={!!account.error} />
              </div>
              <div>
                <label htmlFor="profile-email" className="block text-sm font-medium text-foreground mb-1">אימייל</label>
                <Input id="profile-email" value={account.email} readOnly aria-readonly="true" dir="ltr" aria-describedby="profile-email-hint" />
                <p id="profile-email-hint" className="text-xs text-muted-foreground mt-1">לא ניתן לשנות את כתובת הדוא״ל מכאן.</p>
              </div>
              <button
                type="submit"
                disabled={account.saveState === "saving" || !!account.error}
                className="px-6 py-2.5 rounded-xl font-semibold text-sm text-primary-foreground disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                style={{ background: "var(--gradient-primary)" }}
              >
                {account.saveState === "saving" ? "שומר…" : account.saveState === "error" ? "נסה לשמור שוב" : "שמור שינויים"}
              </button>
              <div aria-live="polite" role="status" className="text-sm min-h-5">
                {account.saveState === "saved" && <span className="text-primary">השם נשמר.</span>}
              </div>
              {account.saveState === "error" && (
                <p role="alert" className="text-sm text-destructive">השמירה נכשלה. הטקסט שהזנת נשמר — אפשר לנסות שוב.</p>
              )}
            </form>
          </TabsContent>

          <TabsContent value="account">
            <div className="space-y-4">
              {/* Plan card */}
              <div className="bg-card border border-border rounded-xl p-6 space-y-4">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-3">
                    <h3 className="text-foreground font-bold text-base">התוכנית שלי</h3>
                    {passLabel && <Badge>{passLabel}</Badge>}
                    {showLegacyUsage && usage && <Badge variant={usage.isPaid && !usage.isExpired ? "default" : "secondary"}>{usagePlanMeta.label}</Badge>}
                    {showLegacyUsage && usage?.isExpired && <Badge variant="destructive">פג תוקף</Badge>}
                  </div>
                  <button
                    type="button"
                    onClick={() => setUsageInfoOpen(true)}
                    className="text-xs font-semibold text-primary hover:underline"
                  >
                    איך מגבלות השימוש עובדות?
                  </button>
                </div>

                {!passState.resolved ? (
                  <p role="status" className="text-sm text-muted-foreground">בודקים את מצב החבילות…</p>
                ) : passState.error ? (
                  <p role="alert" className="text-sm text-destructive">לא ניתן היה לטעון את מצב החבילות.
                    {" "}<button type="button" className="underline" onClick={() => void passState.refresh()}>בדיקה מחדש</button>
                  </p>
                ) : passLabel ? (
                  <PurchasedCitationPassSummary passes={passState.passes} />
                ) : sourceQuota ? (
                  <div className="space-y-2 text-sm" role="status">
                    {quotaError ? <>
                      <p>לא ניתן היה לטעון את מכסת ההתנסות.</p>
                      <button type="button" className="underline" onClick={() => void refreshQuota()}>בדיקה מחדש</button>
                    </> : sourceQuota.loading ? <p>בודק את מכסת ההתנסות…</p> : <>
                      <p className="font-semibold">נותרו {sourceQuota.remaining} מתוך {sourceQuota.limit} מקורות בחינם</p>
                      <p className="text-muted-foreground">מכסה חד־פעמית משותפת לאזכור מהיר, הערות שוליים ב־Word וביבליוגרפיה. אפשר להמשיך לצפות ולהשתמש בתוצאות שכבר הופקו.</p>
                    </>}
                  </div>
                ) : usageLoading && !usage ? (
                  <p role="status" aria-live="polite" className="text-sm text-muted-foreground">טוען נתוני מכסה…</p>
                ) : usageError || !usage ? (
                  <div role="alert" className="text-sm text-destructive flex items-center gap-3 flex-wrap">
                    לא הצלחנו לטעון את נתוני המסלול והמכסה.
                    <button type="button" onClick={() => retryUsage()} className="underline font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded">נסה שוב</button>
                  </div>
                ) : isAdmin || usage.isAdmin ? (
                  <div className="flex items-center gap-2 text-sm text-foreground">
                    <InfinityIcon className="w-4 h-4 text-primary" />
                    שימוש ללא הגבלה
                  </div>
                ) : (
                  <div className="space-y-5">
                    {/* Current 5-hour window */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-sm">
                        <span className="text-muted-foreground">מכסת שימוש נוכחית</span>
                        <span className="font-semibold text-foreground">
                          {WINDOW_LEVEL_LABEL[usage?.windowLevel ?? "low"]}
                        </span>
                      </div>
                      <div className="w-full bg-muted rounded-full h-2">
                        <div
                          className="h-2 rounded-full transition-all"
                          style={{
                            width: `${Math.min(100, (usage?.windowRatio ?? 0) * 100)}%`,
                            background:
                              (usage?.windowRatio ?? 0) >= 0.85
                                ? "hsl(var(--destructive))"
                                : "var(--gradient-primary)",
                          }}
                        />
                      </div>
                      {windowCountdown && (
                        <p className="text-xs text-muted-foreground">מתחדשת בעוד {windowCountdown}</p>
                      )}
                    </div>

                    {/* Plan period allowance */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-sm">
                        <span className="text-muted-foreground">מכסת התוכנית</span>
                        <span className="font-semibold text-foreground">
                          {PERIOD_LEVEL_LABEL[usage?.periodLevel ?? "low"]}
                        </span>
                      </div>
                      <div className="w-full bg-muted rounded-full h-2">
                        <div
                          className="h-2 rounded-full transition-all"
                          style={{
                            width: `${Math.min(100, (usage?.periodRatio ?? 0) * 100)}%`,
                            background:
                              (usage?.periodRatio ?? 0) >= 0.85
                                ? "hsl(var(--destructive))"
                                : "var(--gradient-primary)",
                          }}
                        />
                      </div>
                      {usage.isExpired ? (
                        <p className="text-xs text-destructive">
                          תוקף המסלול הסתיים{usage.planEndsAt ? ` ב־${format(new Date(usage.planEndsAt), "dd/MM/yyyy")}` : ""}. המסלול אינו מתחדש אוטומטית.
                        </p>
                      ) : usage?.planEndsAt ? (
                        <p className="text-xs text-muted-foreground">
                          התוכנית מסתיימת בעוד {planDaysLeft} ימים ({format(new Date(usage.planEndsAt), "dd/MM/yyyy")})
                        </p>
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          מכסת ההתנסות היא חד־פעמית ואינה מתחדשת.
                        </p>
                      )}
                    </div>

                    {usage?.hasExtraUsage && (
                      <p className="text-xs text-primary">יש בחשבונך תוספת שימוש זמינה.</p>
                    )}
                  </div>
                )}
              </div>

              {/* Plan options */}
              <CitationPassAccount state={passState} />

              {/* Usage add-ons */}
              {showLegacyUsage && !isAdmin && (usage?.canPurchaseTopup ?? false) && (
                <div className="bg-card border border-border rounded-xl p-6 space-y-3">
                  <h4 className="text-sm font-bold text-foreground">תוספת שימוש</h4>
                  <TopupOptions />
                </div>
              )}

              {/* Activity history — no raw balances */}
              <div className="bg-card border border-border rounded-xl p-6">
                <h4 className="text-sm font-bold text-foreground mb-3">היסטוריית שימוש</h4>
                {ledgerLoading ? (
                  <p role="status" aria-live="polite" className="text-xs text-muted-foreground">טוען היסטוריית שימוש…</p>
                ) : ledgerError ? (
                  <div role="alert" className="text-xs text-destructive flex items-center gap-3">
                    לא הצלחנו לטעון את היסטוריית השימוש.
                    <button type="button" onClick={() => retryLedger()} className="underline font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded">נסה שוב</button>
                  </div>
                ) : ledger.length === 0 ? (
                  <p className="text-xs text-muted-foreground text-center py-4">אין פעולות עדיין</p>
                ) : (
                  <div className="space-y-1.5 max-h-80 overflow-y-auto">
                    {ledger.map((row: LedgerRow) => {
                      const isRefund = row.event_type === "refund";
                      return (
                        <div key={row.id} className="flex items-center justify-between gap-3 py-2 border-b border-border/50 text-xs">
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-foreground">{EVENT_LABEL[row.event_type] || row.event_type}</span>
                              {isRefund && <Badge variant="outline" className="text-[10px] px-1 py-0 text-primary border-primary/40">הוחזר למכסה</Badge>}
                            </div>
                            {row.reason && (
                              <div className="text-muted-foreground truncate" title={row.reason}>
                                {formatLedgerReason(row.reason)}
                              </div>
                            )}
                            <div className="text-muted-foreground">{format(new Date(row.created_at), "dd/MM/yyyy HH:mm")}</div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
            <UsageLimitsInfoDialog open={usageInfoOpen} onOpenChange={setUsageInfoOpen} />
          </TabsContent>

          <TabsContent value="referral">
            <div className="bg-card border border-border rounded-xl p-6 space-y-4">
              <div>
                <h3 className="text-foreground font-bold text-base mb-1">הזמן חברים ל-ReLex</h3>
                <p className="text-sm text-muted-foreground">
                  {referralSourcesEnabled
                    ? `כשחבר חדש נרשם דרך הקישור שלך ${googleReferralEnabled ? "עם אימייל וסיסמה או עם Google" : "עם אימייל וסיסמה (לא דרך Google)"} ומשלים אזכור תקין ראשון שנבדק בשרת, כל אחד מכם מקבל 10 מקורות נוספים למכסה החינמית. עיבוד שמתבצע רק בדפדפן אינו מזכה בבונוס.`
                    : "הזמן חברים ל-ReLex, וכשחבר חדש נרשם דרך הקישור שלך עם אימייל וסיסמה (לא דרך Google) ומבצע את הפעולה הראשונה, שניכם מקבלים תוספת שימוש."}
                </p>
              </div>

              <div>
                <label className="block text-xs font-medium text-foreground mb-1">קוד ההזמנה שלך</label>
                <div className="flex items-center gap-2">
                  <code className="flex-1 px-3 py-2 bg-muted rounded-lg font-mono text-sm text-foreground tracking-wider text-center">
                    {referralCode || "—"}
                  </code>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-foreground mb-1">הקישור האישי שלך</label>
                <div className="flex items-center gap-2">
                  <Input value={referralLink} readOnly dir="ltr" className="text-xs" />
                  <button
                    onClick={copyReferralLink}
                    disabled={!referralLink}
                    className="px-3 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-medium flex items-center gap-1 disabled:opacity-50"
                  >
                    <CopyIcon className="w-3.5 h-3.5" /> העתק
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between border-t border-border pt-3">
                <span className="text-sm text-muted-foreground">חברים שהצטרפו וזכו בבונוס</span>
                <span className="font-bold text-primary tabular-nums">{referralSourcesEnabled ? sourceReferralsGranted ?? "—" : referralsGranted}</span>
              </div>
            </div>
          </TabsContent>

          <TabsContent value="history">
            <div className="space-y-4">
              <Link to="/citation-recovery" className="inline-block text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground">
                מצב בקשות אזכור
              </Link>
              <Input value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="חפש באזכורים..." />
              {filteredCitations.length === 0 ? (
                <p className="text-muted-foreground text-sm text-center py-8">אין אזכורים עדיין</p>
              ) : (
                <div className="space-y-2">
                  {filteredCitations.map((c) => (
                    <div key={c.id} className="bg-card border border-border rounded-lg p-3">
                      <div className="text-xs text-muted-foreground mb-1">
                        {format(new Date(c.created_at), "dd/MM/yyyy HH:mm")}
                        {c.source_type && <span className="mr-2 text-primary">• {c.source_type}</span>}
                      </div>
                      {c.citation_request_id?.startsWith("quick-group:") ? <>
                        <p className="text-sm text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]" dir="auto">
                          <FormattedCitation text={c.formatted_output} />
                        </p>
                        <button type="button" className="text-xs text-primary underline" onClick={() =>
                          void copyCitationRich(c.formatted_output).then(() => toast.success("הועתק ללוח")).catch(() => toast.error("שגיאה בהעתקה"))}>
                          העתק את כל הפלט
                        </button>
                      </> : (
                        <p className="text-sm text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]" dir="auto">
                          <FormattedCitation text={historyCitationMarkup(c.formatted_output)} />
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="activity">
            {activities.length === 0 ? (
              <p className="text-muted-foreground text-sm text-center py-8">אין פעילות עדיין</p>
            ) : (
              <div className="space-y-2">
                {activities.map((a) => (
                  <div key={a.id} className="flex items-start gap-3 bg-card border border-border rounded-lg p-3">
                    <div className="w-2 h-2 rounded-full bg-primary mt-2 flex-shrink-0" />
                    <div>
                      <p className="text-sm text-foreground font-medium">{a.action}</p>
                      <p className="text-xs text-muted-foreground">{format(new Date(a.created_at), "dd/MM/yyyy HH:mm")}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
};

export default Profile;
