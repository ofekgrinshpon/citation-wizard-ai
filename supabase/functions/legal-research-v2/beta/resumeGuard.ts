import type { SupabaseClient } from "../shared/primitives.ts";
import type { BetaJob } from "./job.ts";

/**
 * A watchdog may still see a running checkpoint after the user-facing job
 * expired. Reconcile only a confirmed timeout and only against the observed
 * heartbeat. Never clear the checkpoint, re-bill or issue a refund here.
 */
export async function resumeJobAllowed(
  admin: SupabaseClient, job: Pick<BetaJob, "id" | "user_id">, runId: string,
  observedStatus: string, observedBeat: string | null,
): Promise<boolean> {
  if (observedStatus !== "paused" && observedStatus !== "running") return false;
  try {
    const { data, error } = await admin.from("legal_research_jobs").select("status")
      .eq("id", job.id).eq("user_id", job.user_id).maybeSingle();
    if (error || !data) return false;
    if (data.status === "running" || data.status === "queued") return true;
    if (data.status === "timed_out") {
      const update = admin.from("v2_eval_runs").update({
        status: "error", error: "job_timed_out", finished_at: new Date().toISOString(),
      }).eq("run_id", runId).eq("status", observedStatus).eq("agent_state->job->>id", job.id);
      if (observedBeat == null) await update.is("last_beat_at", null);
      else await update.eq("last_beat_at", observedBeat);
    }
    return false;
  } catch {
    return false;
  }
}
