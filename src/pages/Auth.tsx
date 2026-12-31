import { GrowthChoice } from "@/components/GrowthChoice";
import { trackGrowth } from "@/lib/growth";
import { useState, useEffect, useRef } from "react";
import { clearGoogleReferralIntent, clearStoredReferralCode, isGoogleReferralEnabled, normalizeGoogleReferralCode, prepareGoogleReferralIntent, readGoogleReferralIntent } from "@/lib/googleReferralIntent";
import { useAuth } from "@/hooks/useAuth";
import { useNavigate, useSearchParams, Navigate } from "react-router-dom";
import { useOffice } from "@/hooks/useOffice";
import { ReLexLogo } from "@/components/ReLexLogo";
import { GeometricBackground } from "@/components/GeometricBackground";
import { signInWithOfficeDialog } from "@/lib/officeAuth";
import { isCanonicalHost, PUBLIC_SITE_URL, shouldRedirectOAuthToCanonicalHost } from "@/lib/publicUrl";
import { lovable } from "@/integrations/lovable/index";
import { toast } from "sonner";
import { Mail, ChevronDown } from "lucide-react";
import "./SignupNotice.css";
import { LEGAL_VERSION } from "@/content/legal/version";

const Auth = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const isLogin = searchParams.get("mode") !== "signup";
  const [verificationEmail, setVerificationEmail] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [rememberMe, setRememberMe] = useState(false);
  const [acceptedLegal, setAcceptedLegal] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  const [noticeError, setNoticeError] = useState(false);
  const consent = useRef<HTMLInputElement>(null);
  const explainConsent = () => {
    setNoticeError(true);
    consent.current?.focus();
  };
  const [loading, setLoading] = useState(false);
  const { signIn, signUp, user, loading: authLoading } = useAuth();
  const { isOfficeAddin } = useOffice();
  const navigate = useNavigate();

  // Capture ?ref= once (and persist across the OAuth round-trip via sessionStorage).
  useEffect(() => {
    const refFromUrl = searchParams.get("ref");
    if (refFromUrl && refFromUrl.length >= 4 && refFromUrl.length <= 16) {
      try { sessionStorage.setItem("relex_ref_code", refFromUrl.toUpperCase()); } catch { /* ignore */ }
    }
  }, [searchParams]);
  let refCode: string | null = null;
  try { refCode = sessionStorage.getItem("relex_ref_code"); } catch { /* Storage may be blocked. */ }
  // The invitation notice must appear on the first render, before storage is set by the effect.
  const referralInUrl = searchParams.get("ref");
  const visibleReferralCode = referralInUrl && referralInUrl.length >= 4 && referralInUrl.length <= 16
    ? referralInUrl.toUpperCase()
    : refCode;
  const explicitGoogleReferral = normalizeGoogleReferralCode(referralInUrl);
  const [googleReferralCodeEnabled, setGoogleReferralCodeEnabled] = useState<string | null>(null);
  const googleReferralProbe = useRef<{ code: string; promise: Promise<boolean> } | null>(null);
  useEffect(() => {
    if (isLogin || isOfficeAddin || !explicitGoogleReferral) return;
    let active = true;
    const promise = isGoogleReferralEnabled();
    googleReferralProbe.current = { code: explicitGoogleReferral, promise };
    void promise.then(enabled => {
      if (active) setGoogleReferralCodeEnabled(enabled ? explicitGoogleReferral : null);
    });
    return () => { active = false; };
  }, [isLogin, isOfficeAddin, explicitGoogleReferral]);
  const googleReferralEnabled = !isOfficeAddin && googleReferralCodeEnabled === explicitGoogleReferral && !!explicitGoogleReferral;

  const oauthInFlight = useRef(false);
  const oauthPageActive = useRef(false);
  useEffect(() => {
    oauthPageActive.current = true;
    return () => { oauthPageActive.current = false; };
  }, []);
  const [oauthStarting, setOAuthStarting] = useState(false);
  const prepareReferralForOAuth = async (code: string) => {
    // The mint request itself always checks availability server-side; do not
    // wait for the read-only copy probe or race it to decide whether to mint.
    const prepared = await prepareGoogleReferralIntent(code);
    const probe = googleReferralProbe.current;
    if (!prepared && probe?.code === code && await probe.promise && oauthPageActive.current) {
      toast.info("לא ניתן היה להכין את שיוך ההזמנה. הרשמה דרך Google תמשיך, אבל ייתכן שלא תזכה בבונוס.");
    }
  };

  // The landing page may have been scrolled down to the demo or pricing.
  useEffect(() => {
    if (!authLoading && !user && window.scrollY !== 0) window.scrollTo(0, 0);
  }, [authLoading, user, isLogin, verificationEmail]);

  const changeMode = (login: boolean) => {
    setPassword("");
    setAcceptedLegal(false);
    setVerificationEmail(null);
    setEmailOpen(!login && !!verificationEmail);
    setNoticeError(false);
    const next = new URLSearchParams(searchParams);
    next.set("mode", login ? "login" : "signup");
    next.delete("oauth");
    setSearchParams(next, { replace: true });
  };

  // Auto-trigger Google OAuth when arriving from a preview-host redirect (?oauth=google).
  useEffect(() => {
    if (searchParams.get("oauth") !== "google") return;
    if (!isCanonicalHost()) return;
    if (user || oauthInFlight.current) return;
    oauthInFlight.current = true;
    setOAuthStarting(true);
    // Strip the trigger from the URL so a refresh doesn't re-fire it.
    const cleaned = new URLSearchParams(searchParams);
    cleaned.delete("oauth");
    window.history.replaceState({}, "", `${window.location.pathname}${cleaned.toString() ? `?${cleaned}` : ""}`);
    // Consent was ticked on the originating host; carry it into this host's session.
    if (searchParams.get("mode") === "signup") {
      try { sessionStorage.setItem("relex_legal_accepted", LEGAL_VERSION); } catch { /* ignore */ }
    }
    (async () => {
      try {
        const code = searchParams.get("mode") === "signup" ? explicitGoogleReferral : null;
        if (code) await prepareReferralForOAuth(code);
        else clearGoogleReferralIntent();
        if (!oauthPageActive.current) { clearGoogleReferralIntent(); return; }
        if (!isLogin) trackGrowth("signup_start", { method: "google" });
        const result = await lovable.auth.signInWithOAuth("google", {
          redirect_uri: `${window.location.origin}/auth-redirect`,
          extraParams: { prompt: "select_account" },
        });
        if (!isLogin) trackGrowth(result.error ? "signup_error" : "signup_sent", { method: "google" });
        if (result.error) {
          clearGoogleReferralIntent();
          console.error("[ReLex] Google OAuth error:", result.error);
          toast.error("שגיאה בהתחברות עם Google");
        }
      } catch (err: any) {
        clearGoogleReferralIntent();
        if (!isLogin) trackGrowth("signup_error", { method: "google" });
        console.error("[ReLex] Google OAuth exception:", err);
        toast.error("שגיאה בהתחברות עם Google");
      } finally {
        oauthInFlight.current = false;
        setOAuthStarting(false);
      }
    })();
  }, [searchParams, user, isLogin, explicitGoogleReferral]);

  useEffect(() => {
    if (user && !readGoogleReferralIntent()) clearStoredReferralCode();
  }, [user?.id]);

  if (authLoading) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (user) {
    if (!isOfficeAddin && user.app_metadata?.provider === "google" && readGoogleReferralIntent()) {
      return <Navigate to="/auth-redirect" replace />;
    }
    const addinParam = isOfficeAddin ? "?addin=1" : "";
    // Don't wait for role resolution — always route to /app
    // Admins can navigate to /admin manually; this prevents heavy dashboard from blocking login
    return <Navigate to={`/app${addinParam}`} replace />;
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (oauthInFlight.current || loading) return;
    setLoading(true);
    try {
      if (isLogin) {
        const { error } = await signIn(email, password);
        if (error) throw error;
        clearGoogleReferralIntent();
        clearStoredReferralCode();
        toast.success("התחברת בהצלחה!");
        const target = isOfficeAddin ? "/app?addin=1" : "/app";
        navigate(target, { replace: true });
      } else {
        if (!acceptedLegal) {
          explainConsent();
          return;
        }
        trackGrowth("signup_start", { method: "email" });
        const { error } = await signUp(email, password, fullName, visibleReferralCode || undefined, true);
        if (error) throw error;
        setPassword("");
        trackGrowth("signup_sent", { method: "email" });
        setVerificationEmail(email);
        clearGoogleReferralIntent();
        clearStoredReferralCode();
      }
    } catch (err: any) {
      if (!isLogin) trackGrowth("signup_error", { method: "email" });
      toast.error(err.message || "שגיאה בהתחברות");
    } finally {
      setLoading(false);
    }
  };

  if (!isLogin && verificationEmail) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-background p-4" dir="rtl">
        <div className="w-full max-w-md space-y-4 rounded-xl border border-border bg-card p-6 text-center shadow-sm">
          <div className="flex justify-center"><ReLexLogo size={48} /></div>
          <div role="status" className="space-y-2">
            <h1 className="text-lg font-bold">בדקו את האימייל להשלמת ההרשמה</h1>
            <p className="text-sm">כדי לאמת את החשבון, פתחו את הקישור בהודעה שנשלחה אל
              {" "}<bdi dir="ltr" className="break-all">{verificationEmail}</bdi>.
            </p>
            <p className="text-sm text-muted-foreground">ההודעה לא הגיעה? בדקו בתיקיית הספאם. אם כבר יש לכם חשבון, עברו להתחברות.</p>
          </div>
          <button type="button" onClick={() => changeMode(true)}
            className="w-full rounded-xl bg-primary py-3 text-sm font-semibold text-primary-foreground">
            כבר אימתתם? עברו להתחברות
          </button>
          <button type="button" onClick={() => { setEmail(verificationEmail); changeMode(false); }}
            className="text-sm text-primary underline">הרשמה עם כתובת אחרת</button>
        </div>
      </main>
    );
  }

  const emailForm = (
    <form id="auth-email-form" onSubmit={handleSubmit} className="space-y-3.5">
      {!isLogin && (
        <div>
          <label htmlFor="auth-name" className="block text-xs font-medium text-foreground mb-1">שם מלא (לא חובה)</label>
          <input
            id="auth-name"
            autoComplete="name"
            type="text"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            className="w-full bg-background border border-border rounded-lg px-3 py-2.5 text-foreground text-sm focus:border-primary/50 focus:ring-1 focus:ring-primary/20 transition-all"
            placeholder="שם מלא"
          />
        </div>
      )}
      <div>
        <label htmlFor="auth-email" className="block text-xs font-medium text-foreground mb-1">אימייל</label>
        <input
          id="auth-email"
          autoComplete="email"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          className="w-full bg-background border border-border rounded-lg px-3 py-2.5 text-foreground text-sm focus:border-primary/50 focus:ring-1 focus:ring-primary/20 transition-all"
          placeholder="your@email.com"
          dir="ltr"
        />
      </div>
      <div>
        <label htmlFor="auth-password" className="block text-xs font-medium text-foreground mb-1">
          סיסמה{!isLogin && " (לפחות 6 תווים)"}
        </label>
        <input
          id="auth-password"
          autoComplete={isLogin ? "current-password" : "new-password"}
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          minLength={6}
          className="w-full bg-background border border-border rounded-lg px-3 py-2.5 text-foreground text-sm focus:border-primary/50 focus:ring-1 focus:ring-primary/20 transition-all"
          placeholder="••••••••"
          dir="ltr"
        />
      </div>
      {isLogin && (
        <div className="flex items-center justify-between">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={rememberMe}
              onChange={(e) => setRememberMe(e.target.checked)}
              className="w-3.5 h-3.5 rounded border-border text-primary focus:ring-primary/20"
            />
            <span className="text-xs text-muted-foreground">זכור אותי</span>
          </label>
          <button
            type="button"
            onClick={() => navigate("/reset-password")}
            className="text-xs text-primary hover:underline"
          >
            שכחתי סיסמה
          </button>
        </div>
      )}
      {!isLogin && !acceptedLegal && (
        <button type="button" onClick={explainConsent} className="block w-full text-center text-sm text-primary underline">
          כדי להירשם, יש לאשר את התנאים למעלה
        </button>
      )}
      <button
        type="submit"
        disabled={loading || oauthStarting || (!isLogin && !acceptedLegal)}
        className="w-full py-3 rounded-xl font-semibold text-sm text-primary-foreground transition-all disabled:opacity-50"
        style={{ background: "var(--gradient-primary)" }}
      >
        {loading ? "מעבד..." : isLogin ? "התחבר/י" : "יצירת חשבון בחינם"}
      </button>
    </form>
  );
  const divider = (
    <div className="relative my-4">
      <div className="absolute inset-0 flex items-center"><div className="w-full border-t border-border" /></div>
      <div className="relative flex justify-center text-xs"><span className="bg-card px-2 text-muted-foreground">או</span></div>
    </div>
  );

  return (
    <div className={`min-h-screen bg-background flex flex-col items-center justify-center px-4 relative ${isLogin ? "" : "rl-signup"}`} style={{ direction: "rtl" }}>
      <GeometricBackground />
      <div className="w-full max-w-md space-y-4 relative z-10">
        <div className="text-center mb-6">
          <div className="mb-3 flex justify-center"><ReLexLogo size={isLogin ? 48 : 52} /></div>
          {isLogin ? <p className="text-muted-foreground text-sm">התחברות</p> : <>
            <h1>הרשמה ל־ReLex</h1>
            <p className="rl-benefit">5 אזכורים ראשונים בחינם, ללא מנוי</p>
          </>}
        </div>

        {visibleReferralCode && !isLogin && (
          <div className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-foreground text-center">
            🎁 הגעת דרך קישור הזמנה (<span className="font-mono">{visibleReferralCode}</span>). {googleReferralEnabled
              ? "כדי לקבל את בונוס ההזמנה, אפשר להירשם עם אימייל וסיסמה או עם Google."
              : "כדי לקבל את בונוס ההזמנה, יש להירשם עם אימייל וסיסמה, לא דרך Google."}
          </div>
        )}

        <div className="bg-card border border-border rounded-xl p-6 shadow-sm">
          {!isLogin && (
            <>
              <div id="signup-notice" className="rl-notice">
                <p>כדי לפתוח חשבון ולאמת כניסה, ייתכן שנשתף פרטים עם ספקי האימות והאירוח. בהרשמה עם Google נקבל פרטי פרופיל לזיהוי.</p>
                <p>אין חובה חוקית למסור פרטים. בלי פרטי האימות לא ניתן לפתוח חשבון.</p>
                <p>זכותכם לעיין במידע ולבקש תיקון. פנו לבעל השליטה במאגר בכתובת{" "}
                  <a href="mailto:privacy@relexlm.com" dir="ltr">privacy@relexlm.com</a>.
                </p>
              </div>
              <label className={`rl-consent${noticeError ? " rl-invalid" : ""}`}>
                <input type="checkbox" required ref={consent} form="auth-email-form" checked={acceptedLegal}
                  aria-invalid={noticeError || undefined}
                  aria-describedby={noticeError ? "signup-notice auth-consent-hint" : "signup-notice"}
                  onInvalid={() => setNoticeError(true)}
                  onChange={e => {
                    setAcceptedLegal(e.target.checked);
                    setNoticeError(false);
                  }} />
                <span>קראתי והסכמתי ל<a href="/terms" target="_blank" rel="noopener noreferrer">תנאי השימוש</a>{" "}
                  ול<a href="/privacy" target="_blank" rel="noopener noreferrer">מדיניות הפרטיות</a></span>
              </label>
              {noticeError && <p id="auth-consent-hint" role="alert">כדי להירשם יש לאשר את התנאים ואת מדיניות הפרטיות.</p>}
            </>
          )}
          {isLogin && emailForm}
          {isLogin && divider}
          <button
            type="button"
            disabled={oauthStarting || loading}
            aria-describedby={!isLogin && noticeError ? "auth-consent-hint" : undefined}
            onClick={async () => {
              if (oauthInFlight.current) return;
              if (!isLogin && !acceptedLegal) {
                explainConsent();
                return;
              }
              if (!isLogin) {
                // Consent survives the OAuth round-trip; stamped on /auth-redirect.
                try { sessionStorage.setItem("relex_legal_accepted", LEGAL_VERSION); } catch { /* ignore */ }
              }
              if (isOfficeAddin) {
                try {
                  await signInWithOfficeDialog();
                  toast.success("התחברת בהצלחה!");
                } catch (err: any) {
                  toast.error(err.message || "שגיאה בהתחברות עם Google");
                }
              } else {
                oauthInFlight.current = true;
                setOAuthStarting(true);
                try {
                  // Force OAuth to start from the canonical ReLex domain so users
                  // never see the oauth.lovable.app broker flash on preview hosts.
                  if (shouldRedirectOAuthToCanonicalHost()) {
                    const params = new URLSearchParams();
                    params.set("mode", isLogin ? "login" : "signup");
                    if (!isLogin && explicitGoogleReferral) params.set("ref", explicitGoogleReferral);
                    params.set("oauth", "google");
                    window.location.replace(`${PUBLIC_SITE_URL}/auth?${params.toString()}`);
                    return;
                  }
                  if (!isLogin && explicitGoogleReferral) await prepareReferralForOAuth(explicitGoogleReferral);
                  else clearGoogleReferralIntent();
                  if (!oauthPageActive.current) { clearGoogleReferralIntent(); return; }
                  if (!isLogin) trackGrowth("signup_start", { method: "google" });
                  const result = await lovable.auth.signInWithOAuth("google", {
                    redirect_uri: `${window.location.origin}/auth-redirect`,
                    extraParams: { prompt: "select_account" },
                  });
                  if (!isLogin) trackGrowth(result.error ? "signup_error" : "signup_sent", { method: "google" });
                  if (result.error) {
                    clearGoogleReferralIntent();
                    console.error("[ReLex] Google OAuth error:", result.error);
                    toast.error("שגיאה בהתחברות עם Google");
                  }
                } catch (err: any) {
                  clearGoogleReferralIntent();
                  if (!isLogin) trackGrowth("signup_error", { method: "google" });
                  console.error("[ReLex] Google OAuth exception:", err);
                  toast.error("שגיאה בהתחברות עם Google");
                } finally {
                  oauthInFlight.current = false;
                  setOAuthStarting(false);
                }
              }
            }}
            className={isLogin ? "w-full py-2.5 rounded-xl font-semibold text-sm border border-border hover:bg-muted transition-all flex items-center justify-center gap-2" : "rl-google"}
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24"><path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" fill="#4285F4"/><path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/><path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/><path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/></svg>
            <span>{isLogin ? "התחברו עם Google" : "הרשמה עם Google"}</span>
          </button>
          {!isLogin && <>
            <button type="button" aria-expanded={emailOpen} aria-controls="signup-email-panel"
              className="rl-email" disabled={oauthStarting || loading}
              onClick={() => {
                if (!emailOpen) trackGrowth("signup_start", { method: "email" });
                setEmailOpen(open => !open);
              }}>
              <Mail size={18} aria-hidden="true" />
              <span>הרשמה באימייל</span>
              <ChevronDown size={16} aria-hidden="true" />
            </button>
            <div hidden={!emailOpen} id="signup-email-panel">{emailOpen && emailForm}</div>
          </>}

          <div className="mt-3 text-center">
            <button type="button" disabled={loading || oauthStarting} onClick={() => changeMode(!isLogin)} className="text-xs text-primary hover:underline">
              {isLogin ? "אין לך חשבון? הירשמ/י" : <>יש לך חשבון? <strong>להתחברות</strong></>}
            </button>
          </div>
        </div>

        <div className="text-center">
          <button
            onClick={() => navigate("/")}
            className="text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            ← חזרה לעמוד הראשי
          </button>
        </div>
        {!isOfficeAddin && <GrowthChoice />}
      </div>
    </div>
  );
};

export default Auth;
