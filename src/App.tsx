import { GrowthObserver } from "@/components/GrowthObserver";
import { claimGoogleReferralIntent, clearGoogleReferralIntent, clearStoredReferralCode, readGoogleReferralIntent } from "@/lib/googleReferralIntent";
import { toast } from "sonner";
import { useEffect, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, MemoryRouter, Route, Routes, Navigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider, useAuth } from "@/hooks/useAuth";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ProjectsProvider } from "@/hooks/useProjects";
import { BibliographyProvider } from "@/hooks/useBibliography";
import { OfficeProvider } from "@/hooks/useOffice";
import Landing from "./pages/Landing.tsx";
import Auth from "./pages/Auth.tsx";
import Index from "./pages/Index.tsx";
import Admin from "./pages/Admin.tsx";
import Profile from "./pages/Profile.tsx";
import CitationRecovery from "./pages/CitationRecovery.tsx";
import NotFound from "./pages/NotFound.tsx";
import ResetPassword from "./pages/ResetPassword.tsx";
import AuthDialog from "./pages/AuthDialog.tsx";
import VerifiedSources from "./pages/VerifiedSources.tsx";
import Legal from "./pages/Legal.tsx";
import BusinessInfo from "./pages/BusinessInfo.tsx";
import Unsubscribe from "./pages/Unsubscribe.tsx";
import ResearchJobRedirect from "./pages/ResearchJobRedirect.tsx";
import PaymentReturn from "./pages/PaymentReturn.tsx";


const queryClient = new QueryClient();

function isOfficeAddin() {
  try {
    if (new URLSearchParams(window.location.search).get("addin") === "1") return true;

    const win = window as Window & {
      Office?: {
        context?: {
          host?: string;
          ui?: unknown;
        };
      };
    };

    return Boolean(win.Office?.context?.host || win.Office?.context?.ui);
  }
  catch { return false; }
}

const Router = isOfficeAddin()
  ? ({ children }: { children: React.ReactNode }) => {
      const initialPath = window.location.pathname + window.location.search;
      return <MemoryRouter initialEntries={[initialPath]}>{children}</MemoryRouter>;
    }
  : BrowserRouter;

function LegalQARedirect() {
  const search = window.location.search;
  const suffix = search ? `&${search.slice(1)}` : "";
  return <Navigate to={`/app?mode=legalqa${suffix}`} replace />;
}

function AuthLoadingSpinner() {
  return (
    <div className="flex items-center justify-center h-screen">
      <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin" />
    </div>
  );
}

function AuthRedirect() {
  const { user, isAdmin, loading, isAdminResolved } = useAuth();
  const [intent] = useState(readGoogleReferralIntent);
  const [settledAccountId, setSettledAccountId] = useState<string | null>(null);
  const accountId = user?.id;
  const provider = user?.app_metadata?.provider;
  const addinSuffix = new URLSearchParams(window.location.search).get("addin") === "1" ? "?addin=1" : "";

  useEffect(() => {
    if (loading) return;
    if (!intent || !accountId || provider !== "google" || addinSuffix) {
      if (intent) {
        clearGoogleReferralIntent(intent.token);
        if (accountId) clearStoredReferralCode();
      } else {
        clearGoogleReferralIntent();
        if (provider === "google") clearStoredReferralCode();
      }
      return;
    }
    let active = true;
    void claimGoogleReferralIntent(intent.token, accountId).then(outcome => {
      if (!active) return;
      clearGoogleReferralIntent(intent.token);
      clearStoredReferralCode();
      if (outcome === "unverified") toast.info("לא הצלחנו לוודא שההזמנה שויכה לחשבון.");
      if (outcome === "not-linked") toast.info("ההזמנה לא שויכה לחשבון הזה.");
      setSettledAccountId(accountId);
    });
    return () => { active = false; };
  }, [accountId, addinSuffix, intent, loading, provider]);

  // Google signup doesn't go through signUp(), so stamp the consent the user
  // gave on the Auth page once their session exists. The RPC only ever fills
  // NULL consent fields, so this is safe to run on every login.
  useEffect(() => {
    if (!user) return;
    let version: string | null = null;
    try { version = sessionStorage.getItem("relex_legal_accepted"); } catch { /* ignore */ }
    if (!version) return;
    void supabase.rpc("record_legal_acceptance", { _version: version })
      .then(() => { try { sessionStorage.removeItem("relex_legal_accepted"); } catch { /* ignore */ } });
  }, [user]);

  // Wait for both session hydration AND role resolution
  if (loading || (user && !isAdminResolved) || (intent && !addinSuffix && provider === "google" && accountId && settledAccountId !== accountId)) {
    return <AuthLoadingSpinner />;
  }

  if (!user) {
    const signup = !addinSuffix && intent ? new URLSearchParams({ mode: "signup", ref: intent.referralCode }) : null;
    return <Navigate to={signup ? `/auth?${signup}` : `/auth${addinSuffix ? `?${addinSuffix.slice(1)}` : ""}`} replace />;
  }

  // Always route to /app after login — admins can navigate to /admin manually
  // This prevents the heavy admin dashboard from blocking the post-login experience
  return <Navigate to={`/app${addinSuffix}`} replace />;
}

const App = () => (
  <ErrorBoundary>
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <ProjectsProvider>
          <OfficeProvider>
            <TooltipProvider>
              <Toaster />
              <Sonner />
              <Router>
                {import.meta.env.VITE_GROWTH_ENABLED === "true" && <GrowthObserver />}
                <Routes>
                  <Route path="/" element={<Landing />} />
                  <Route path="/auth" element={<Auth />} />
                  <Route path="/app" element={<BibliographyProvider><Index /></BibliographyProvider>} />
                  <Route path="/app/chat/:conversationId" element={<BibliographyProvider><Index /></BibliographyProvider>} />
                  <Route path="/admin" element={<Admin />} />
                  <Route path="/profile" element={<Profile />} />
                  <Route path="/citation-recovery" element={<CitationRecovery />} />
                  <Route path="/verified-sources" element={<VerifiedSources />} />
                  <Route path="/legal-qa" element={<LegalQARedirect />} />
                  <Route path="/auth-redirect" element={<AuthRedirect />} />
                  <Route path="/reset-password" element={<ResetPassword />} />
                  <Route path="/about" element={<BusinessInfo page="about" />} />
                  <Route path="/contact" element={<BusinessInfo page="contact" />} />
                  <Route path="/terms" element={<Legal doc="terms" />} />
                  <Route path="/privacy" element={<Legal doc="privacy" />} />
                  <Route path="/unsubscribe" element={<Unsubscribe />} />
                  <Route path="/payment/return" element={<PaymentReturn />} />

                  <Route path="/research/:jobId" element={<ResearchJobRedirect />} />
                  <Route path="/auth-dialog" element={<AuthDialog />} />
                  {/* ADD ALL CUSTOM ROUTES ABOVE THE CATCH-ALL "*" ROUTE */}
                  <Route path="*" element={<NotFound />} />
                </Routes>
              </Router>
            </TooltipProvider>
          </OfficeProvider>
        </ProjectsProvider>
      </AuthProvider>
    </QueryClientProvider>
  </ErrorBoundary>
);

export default App;
