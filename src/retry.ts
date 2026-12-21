// Riding out a board restart: a user action posted while the board is down (it can be gone for half a minute
// while it stops Decker) is tried again, with backoff, for up to a minute. Only when the request never reached
// the board: fetch threw (no answer at all) or a proxy in front of it answered 502/503 (Tailscale serve, say).
// Anything else, a 4xx or another 5xx, means the board saw it, and sending it again could do it twice.
// No DOM here, so tools/retry.test.mjs can run it under node.

export const RETRY_FOR_MS = 60000;
const STEPS = [500, 1000, 2000];
const THEN_MS = 2500;

// Whether an attempt's outcome (a Response, or the error fetch threw) is worth another try.
export function unreached(outcome: { status: number } | unknown): boolean {
  if (outcome && typeof outcome === 'object' && 'status' in outcome && typeof (outcome as { status: unknown }).status === 'number') {
    const s = (outcome as { status: number }).status;
    return s === 502 || s === 503;
  }
  return true; // fetch threw: no HTTP answer
}

// How long to wait before try number `attempt + 1` (attempt 1 = the first one, just failed), `elapsed` ms after
// the first was sent; null once that wait would run past the minute.
export function retryDelay(attempt: number, elapsed: number, limit = RETRY_FOR_MS): number | null {
  const wait = STEPS[attempt - 1] ?? THEN_MS;
  return elapsed + wait > limit ? null : wait;
}

export class BoardUnreachable extends Error {
  constructor() { super('no answer for a minute'); this.name = 'BoardUnreachable'; }
}

export interface RetryHooks {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { attempt: number; wait: number; why: string }) => void;
  limit?: number;
}

// Run `once` until it reaches the board or the minute is up. Resolves with the board's answer (any status it
// gave); rejects with BoardUnreachable after the last try.
export async function untilReached<R extends { status: number }>(once: () => Promise<R>, hooks: RetryHooks = {}): Promise<R> {
  const now = hooks.now ?? Date.now;
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = now();
  for (let attempt = 1; ; attempt++) {
    let outcome: R | unknown;
    try { outcome = await once(); } catch (e) { outcome = e; }
    if (!unreached(outcome)) return outcome as R;
    const wait = retryDelay(attempt, now() - start, hooks.limit);
    if (wait === null) throw new BoardUnreachable();
    const why = outcome && typeof outcome === 'object' && 'status' in outcome ? `HTTP ${(outcome as R).status}` : String((outcome as Error)?.message ?? outcome);
    hooks.onRetry?.({ attempt, wait, why });
    await sleep(wait);
  }
}
