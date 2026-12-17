import type { SupabaseClient } from "../shared/primitives.ts";
import { plannerEnabled } from "./taskPlan.ts";

/** Only the authenticated server identity and a role row may enable the assistant.
 * The optional cohort can narrow the rollout among admins, never grant access. */
export async function assistantAccess(
  admin: SupabaseClient, userId: string, cohort?: string,
): Promise<{ allowed: false; status: 403 | 503 } | { allowed: true; plan: boolean }> {
  if (!userId) return { allowed: false, status: 403 };
  try {
    const { data, error } = await admin.from("user_roles").select("role")
      .eq("user_id", userId).eq("role", "admin").maybeSingle();
    if (error) return { allowed: false, status: 503 };
    if (data?.role !== "admin") return { allowed: false, status: 403 };
    return { allowed: true, plan: cohort === undefined || plannerEnabled(userId, cohort) };
  } catch {
    return { allowed: false, status: 503 };
  }
}
