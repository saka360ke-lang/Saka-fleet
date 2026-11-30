/**
 * Saka Fleet — Resilient Supabase client factory.
 *
 * A single cached client per process (the SDK pools HTTP connections) with a
 * hard timeout on every request so one slow query can never stall the message
 * queue or exhaust concurrency slots.
 */

import { createClient } from '@supabase/supabase-js';

const TIMEOUT_MS = Number(process.env.SUPABASE_TIMEOUT_MS || 15000);
// v1.98.6 — pooler-stall fast path. Live 2026-11-30: Supavisor intermittently
// refused slots ("Timed out acquiring connection from connection pool") and each
// refusal cost a full 15 s AbortController wait. A refusal is detected from the
// (fast) error body, then retried ONCE on a short deadline — a stall costs one
// extra round trip, never a 15-second user-facing pause.
const POOL_RETRY_TIMEOUT_MS = Math.max(1000, Number(process.env.SUPABASE_POOL_RETRY_TIMEOUT_MS || 4000));
const FALSY = new Set(['off', 'false', '0', 'no', 'disabled']);
const POOL_STALL_PATTERN = /timed out acquiring (?:a )?connection|connection pool/i;
let cachedClient = null;

/** Pure: does this message/body describe a Supavisor pool-slot refusal? */
export function isPoolStallError(value) {
  const text = typeof value === 'string' ? value : String(value?.message || value || '');
  return POOL_STALL_PATTERN.test(text);
}

/** Kill switch for the single retry (SUPABASE_POOL_STALL_RETRY, default on). */
export function isPoolStallRetryEnabled(env = process.env) {
  return !FALSY.has(String(env?.SUPABASE_POOL_STALL_RETRY ?? 'on').toLowerCase());
}

function fetchWithTimeout(input, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(input, { ...init, signal: init.signal || controller.signal })
    .finally(() => clearTimeout(timer));
}

async function timeoutFetch(input, init = {}) {
  const response = await fetchWithTimeout(input, init, TIMEOUT_MS);
  if (response.ok || !isPoolStallRetryEnabled()) return response;
  // Peek at a CLONE so the caller's body is never consumed. Only a pool-slot
  // refusal retries (a 400/401 must surface immediately).
  let bodyText = '';
  try { bodyText = await response.clone().text(); } catch { bodyText = ''; }
  if (!isPoolStallError(bodyText)) return response;
  return fetchWithTimeout(input, { ...init, signal: undefined }, POOL_RETRY_TIMEOUT_MS);
}

/**
 * Resolve the service-role key from either env name.
 *
 * `SUPABASE_SERVICE_KEY` is the historical name used throughout this codebase;
 * `SUPABASE_SERVICE_ROLE_KEY` is the name Supabase's dashboard uses. Accepting
 * both avoids the silent failure mode where a correctly supplied key is ignored
 * and every caller degrades to no-op / in-memory mode.
 */
export function resolveServiceKey() {
  return process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || null;
}

export function createResilientClient(url = process.env.SUPABASE_URL, key = resolveServiceKey()) {
  if (!url || !key) return null;
  if (cachedClient) return cachedClient;

  cachedClient = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: timeoutFetch }
  });
  return cachedClient;
}

export function getResilientClient() {
  return cachedClient || createResilientClient();
}

export default { createResilientClient, getResilientClient, resolveServiceKey };
