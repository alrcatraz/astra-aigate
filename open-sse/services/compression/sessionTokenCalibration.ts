/**
 * Measured-feedback token estimation for the adaptive compression budget.
 *
 * The chars/4 heuristic (even script-aware) is still a guess, and the adaptive
 * ladder compares that guess against a real-token target. In an agent loop the
 * best estimate of turn N+1's prompt is turn N's provider-reported prompt
 * tokens: consecutive requests share nearly the whole prefix. This module keeps
 * a small per-session LRU of those measured values; chatCore feeds the measured
 * number to the adaptive resolver and keeps the heuristic only as the
 * cold-start fallback (first turn of a conversation — small by definition).
 *
 * Doctrine (upstream 9router #4665/#5058): a guessed count must never be
 * treated as a measured one. `isMeasured` lets the resolver distinguish the two.
 */

const CAP = 500;
const TTL_MS = 30 * 60 * 1000; // aligned with the session/stickiness TTLs

type Entry = { promptTokens: number; at: number; measured: boolean };

const store = new Map<string, Entry>();

function evict(now: number): void {
  for (const [key, entry] of store) {
    if (now - entry.at > TTL_MS) store.delete(key);
  }
  while (store.size >= CAP) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** Record the provider-reported prompt-token count for a session's latest turn. */
export function recordSessionPromptTokens(
  sessionKey: string | null | undefined,
  promptTokens: number,
  measured = true
): void {
  if (!sessionKey || !(promptTokens > 0)) return;
  const now = Date.now();
  if (store.size >= CAP) evict(now);
  store.set(sessionKey, { promptTokens, at: now, measured });
}

/** Latest known prompt-token count for the session, or null when cold. */
export function fetchSessionPromptTokens(
  sessionKey: string | null | undefined
): { promptTokens: number; measured: boolean } | null {
  if (!sessionKey) return null;
  const hit = store.get(sessionKey);
  if (!hit) return null;
  if (Date.now() - hit.at > TTL_MS) {
    store.delete(sessionKey);
    return null;
  }
  return { promptTokens: hit.promptTokens, measured: hit.measured };
}

/**
 * The estimate the adaptive resolver should compare against the budget target:
 * the session's measured prompt tokens when available, otherwise the heuristic.
 * A measured estimate gets +output headroom implicitly — the caller adds the
 * previous turn's output tokens if it has them; here we only return the input.
 */
export function calibratedPromptTokenEstimate(
  sessionKey: string | null | undefined,
  heuristicTokens: number
): { tokens: number; measured: boolean } {
  const hit = fetchSessionPromptTokens(sessionKey);
  if (hit && hit.measured && hit.promptTokens > 0) {
    return { tokens: hit.promptTokens, measured: true };
  }
  return { tokens: heuristicTokens, measured: false };
}

/** Test seam: clear all state. */
export function clearSessionTokenCalibration(): void {
  store.clear();
}
