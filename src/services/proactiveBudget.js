import { formatNairobiDate } from './dateParser.js';
import { runSql, hasSqlAccess } from '../db/sqlRunner.js';
import { PROACTIVE_BUDGET_BREAKER_COPY } from './flowKnowledge.js';

/**
 * Saka Fleet — Proactive message budget & anti-spam breaker (v1.98.12)
 * -------------------------------------------------------------------
 * TWO INDEPENDENT silencing layers (operator Amendment 2), both present:
 *  1. `reminders.ladder_quiet_until` (maintenanceReminders.js) — silences a
 *     SPECIFIC reminder row for 24 h after a due-date edit (no post-resave
 *     echo). The quiet itself is audited ONCE at edit time as EXPIRY_LADDER_QUIET.
 *  2. This module — caps TOTAL business-initiated (proactive) messages per
 *     phone per Nairobi day (PROACTIVE_MAX_PER_DAY, default 2). On exhaustion
 *     the engine sends the breaker line EXACTLY ONCE per 24 h exhaustion event
 *     (audited once as PROACTIVE_BUDGET_EXHAUSTED) and stays silent until the
 *     next Nairobi day; the rollover re-arms the budget automatically.
 * Replies to USER-INITIATED turns never pass through here.
 *
 * Durable ledger: `proactive_send_log` (phone, kind, nairobi_day, sent_at).
 * The breaker row (kind = 'budget_breaker') is the idempotency marker and is
 * excluded from the count. The budget read fails OPEN (rule 50): a telemetry
 * outage must never block a legitimate reminder.
 */

export const PROACTIVE_SEND_LOG_TABLE = 'proactive_send_log';
export const PROACTIVE_BREAKER_KIND = 'budget_breaker';

const FALSY = new Set(['off', 'false', '0']);

/** Idempotent DDL (migration + boot ensure share this ONE string). */
export const PROACTIVE_BUDGET_SQL = `
ALTER TABLE public.reminders ADD COLUMN IF NOT EXISTS ladder_quiet_until timestamp with time zone;
CREATE TABLE IF NOT EXISTS public.proactive_send_log (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    phone text NOT NULL,
    kind text NOT NULL DEFAULT 'proactive',
    nairobi_day text NOT NULL,
    sent_at timestamp with time zone DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_proactive_send_log_phone_day ON public.proactive_send_log(phone, nairobi_day);
NOTIFY pgrst, 'reload schema';
`;

/** Kill switch (default ON; off|false|0 disables the cap entirely). */
export function isProactiveBudgetEnabled() {
  return !FALSY.has(String(process.env.PROACTIVE_BUDGET_ENABLED || 'on').toLowerCase());
}

/** Per-phone cap per Nairobi day (default 2, clamped 1-10). */
export function getProactiveMaxPerDay() {
  const value = Number(process.env.PROACTIVE_MAX_PER_DAY || 2);
  if (!Number.isFinite(value)) return 2;
  return Math.min(10, Math.max(1, Math.floor(value)));
}

/** ONE phone key for the ledger: digits only (the '+254…' vs '254…' trap). */
export function budgetPhoneKey(phone) {
  return String(phone || '').replace(/\D/g, '');
}

/** The rolling window is the Africa/Nairobi calendar day (canonical TZ). */
export function budgetDayKey(now = new Date()) {
  return formatNairobiDate(now);
}

/** The breaker copy lives in flowKnowledge (rule 13 — code/docs can't drift). */
export function breakerCopy() {
  return PROACTIVE_BUDGET_BREAKER_COPY;
}

function isSuperadminPhone(phone) {
  const target = budgetPhoneKey(phone);
  const admin = budgetPhoneKey(process.env.SUPERADMIN_PHONE);
  return Boolean(target && admin && target === admin);
}

/**
 * Boot ensure (rule 50): probe the reminders column + the ledger table and
 * apply PROACTIVE_BUDGET_SQL when a SQL transport exists. Never throws.
 */
export async function ensureProactiveBudgetSchema(providedSupabase) {
  const status = { reminders_column: 'unknown', table: 'unknown' };
  try {
    const columnProbe = await providedSupabase.from('reminders').select('ladder_quiet_until').limit(1);
    status.reminders_column = columnProbe.error ? 'missing' : 'exists';
    const tableProbe = await providedSupabase.from(PROACTIVE_SEND_LOG_TABLE).select('id').limit(1);
    status.table = tableProbe.error ? 'missing' : 'exists';
    if ((status.reminders_column === 'missing' || status.table === 'missing') && hasSqlAccess()) {
      const result = await runSql(PROACTIVE_BUDGET_SQL, { label: 'ensureProactiveBudgetSchema' });
      if (result.ok) {
        status.reminders_column = status.reminders_column === 'missing' ? 'created' : status.reminders_column;
        status.table = status.table === 'missing' ? 'created' : status.table;
      }
    }
  } catch (err) {
    console.warn('[ProactiveBudget] schema probe skipped:', err.message);
  }
  return status;
}

/** Today's ledger for one phone: real sends + whether the breaker already fired. */
export async function readDaySends(supabase, phone, dayKey) {
  try {
    const { data, error } = await supabase
      .from(PROACTIVE_SEND_LOG_TABLE)
      .select('kind')
      .eq('phone', budgetPhoneKey(phone))
      .eq('nairobi_day', dayKey)
      .limit(50);
    if (error) return { sentCount: 0, breakerSent: false, error: error.message };
    const rows = data || [];
    return {
      sentCount: rows.filter((row) => row.kind !== PROACTIVE_BREAKER_KIND).length,
      breakerSent: rows.some((row) => row.kind === PROACTIVE_BREAKER_KIND)
    };
  } catch (err) {
    return { sentCount: 0, breakerSent: false, error: err.message };
  }
}

/** Record ONE completed proactive send (fail-soft — never blocks a deliver). */
export async function recordProactiveSend(supabase, phone, kind, { now = new Date() } = {}) {
  try {
    await supabase.from(PROACTIVE_SEND_LOG_TABLE).insert([{
      phone: budgetPhoneKey(phone),
      kind: String(kind || 'proactive').slice(0, 40),
      nairobi_day: budgetDayKey(now),
      sent_at: now.toISOString()
    }]);
    return true;
  } catch {
    return false;
  }
}

/** Pure read of the budget state (used by the sender + the tests). */
export async function evaluateProactiveBudget(supabase, phone, { now = new Date() } = {}) {
  const max = getProactiveMaxPerDay();
  const day = budgetDayKey(now);
  const state = await readDaySends(supabase, phone, day);
  return {
    day,
    max,
    sentCount: state.sentCount,
    breakerSent: state.breakerSent,
    exhausted: state.sentCount >= max,
    error: state.error || null
  };
}

async function writeBreakerAudit(supabase, phone, details) {
  try {
    await supabase.from('admin_audit_logs').insert([{
      admin_phone: 'SENTINEL',
      action: 'PROACTIVE_BUDGET_EXHAUSTED',
      details: { ...details, phone_last4: budgetPhoneKey(phone).slice(-4) }
    }]);
  } catch (err) {
    console.warn('[ProactiveBudget] breaker audit skipped:', err.message);
  }
}

/**
 * Build the ONE guarded sender every proactive lane uses (index.js wiring).
 * Contract mirrors the lanes' existing sendFn(phone, text, kind, vars):
 *  - inside budget  -> send + record the send;
 *  - at the cap     -> FIRST time: record the breaker marker, audit ONCE, send
 *                      the breaker line; every later attempt that day: silence
 *                      (no send, no audit — operator Amendment 3);
 *  - next Nairobi day -> the new day key re-arms everything automatically.
 * Superadmin alerts bypass the cap (ops messages, never user spam).
 */
export function createProactiveSender({ supabase, sendFn, now = null } = {}) {
  return async function sendProactive(phone, text, kind = null, templateVars = null) {
    if (!phone || typeof sendFn !== 'function') return null;
    if (!isProactiveBudgetEnabled() || !supabase || isSuperadminPhone(phone)) {
      return sendFn(phone, text, kind, templateVars);
    }
    const at = now || new Date();
    try {
      const budget = await evaluateProactiveBudget(supabase, phone, { now: at });
      if (budget.exhausted) {
        if (budget.breakerSent) return null;
        await recordProactiveSend(supabase, phone, PROACTIVE_BREAKER_KIND, { now: at });
        await writeBreakerAudit(supabase, phone, {
          nairobi_day: budget.day,
          sent_count: budget.sentCount,
          max_per_day: budget.max
        });
        return sendFn(phone, PROACTIVE_BUDGET_BREAKER_COPY, null, null);
      }
      const result = await sendFn(phone, text, kind, templateVars);
      if (result !== false && result !== null) {
        await recordProactiveSend(supabase, phone, kind || 'proactive', { now: at });
      }
      return result;
    } catch (err) {
      // Fail-open (rule 50): a budget outage never blocks the underlying lane.
      try {
        return await sendFn(phone, text, kind, templateVars);
      } catch (sendErr) {
        console.warn('[ProactiveBudget] guarded send failed:', sendErr.message);
        return null;
      }
    }
  };
}

export default {
  PROACTIVE_SEND_LOG_TABLE,
  PROACTIVE_BREAKER_KIND,
  PROACTIVE_BUDGET_SQL,
  isProactiveBudgetEnabled,
  getProactiveMaxPerDay,
  budgetPhoneKey,
  budgetDayKey,
  breakerCopy,
  ensureProactiveBudgetSchema,
  readDaySends,
  recordProactiveSend,
  evaluateProactiveBudget,
  createProactiveSender
};
