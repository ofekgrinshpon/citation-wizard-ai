// Short-lived observer for one public citation benchmark. Never emit query text, URLs or identities.
// One approved production check: 13:33–13:48 UTC on 2026-11-30. Dormant thereafter.
export const ADAR_BENCHMARK_UNTIL = "2026-11-30T13:48:00Z";
export const ADAR_TARGET = "https://cris.haifa.ac.il/en/publications/contract-law-trends-and-shifts-in-2010/";
export const ADAR_FIXTURE = 'יהודה אדר "מגמות ותנודות בדין החוזים הכללי – ישראל 2010"';
export function isAdarBenchmark(raw: string, until: string | undefined, now = Date.now()): boolean {
  const end = Date.parse(until ?? "");
  return raw === ADAR_FIXTURE && end > now && end - now <= 15 * 60 * 1000;
}
export async function authorizeAdarBenchmark(raw: string, until: string | undefined, admin: (signal: AbortSignal) => Promise<boolean>, now = Date.now()): Promise<boolean> {
  if (!isAdarBenchmark(raw, until, now)) return false;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => admin(controller.signal)).then(allowed => allowed === true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(false); }, 1500); }),
    ]);
  } catch { return false; }
  finally { if (timer !== undefined) clearTimeout(timer); }
}
export function isAdarTarget(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const u = new URL(value);
    // Match the published route, including harmless trailing-slash and fragment variations.
    return u.protocol === "https:" && u.host === "cris.haifa.ac.il" && !u.username && !u.password &&
      u.pathname.replace(/\/$/, "") === new URL(ADAR_TARGET).pathname.replace(/\/$/, "");
  } catch { return false; }
}
type ReadObservation = { status: number | null; contentType: "html" | "pdf" | "other" | null; fetchFailure: "timeout" | "read_error" | null; accepted: boolean | null };
export type AdarReadObserver = { queue: (urls: readonly string[]) => void; reading: (url: string) => ReadObservation | undefined };
export function makeAdarBenchmark() {
  const stage = () => ({
    searched: false, target_in_search_results: false, target_in_citations: false, target_in_read_queue: false,
    target_attempted: false, status: null as ReadObservation["status"], contentType: null as ReadObservation["contentType"],
    fetchFailure: null as ReadObservation["fetchFailure"], accepted: null as ReadObservation["accepted"],
  });
  const primary = stage(), fallback = stage();
  const states = { primary, fallback };
  return {
    snapshot: () => states,
    retrieval(which: keyof typeof states, rows: unknown, links: unknown) {
      const state = states[which];
      state.searched = true;
      state.target_in_search_results = Array.isArray(rows) && rows.some(r => isAdarTarget(r?.url));
      state.target_in_citations = Array.isArray(links) && links.some(isAdarTarget);
    },
    observer(which: keyof typeof states): AdarReadObserver {
      const state = states[which];
      return {
        queue: urls => { state.target_in_read_queue = urls.some(isAdarTarget); },
        reading: url => {
          // If variants of the target occupy two places, record only the first attempt.
          if (!isAdarTarget(url) || state.target_attempted) return;
          state.target_attempted = true;
          return state;
        },
      };
    },
  };
}
