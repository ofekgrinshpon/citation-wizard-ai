import { GrowthChoice } from "@/components/GrowthChoice";
import { useRef } from "react";
import { Link, useNavigate, Navigate } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";
import { useCitationCheckoutReady } from "@/hooks/useCitationPasses";
import { useOffice } from "@/hooks/useOffice";
import { ReLexLogo } from "@/components/ReLexLogo";
import { ContactSection } from "@/components/ContactSection";

import { ArrowLeft, Menu, Scale, X } from "lucide-react";
import { HomeCitationDemo } from "@/components/launch/HomeCitationDemo";
import { LaunchPricing } from "@/components/launch/LaunchPricing";
import { HowItWorksTabs } from "@/components/launch/HowItWorksTabs";

const signupPath = "/auth?mode=signup";

const scrollBehavior = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

const Landing = () => {
  const { user, loading: authLoading } = useAuth();
  const checkoutReady = useCitationCheckoutReady(user?.id);
  const { isOfficeAddin } = useOffice();
  const navigate = useNavigate();
  const mobileNavRef = useRef<HTMLDetailsElement>(null);
  const mobileNavToggleRef = useRef<HTMLElement>(null);
  const howRef = useRef<HTMLDivElement>(null);
  const pricingRef = useRef<HTMLDivElement>(null);

  if (authLoading) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (user) {
    // Always route to /app — don't wait for role resolution or route to heavy admin dashboard
    const addinParam = isOfficeAddin ? "?addin=1" : "";
    return <Navigate to={`/app${addinParam}`} replace />;
  }

  const scrollToHow = () => {
    howRef.current?.scrollIntoView({ behavior: scrollBehavior() });
  };

  const scrollToPricing = () => {
    pricingRef.current?.scrollIntoView({ behavior: scrollBehavior() });
  };

  const scrollToTop = () => {
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
  };

  const closeMobileNav = () => {
    if (mobileNavRef.current) mobileNavRef.current.open = false;
  };

  return (
    <div dir="rtl" className="min-h-screen bg-white text-slate-900 [--muted-foreground:215_20%_38%]">
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/95 backdrop-blur">
        <nav aria-label="ניווט ראשי" className="mx-auto flex min-h-16 max-w-6xl items-center gap-3 px-4 sm:px-6 md:min-h-[76px] md:gap-5">
          <button
            onClick={() => { closeMobileNav(); scrollToTop(); }}
            className="flex h-12 w-[108px] shrink-0 items-center overflow-hidden rounded-sm"
            aria-label="ReLex - חזרה לראש העמוד"
          >
            {/* Keep the transparent margins of the original wordmark outside the navigation row. */}
            <ReLexLogo size={62} className="max-w-none translate-x-[34px] -translate-y-2" />
          </button>
          <div className="hidden items-center gap-6 text-[15px] font-medium text-slate-700 md:flex">
            <button onClick={scrollToHow} className="py-3 hover:text-accent-foreground">איך זה עובד</button>
            <button onClick={scrollToPricing} className="py-3 hover:text-accent-foreground">כמה זה עולה</button>
            <Link to="/contact" className="py-3 hover:text-accent-foreground">יצירת קשר</Link>
            <Link to="/about" className="py-3 hover:text-accent-foreground">אודות</Link>
          </div>
          <Link to="/auth?mode=login" className="ms-auto rounded-xl border border-slate-300 px-5 py-2.5 text-sm font-bold leading-6 text-slate-800 transition-colors hover:border-primary hover:text-accent-foreground">
            התחברות
          </Link>

          <details
            ref={mobileNavRef}
            className="group shrink-0 md:hidden"
            onKeyDown={(event) => {
              if (event.key === "Escape" && mobileNavRef.current?.open) {
                closeMobileNav();
                mobileNavToggleRef.current?.focus();
              }
            }}
          >
            <summary
              ref={(element) => { mobileNavToggleRef.current = element; }}
              aria-label="תפריט ניווט"
              className="flex h-11 w-11 cursor-pointer list-none items-center justify-center rounded-lg border border-slate-300 text-slate-800 hover:bg-muted group-open:bg-muted [&::-webkit-details-marker]:hidden"
            >
              <Menu className="h-5 w-5 group-open:hidden" aria-hidden="true" />
              <X className="hidden h-5 w-5 group-open:block" aria-hidden="true" />
            </summary>
            <div className="absolute inset-x-0 top-full max-h-[calc(100dvh-4rem)] overflow-y-auto divide-y divide-border border-b border-border bg-card px-4 py-2 text-right text-base font-semibold text-foreground shadow-lg">
              <a href="#how-it-works" onClick={closeMobileNav} className="flex min-h-14 items-center px-2 hover:bg-muted">איך זה עובד</a>
              <a href="#pricing" onClick={closeMobileNav} className="flex min-h-14 items-center px-2 hover:bg-muted">כמה זה עולה</a>
              <a href="/contact" className="flex min-h-14 items-center px-2 hover:bg-muted">יצירת קשר</a>
              <a href="/about" className="flex min-h-14 items-center px-2 hover:bg-muted">אודות</a>
            </div>
          </details>
        </nav>
      </header>

      <main>
        <section aria-labelledby="landing-heading" className="border-b border-slate-200 bg-[radial-gradient(ellipse_at_18%_40%,hsl(var(--accent)),transparent_62%),linear-gradient(118deg,hsl(var(--background)),white_74%)] px-4 sm:px-6">
          <div className="mx-auto max-w-[1104px] pb-5 pt-5 sm:pt-12 lg:pb-10 lg:pt-20 xl:pt-24">
            <div className="grid items-center justify-items-center gap-5 sm:gap-8 lg:grid-cols-[1.06fr_1fr] lg:gap-14 xl:gap-20">
              <div className="max-w-xl text-center lg:w-full lg:text-start">
                <p className="mb-3 flex items-center justify-center gap-2 text-sm font-semibold text-accent-foreground lg:mb-5 lg:justify-start lg:text-base">
                  <Scale className="size-5" aria-hidden="true" />
                  אזכורים משפטיים
                </p>
                <h1 id="landing-heading" className="text-balance font-sans text-[clamp(1.75rem,8.35vw,3.25rem)] font-bold leading-[1.16] tracking-tight lg:text-[clamp(2.7rem,4.25vw,3.15rem)]">
                  יש לכם מספר הליך?{" "}
                  <span className="block text-primary">בואו נהפוך אותו לאזכור.</span>
                </h1>
                <p className="mx-auto mt-3 max-w-md text-pretty text-base leading-relaxed text-slate-700 sm:text-lg lg:mx-0 lg:mt-5 lg:leading-8">
                  ReLex מנסה לזהות את פסק הדין ולהכין אזכור לפי כללי האזכור האחיד. אפשר להתחיל גם בשם של חוק, ספר או מאמר.
                </p>
                <div className="mx-auto mt-5 flex max-w-xs flex-col items-center gap-2 lg:mx-0 lg:mt-7 lg:w-fit">
                  <Link to={signupPath} className="inline-flex min-h-[52px] w-full items-center justify-center gap-4 rounded-xl bg-[image:var(--gradient-primary)] px-8 py-3 text-[19px] font-bold leading-7 text-primary-foreground shadow-lg shadow-primary/20 transition-shadow hover:shadow-xl focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent-foreground">
                    לנסות עם מקור משלי
                    <ArrowLeft className="size-5" aria-hidden="true" />
                  </Link>
                  <p className="text-sm text-slate-600">5 אזכורים ראשונים בחינם בהרשמה</p>
                </div>
              </div>
              <HomeCitationDemo signupPath={signupPath} />
            </div>
            {!isOfficeAddin && <div className="mt-4 lg:mt-12"><GrowthChoice /></div>}
          </div>
        </section>

        {/* Capabilities Section */}
        <section id="how-it-works" ref={howRef} className="[--primary:var(--accent-foreground)] scroll-mt-20 py-12 sm:py-16 px-4 max-w-6xl mx-auto relative z-10">
          <HowItWorksTabs />

          <p className="text-center text-sm text-muted-foreground mt-6">התוצאות דורשות בדיקה מול המקורות. אין תמיכה בכל סוג מקור או בכל עיצוב Word.</p>

          <div className="mt-6 text-center">
            <button
              onClick={scrollToPricing}
              className="rounded-xl border border-primary px-8 py-3 text-sm font-bold text-primary hover:bg-accent"
            >
              למחירי החבילות
            </button>
          </div>
        </section>

        {/* Pricing Section */}
        <section id="pricing" ref={pricingRef} className="[--primary:204_70%_35%] scroll-mt-20 py-12 sm:py-16 px-4 max-w-6xl mx-auto relative z-10">
          <div className="text-center mb-12 space-y-3">
            <h2 className="text-2xl md:text-3xl font-bold text-foreground">
              חבילות אזכורים
            </h2>
            <p className="text-muted-foreground text-sm md:text-base max-w-2xl mx-auto">
              תשלום חד־פעמי לפי מספר המקורות, ללא הגבלת זמן.
            </p>
          </div>

          <LaunchPricing enabled={checkoutReady} onSignIn={() => navigate('/auth?mode=login')} />
        </section>

        {/* Contact Section */}
        <ContactSection />
      </main>

      <footer className="pb-16 px-4 max-w-6xl mx-auto relative z-10">
        <div className="mt-4 flex flex-wrap items-center justify-center gap-3 text-xs text-muted-foreground">
          <a href="/about" className="hover:text-foreground transition-colors">אודות</a>
          <span>·</span>
          <a href="/contact" className="hover:text-foreground transition-colors">צור קשר</a>
          <span>·</span>
          <a href="/terms" className="hover:text-foreground transition-colors">תנאי שימוש</a>
          <span>·</span>
          <a href="/privacy" className="hover:text-foreground transition-colors">מדיניות פרטיות</a>
          <span>·</span>
          <a href="mailto:support@relexlm.com" className="hover:text-foreground transition-colors" dir="ltr">support@relexlm.com</a>
        </div>

        <p className="text-[10px] text-muted-foreground text-center mt-4">
          © 2026 ReLex. כל הזכויות שמורות.
        </p>
      </footer>

    </div>
  );
};

export default Landing;

