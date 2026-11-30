/**
 * Saka Fleet — stale-revision background guard (v1.98.7).
 *
 * Live 2026-11-30: Cloud Run `minScale=1` keeps a warm instance per revision,
 * and 450 old revisions had accumulated — every one running its OWN background
 * intervals (eval ticks, remediation scans, digests, trial sweeps). Deleting
 * them cut eval calls from 32 to 6 per 15 minutes instantly. This guard makes
 * the class impossible: an instance whose `K_REVISION` is OLDER than the newest
 * deployed revision (`system_config.deploy.last_deployed_revision`) skips all
 * background work and lets the current revision own it.
 *
 * Safety (rule 50):
 *  - no `K_REVISION` (local dev / CI / tests) → always allowed;
 *  - `BACKGROUND_LOOPS_REQUIRE_CURRENT_REVISION=off` → always allowed;
 *  - unreadable marker → allowed (fail-open, never silence supervision);
 *  - revision suffixes compared NUMERICALLY, never lexically;
 *  - `announceRevisionLive()` refuses to downgrade the marker (v1.98.7), so a
 *    restarted old revision can never re-label the fleet.
 */
import { readConfig } from './systemConfigService.js';
import { CONFIG_KEY_DEPLOY_LAST_REVISION } from './systemConfigKeys.js';

const FALSY = new Set(['off', 'false', '0', 'no', 'disabled']);
const CACHE_MS = 60 * 1000;
// at = -Infinity: a fresh process (or a test with a small injected `now`) must
// read the marker once, never short-circuit on an "epoch" cache entry.
let cache = { at: -Infinity, allowed: true };

/** `saka-fleet-00451-mvr` → 451; anything without a numeric suffix → null. */
export function revisionNumber(name) {
  const match = /-(\d{3,7})(?:-[a-z0-9]+)?$/i.exec(String(name || '').trim());
  return match ? Number(match[1]) : null;
}

/** Pure: is this instance older than the newest deployed revision? */
export function isStaleRevision({ ownRevision = null, latestRevision = null } = {}) {
  const own = revisionNumber(ownRevision);
  const latest = revisionNumber(latestRevision);
  if (own === null || latest === null) return false;
  return own < latest;
}

/** Kill switch (BACKGROUND_LOOPS_REQUIRE_CURRENT_REVISION, default on). */
export function backgroundGuardEnabled(env = process.env) {
  return !FALSY.has(String(env?.BACKGROUND_LOOPS_REQUIRE_CURRENT_REVISION ?? 'on').toLowerCase());
}

/**
 * May THIS instance run background intervals? Cached 60 s; never throws.
 * `env`/`now` are injectable for the offline suite.
 */
export async function backgroundLoopsAllowed(supabase, { env = process.env, now = Date.now() } = {}) {
  if (!env?.K_REVISION) return true;
  if (!backgroundGuardEnabled(env)) return true;
  if (now - cache.at < CACHE_MS) return cache.allowed;
  let latest = null;
  try {
    latest = await readConfig(supabase, CONFIG_KEY_DEPLOY_LAST_REVISION);
  } catch {
    latest = null;
  }
  const allowed = !isStaleRevision({ ownRevision: env.K_REVISION, latestRevision: latest });
  cache = { at: now, allowed };
  if (!allowed) {
    console.warn(`[revisionGuard] stale revision ${env.K_REVISION} (latest ${latest}) — background loops skipped.`);
  }
  return allowed;
}

/** Test/ops hook: clear the 60-second cache. */
export function resetRevisionGuardCache() {
  cache = { at: -Infinity, allowed: true };
}

export default { revisionNumber, isStaleRevision, backgroundGuardEnabled, backgroundLoopsAllowed, resetRevisionGuardCache };
