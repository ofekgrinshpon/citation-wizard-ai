import { useGrowthPreference } from "@/lib/growthPreference";
import { useLayoutEffect } from "react";
import { useLocation } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";
import { useOffice } from "@/hooks/useOffice";
import { supabase } from "@/integrations/supabase/client";
import { type GrowthPayload, setGrowthContext, trackGrowth } from "@/lib/growth";

async function send(payload: GrowthPayload) {
  const request = supabase.rpc("record_growth_event", payload);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try { await request.abortSignal(controller.signal); } finally { clearTimeout(timer); }
}

export function GrowthObserver() {
  const { user, loading, isAdmin, isAdminResolved } = useAuth();
  const { isOfficeAddin } = useOffice();
  const { pathname, search } = useLocation();
  const choice = useGrowthPreference();
  const provider = user?.app_metadata?.provider;
  const name = user?.user_metadata?.full_name;
  const test = /\+relex-test@/i.test(user?.email ?? "") || (typeof name === "string" && name.trim().toLowerCase() === "relex test");
  useLayoutEffect(() => {
    if (pathname === "/privacy" && choice === "allow") return;
    const status = isOfficeAddin || test || isAdmin || pathname === "/auth-dialog" || pathname === "/admin"
      ? "excluded" : loading || (user && !isAdminResolved) ? "loading" : user ? "member" : "guest";
    setGrowthContext({
      status, send, account: user?.id, suppressGuest: !!user && (isAdmin || test) && !isOfficeAddin,
      method: provider === "email" || provider === "google" ? provider : "unknown",
    });
    if (status !== "guest") return;
    if (pathname === "/") trackGrowth("landing_view");
    if (pathname === "/auth" && new URLSearchParams(search).get("mode") === "signup") trackGrowth("signup_view");
  }, [user, loading, isAdmin, isAdminResolved, isOfficeAddin, test, provider, pathname, search, choice]);
  return null;
}
