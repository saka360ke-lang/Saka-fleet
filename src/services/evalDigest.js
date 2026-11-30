/**
 * Saka Fleet — conversation-eval 6-hourly digest (v1.61.12, pure builder + sender)
 * ------------------------------------------------------------------------------
 * Operator policy (2026-11-05): a heal NEVER pings the superadmin. Instead one
 * detailed EMAIL every `CONV_EVAL_DIGEST_HOURS` (default 6) says exactly what the
 * eval loop did, and ONE WhatsApp line announces that the email went out.
 *
 * `buildEvalDigest()` and `formatEvalDigestEmail()` are pure (testable without a
 * database). `sendEvalDigest()` reads `conversation_eval_runs` + the eval audit
 * rows, is idempotent across instances through `system_config`, and never throws.
 */
import { sendAdminNotificationEmail } from './mailer.js';
import { sendProactiveWhatsApp } from '../workers/sentinel.js';
import { logSystemError } from './systemErrors.js';
import { getAiUsageSummary } from './aiUsageLog.js';
// v1.72.1 (P2-6) — system_config access rides the dual-window service.
import { readConfigMany, writeConfig } from './systemConfigService.js';
import { CONFIG_KEY_EVAL_DIGEST_LAST_AT, CONFIG_KEY_EVAL_DIGEST_ATTEMPT_AT } from './systemConfigKeys.js';

// v1.72.1 (P2-6) — namespaced keys; the service dual-reads/writes the legacy names.
export const EVAL_DIGEST_CONFIG_KEY = CONFIG_KEY_EVAL_DIGEST_LAST_AT;
export const EVAL_DIGEST_ATTEMPT_KEY = CONFIG_KEY_EVAL_DIGEST_ATTEMPT_AT;
export const EVAL_DIGEST_DEFAULT_HOURS = 6;
// v1.61.13 — a FAILED email must not burn the 6-hour window: retry after this
// many minutes (Resend quota exhaustion is temporary, a lost digest is not).
export const EVAL_DIGEST_RETRY_MINUTES = 15;

const FALSY = new Set(['off', 'false', '0', 'no', 'disabled']);

/**
 * v1.98.6 — the EMAIL is the record; the WhatsApp ping is an interrupt.
 * Default on: a clean window (nothing a human could act on) emails its record
 * and stays silent on WhatsApp. `EVAL_DIGEST_PING_ACTIONABLE_ONLY=off` restores
 * the pre-v1.98.6 ping-every-window behaviour.
 */
export function evalDigestPingActionableOnly(env = process.env) {
  const raw = env?.EVAL_DIGEST_PING_ACTIONABLE_ONLY;
  return !FALSY.has(String(raw ?? 'on').toLowerCase());
}

/**
 * A digest is actionable when it names something a human could act on:
 * drafted proposals, heal refusals (grouped per case), 3+ refusal code-fix
 * candidates, or judge errors. Pure.
 */
export function isActionableEvalDigest(digest = {}) {
  return (Array.isArray(digest.proposals) && digest.proposals.length > 0)
    || (Array.isArray(digest.refusals) && digest.refusals.length > 0)
    || (Array.isArray(digest.deterministicCandidates) && digest.deterministicCandidates.length > 0)
    || Number(digest.judgeErrorCount || 0) > 0;
}

function num(value) {
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

/**
 * @param {Array} runs  conversation_eval_runs rows in the window
 * @param {Array} audits admin_audit_logs rows (CONV_EVAL_* in the window)
 * @param {{hours:number, threshold:number}} opts
 */
export function buildEvalDigest(runs = [], audits = [], { hours = EVAL_DIGEST_DEFAULT_HOURS, threshold = 0.7, usage = null } = {}) {
  const rows = Array.isArray(runs) ? runs : [];
  const auditRows = Array.isArray(audits) ? audits : [];
  const judged = rows.filter((row) => row && row.status !== 'error');
  const passed = judged.filter((row) => row.passed === true || row.status === 'passed').length;
  const healedRows = rows.filter((row) => row.status === 'healed');
  const failed = judged.length - passed;
  const errored = rows.length - judged.length;

  const healed = healedRows.map((row) => ({
    caseId: row.case_id,
    before: num(row.before_score),
    after: num(row.after_score) !== null ? num(row.after_score) : num(row.average_score),
    patch: row.patch_id || null
  }));

  const proposals = auditRows
    .filter((row) => row.action === 'CONV_EVAL_PROPOSED')
    .map((row) => ({ caseId: row.details?.case_id || null, code: row.details?.proposal_code || null }));

  const refusalsByCase = new Map();
  for (const row of auditRows.filter((entry) => entry.action === 'CONV_EVAL_ERROR')) {
    const caseId = row.details?.case_id || 'unknown';
    const reason = row.details?.reason || row.details?.stage || 'error';
    const entry = refusalsByCase.get(caseId) || { caseId, reasons: [], count: 0 };
    entry.count += 1;
    if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
    refusalsByCase.set(caseId, entry);
  }
  const refusals = [...refusalsByCase.values()].sort((a, b) => b.count - a.count);
  // Three or more refusals for the same case = a prompt hint cannot fix it.
  const deterministicCandidates = refusals.filter((entry) => entry.count >= 3).map((entry) => entry.caseId);

  // v1.73.3 (12C) — judge errors (cases that could not be scored at all) are a
  // SEPARATE section from heal refusals: one bounded row per errored case,
  // written by the worker as `CONV_EVAL_JUDGE_ERROR`, capped at 10 for the body.
  const judgeErrorRows = auditRows.filter((row) => row && row.action === 'CONV_EVAL_JUDGE_ERROR');
  const judgeErrorCount = judgeErrorRows.length;
  const judgeErrors = judgeErrorRows.slice(0, 10).map((row) => ({
    caseId: row.details?.case_id || 'unknown',
    reason: String(row.details?.reason || 'judge_error').slice(0, 200)
  }));

  // Weakest criterion across the judged window (criteria JSON stores {score,reason}).
  const totals = {};
  for (const row of judged) {
    const criteria = row.criteria || {};
    for (const key of Object.keys(criteria)) {
      if (key.startsWith('__')) continue;
      const entry = criteria[key];
      const score = entry && typeof entry === 'object' ? num(entry.score) : num(entry);
      if (score === null) continue;
      if (!totals[key]) totals[key] = { sum: 0, n: 0 };
      totals[key].sum += score;
      totals[key].n += 1;
    }
  }
  let weakestCriterion = null;
  let weakestAverage = null;
  for (const key of Object.keys(totals)) {
    const avg = totals[key].sum / totals[key].n;
    if (weakestAverage === null || avg < weakestAverage) {
      weakestAverage = avg;
      weakestCriterion = key;
    }
  }

  // v1.61.15 — eval AI spend in the window. Pure read of the purpose bucket that
  // `getAiUsageSummary()` already computes: calls are exact, the cost is an
  // APPROXIMATE list price and is labelled that way (never a bill).
  const evalUsage = usage?.byPurpose?.conversation_eval || null;
  const evalSpend = evalUsage && Number.isFinite(Number(evalUsage.requests))
    ? {
        calls: Number(evalUsage.requests),
        approxCostUsd: Number.isFinite(Number(evalUsage.approxCostUsd))
          ? Math.round(Number(evalUsage.approxCostUsd) * 100) / 100
          : null
      }
    : null;

  return {
    hours,
    threshold,
    total: rows.length,
    passed,
    failed,
    errored,
    evalSpend,
    healedCount: healed.length,
    healed,
    proposals,
    refusals,
    judgeErrors,
    judgeErrorCount,
    deterministicCandidates,
    weakestCriterion,
    weakestAverage: weakestAverage === null ? null : Math.round(weakestAverage * 100) / 100,
    live: rows.filter((row) => row.source === 'live').length,
    corpus: rows.filter((row) => row.source === 'corpus').length
  };
}

/** Plain-text body for the 6-hourly email (also used by the WhatsApp ping count). */
export function formatEvalDigestEmail(digest = {}) {
  const lines = [];
  const score = (value) => (value === null || value === undefined ? '—' : Number(value).toFixed(2));
  lines.push(`Conversation eval — last ${digest.hours || EVAL_DIGEST_DEFAULT_HOURS} hours`);
  lines.push('');
  lines.push(`Cases judged: ${digest.total || 0} (${digest.live || 0} live, ${digest.corpus || 0} corpus)`);
  lines.push(`Passed: ${digest.passed || 0} · Failed: ${digest.failed || 0} · Could not score: ${digest.errored || 0}`);
  if (digest.weakestCriterion) {
    lines.push(`Weakest criterion: ${digest.weakestCriterion} (${score(digest.weakestAverage)})`);
  }
  if (digest.evalSpend) {
    // v1.61.15 — spend visibility: calls are exact, cost is approximate.
    lines.push(`Eval AI spend: ${digest.evalSpend.calls} calls${digest.evalSpend.approxCostUsd !== null ? ` · ~$${digest.evalSpend.approxCostUsd.toFixed(2)} approximate list price` : ''}`);
  }
  lines.push('');
  lines.push(`Healed: ${digest.healedCount || 0}`);
  for (const heal of digest.healed || []) {
    lines.push(`• ${heal.caseId}: ${score(heal.before)} → ${score(heal.after)}${heal.patch ? ` (${heal.patch})` : ''}`);
  }
  if (!digest.healedCount) lines.push('• none');
  lines.push('');
  lines.push(`Proposals drafted: ${(digest.proposals || []).length}`);
  for (const proposal of digest.proposals || []) {
    lines.push(`• ${proposal.code || 'pending'} — ${proposal.caseId || 'unknown'}`);
  }
  lines.push('');
  lines.push(`Judge errors (could not be scored): ${digest.judgeErrorCount || 0}`);
  for (const error of digest.judgeErrors || []) {
    lines.push(`• ${error.caseId}: ${error.reason}`);
  }
  if ((digest.judgeErrorCount || 0) > (digest.judgeErrors || []).length) {
    lines.push(`• …and ${(digest.judgeErrorCount || 0) - (digest.judgeErrors || []).length} more`);
  }
  lines.push('');
  lines.push(`Heals that could not ship: ${(digest.refusals || []).length}`);
  for (const refusal of digest.refusals || []) {
    lines.push(`• ${refusal.caseId}: ${refusal.count}× ${refusal.reasons.join(', ')}`);
  }
  if ((digest.deterministicCandidates || []).length) {
    lines.push('');
    lines.push('Needs a code fix (3+ refusals — a prompt hint cannot fix these):');
    for (const caseId of digest.deterministicCandidates) lines.push(`• ${caseId}`);
  }
  lines.push('');
  lines.push('Successful heals are silent by design. This summary is the only eval email.');
  return lines.join('\n');
}

/** One-line WhatsApp ping that announces the email (never a per-heal message). */
export function formatEvalDigestPing(digest = {}) {
  return [
    '📬 *Conversation eval — 6-hour summary emailed*',
    '',
    `• Cases: ${digest.total || 0} · ✅ ${digest.passed || 0} · ❌ ${digest.failed || 0} · ⚠️ ${digest.errored || 0}`,
    `• Healed: ${digest.healedCount || 0} · Proposals: ${(digest.proposals || []).length}`,
    (digest.deterministicCandidates || []).length
      ? `• 🛠️ Needs code: ${digest.deterministicCandidates.join(', ')}`
      : '• Nothing needs code review',
    '',
    '_Details are in your inbox — `admin eval` shows the live picture._'
  ].join('\n');
}

/**
 * v1.73.3 (12C) — the ONLY eval failure ping. A digest email that could not be
 * sent is retried after `EVAL_DIGEST_RETRY_MINUTES`; this line tells the
 * superadmin it is delayed, never silent. Free-form text (no template kind).
 */
export function formatEvalRetryPing() {
  return [
    '⏳ *Digest email delayed — retrying in 15 min*',
    '',
    'Judge errors and case details will land in the next successful digest.',
    '',
    '_`admin eval` shows the live picture in the meantime._'
  ].join('\n');
}

function hoursSince(iso, now) {
  if (!iso) return Infinity;
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return Infinity;
  return (now.getTime() - ms) / (60 * 60 * 1000);
}

function minutesSince(iso, now) {
  if (!iso) return Infinity;
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return Infinity;
  return (now.getTime() - ms) / (60 * 1000);
}


/**
 * Send the digest when due. Idempotent across instances via `system_config`.
 * Returns `{ sent, reason?, digest? }`. Never throws.
 */
export async function sendEvalDigest({
  supabase,
  hours = EVAL_DIGEST_DEFAULT_HOURS,
  now = new Date(),
  email = sendAdminNotificationEmail,
  whatsapp = sendProactiveWhatsApp
} = {}) {
  if (!supabase) return { sent: false, reason: 'no_client' };
  const windowHours = Number(hours) > 0 ? Number(hours) : EVAL_DIGEST_DEFAULT_HOURS;
  try {
    const configMap = await readConfigMany(supabase, [EVAL_DIGEST_CONFIG_KEY, EVAL_DIGEST_ATTEMPT_KEY]);
    const lastAt = configMap.get(EVAL_DIGEST_CONFIG_KEY) || null;
    const lastAttemptAt = configMap.get(EVAL_DIGEST_ATTEMPT_KEY) || null;
    if (hoursSince(lastAt, now) < windowHours - 0.1) {
      return { sent: false, reason: 'not_due', lastAt };
    }
    // A failed attempt may retry only after EVAL_DIGEST_RETRY_MINUTES.
    if (hoursSince(lastAt, now) === Infinity && minutesSince(lastAttemptAt, now) < EVAL_DIGEST_RETRY_MINUTES) {
      return { sent: false, reason: 'retry_wait', lastAttemptAt };
    }

    const since = new Date(now.getTime() - windowHours * 60 * 60 * 1000).toISOString();
    const { data: runs } = await supabase
      .from('conversation_eval_runs')
      .select('case_id,source,status,passed,average_score,criteria,before_score,after_score,patch_id,created_at')
      .gte('created_at', since)
      .order('created_at', { ascending: true })
      .limit(2000);
    if (!runs || runs.length === 0) {
      return { sent: false, reason: 'no_activity' };
    }
    const { data: audits } = await supabase
      .from('admin_audit_logs')
      .select('action,details,created_at')
      .in('action', ['CONV_EVAL_HEALED', 'CONV_EVAL_PROPOSED', 'CONV_EVAL_ERROR', 'CONV_EVAL_JUDGE_ERROR'])
      .gte('created_at', since)
      .limit(1000);

    // v1.61.15 — purpose-level usage for the window (zero extra tokens; the
    // summary is a paged read of ai_usage_logs only).
    let usage = null;
    try {
      usage = await getAiUsageSummary(supabase, windowHours);
    } catch (err) {
      usage = null;
      console.warn('[ConversationEval] usage summary unavailable for the digest:', err?.message || 'unknown');
    }

    const digest = buildEvalDigest(runs, audits || [], { hours: windowHours, usage });
    const body = formatEvalDigestEmail(digest);
    const escaped = body.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
    let emailSent = false;
    try {
      emailSent = await email(
        `Saka conversation eval — ${windowHours}h summary (${digest.total} cases, ${digest.healedCount} healed)`,
        `<pre style="white-space:pre-wrap;font-family:inherit">${escaped}</pre>`
      );
    } catch { emailSent = false; }

    const phone = process.env.SUPERADMIN_PHONE;
    let pinged = false;
    let retryPinged = false;
    let pingSkipped = null;
    const actionable = isActionableEvalDigest(digest);
    // The ping announces a SENT email; a failed email never sends that ping.
    // v1.98.6 — a clean window emails its record and never pings.
    if (emailSent && phone) {
      if (evalDigestPingActionableOnly() && !actionable) {
        pingSkipped = 'not_actionable';
      } else {
        try { pinged = await whatsapp(phone, formatEvalDigestPing(digest), 'eval_digest_ping'); } catch { pinged = false; }
      }
    } else if (!emailSent && phone) {
      // v1.73.3 (12C) — a delayed digest must never be silent: one free-form
      // line says it is retrying; the 15-minute floor still protects the window.
      try { retryPinged = await whatsapp(phone, formatEvalRetryPing(), null); } catch { retryPinged = false; }
    }

    try {
      // v1.61.13 — only a SENT email consumes the window; a failed attempt
      // records the attempt time so the next cycle can retry (15-min floor).
      if (emailSent) {
        await writeConfig(supabase, EVAL_DIGEST_CONFIG_KEY, now.toISOString());
      } else {
        await writeConfig(supabase, EVAL_DIGEST_ATTEMPT_KEY, now.toISOString());
      }
    } catch { /* the next window retries */ }
    try {
      await supabase.from('admin_audit_logs').insert([{
        admin_phone: process.env.SUPERADMIN_PHONE || 'system',
        action: 'CONV_EVAL_DIGEST_SENT',
        details: { hours: windowHours, total: digest.total, healed: digest.healedCount, failed: digest.failed, email: emailSent, whatsapp: pinged, actionable, ping_skipped: pingSkipped },
        created_at: now.toISOString()
      }]);
    } catch { /* audit is best-effort */ }

    return {
      sent: emailSent,
      reason: emailSent ? 'sent' : 'email_failed',
      digest,
      emailed: emailSent,
      pinged,
      pingSkipped,
      actionable,
      retryPinged,
      retryMinutes: EVAL_DIGEST_RETRY_MINUTES
    };
  } catch (err) {
    logSystemError(supabase, err, 'evalDigest.sendEvalDigest');
    return { sent: false, reason: 'error' };
  }
}

export default { EVAL_DIGEST_CONFIG_KEY, EVAL_DIGEST_ATTEMPT_KEY, EVAL_DIGEST_RETRY_MINUTES, EVAL_DIGEST_DEFAULT_HOURS, evalDigestPingActionableOnly, isActionableEvalDigest, buildEvalDigest, formatEvalDigestEmail, formatEvalDigestPing, formatEvalRetryPing, sendEvalDigest };

