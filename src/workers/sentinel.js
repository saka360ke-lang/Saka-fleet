import { createClient } from '@supabase/supabase-js';
import { fetchCloudRunLogs } from '../services/sentinelCloudLogs.js';
import { generateText, parseJsonSafely } from '../services/aiClient.js';
import { composeMessage } from '../services/conversationEngine.js';
import { getCurrentQuizField } from '../services/quizEngine.js';
import { saveChatMessage } from '../services/chatHistory.js';
import { detectCountryFromPhone } from '../services/globalization.js';
import { deriveCountryCommStyles, upsertCountryCommStyles } from '../services/countryCommStyles.js';
import { deriveCountryLearnings, upsertCountryLearnings } from '../services/countryLearnings.js';
import { runSql, hasSqlAccess } from '../db/sqlRunner.js';
import { buildIncidentSignature, isIncidentSilenced } from '../services/incidents.js';
import { SAKA_TONE_COMPASS } from '../services/flowKnowledge.js';
import { isConversationDiagnosisEnabled, diagnoseConversationMismatch, recordConversationProposal } from '../services/conversationDiagnosis.js';
import { PROMPT_REFINEMENT_MARKER, MAX_STORED_PROMPT_REFINEMENT_CHARS } from '../../sakaAi.js';
import { normalizeFrictionPhone, markFrictionDeployed } from '../services/frictionTracker.js';
import { isSentinelProposalsEnabled } from '../services/sentinelPolicy.js';
import { isDeliveryBlocked } from '../services/deliveryGuard.js';
// v1.82.0 (Phase 21) — the free-form text path is ONE shared transport now.
// v1.87.1 (Phase 26B) — the template transport lives there too.
import { sendWhatsAppText, sendWhatsAppTemplate } from '../services/metaMessenger.js';
import { resolveProactiveMode } from '../services/proactiveTemplates.js';
import { logSystemError as logSystemErrorImpl } from '../services/systemErrors.js';
// v1.72.1 (P2-6) — system_config access rides the dual-window service.
import { readConfig, writeConfig } from '../services/systemConfigService.js';
import { CONFIG_KEY_SAKA_CORE_PROMPT } from '../services/systemConfigKeys.js';
// v1.97.8 — ONE pure dedupe for the append-only live learnings (rule 51).
import { dedupeLearningBullets, SENTINEL_LEARNINGS_MAX } from '../services/promptLearnings.js';

function getSupabase(providedSupabase) {
  if (providedSupabase) return providedSupabase;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) {
    throw new Error('Supabase credentials missing in environment');
  }
  return createClient(url, key);
}

/**
 * Ensure Sentinel worker tables exist in Supabase
 */
export async function ensureSentinelTables(providedSupabase) {
  const supabase = getSupabase(providedSupabase);
  const requiredTables = [
    'system_config',
    'error_logs',
    'conversation_analytics',
    'chat_transcripts',
    'chat_friction_logs',
    'saka_dynamic_rules',
    'country_comm_styles',
    'country_learnings'
  ];
  const statusMap = {};

  for (const table of requiredTables) {
    const { data, error } = await supabase.from(table).select('*').limit(1);
    if (error && error.message.includes('Could not find the table')) {
      statusMap[table] = 'missing';
    } else {
      statusMap[table] = 'exists';
    }
  }

  // If any table is missing and ACCESS TOKEN is available, run SQL creation
  const missingTables = Object.keys(statusMap).filter(t => statusMap[t] === 'missing');
  if (missingTables.length > 0 && hasSqlAccess()) {
    try {
      const sql = `
        CREATE TABLE IF NOT EXISTS public.system_config (
            key text PRIMARY KEY,
            value text,
            updated_by text,
            updated_at timestamp with time zone DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS public.error_logs (
            id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
            error_message text,
            stack_trace text,
            route text,
            status text DEFAULT 'unresolved',
            ai_diagnosis text,
            created_at timestamp with time zone DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS public.conversation_analytics (
            id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
            period_start timestamp with time zone,
            period_end timestamp with time zone,
            insights jsonb,
            prompt_adjustments text,
            created_at timestamp with time zone DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS public.chat_transcripts (
            id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
            phone_number text,
            sender text,
            message_text text,
            created_at timestamp with time zone DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS public.chat_friction_logs (
            id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
            user_phone text,
            session_id text,
            friction_type text,
            transcript_snippet text,
            detected_at timestamp with time zone DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS public.saka_dynamic_rules (
            id serial PRIMARY KEY,
            rule_key text UNIQUE,
            rule_description text,
            patch_instruction text,
            is_active boolean DEFAULT true,
            created_at timestamp with time zone DEFAULT now(),
            updated_at timestamp with time zone DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS idx_friction_logs_phone ON public.chat_friction_logs(user_phone, detected_at DESC);
        CREATE INDEX IF NOT EXISTS idx_dynamic_rules_active ON public.saka_dynamic_rules(is_active);
        CREATE TABLE IF NOT EXISTS public.country_comm_styles (
            id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
            country_code text NOT NULL UNIQUE,
            message_count integer DEFAULT 0,
            top_greeting text,
            emoji_rate numeric DEFAULT 0,
            short_reply_rate numeric DEFAULT 0,
            formal_rate numeric DEFAULT 0,
            notes text,
            updated_at timestamp with time zone DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS public.country_learnings (
            country_code text PRIMARY KEY,
            learnings text,
            tone_notes text,
            message_count integer DEFAULT 0,
            updated_at timestamp with time zone DEFAULT now()
        );
      `;

      await runSql(sql, { label: 'ensureSentinelTables' });
      missingTables.forEach(t => { statusMap[t] = 'created'; });
    } catch (createErr) {
      console.warn('Sentinel table creation notice:', createErr.message);
    }
  }

  return statusMap;
}


/**
 * Health Check Sentinel:
 * Queries recent unresolved rows in error_logs, sends stack traces to DeepSeek
 * (deepseek-chat / DeepSeek-V3) to generate a diagnosis and mitigation suggestion,
 * and updates the row status & ai_diagnosis.
 */
export async function runHealthCheck(providedSupabase) {
  const supabase = getSupabase(providedSupabase);

  await ensureSentinelTables(supabase);

  // 1. Fetch recent unresolved error logs
  const { data: unresolvedLogs, error } = await supabase
    .from('error_logs')
    .select('*')
    .eq('status', 'unresolved')
    .order('created_at', { ascending: false })
    .limit(20);

  if (error) {
    console.error('[Sentinel HealthCheck] Error fetching error_logs:', error.message);
    throw new Error(`Failed to query error_logs: ${error.message}`);
  }

  if (!unresolvedLogs || unresolvedLogs.length === 0) {
    return {
      status: 'success',
      message: 'No unresolved errors found in error_logs',
      diagnosed_count: 0,
      diagnosed_logs: []
    };
  }

  const diagnosedLogs = [];

  for (const log of unresolvedLogs) {
    const prompt = `You are the Saka Sentinel System Diagnostic Specialist.
Analyze this backend error log from our Node.js / Fastify / Supabase service:

- Route: ${log.route || 'N/A'}
- Error Message: ${log.error_message || 'N/A'}
- Stack Trace:
${log.stack_trace || 'No stack trace provided.'}

Provide:
1. Diagnosis: Root cause analysis of why this error occurred.
2. Recommended Mitigation: Actionable code or operational fixes to resolve and prevent this issue.

Format your answer clearly with 'DIAGNOSIS:' and 'MITIGATION SUGGESTION:'.`;

    let diagnosisText = null;

    try {
      diagnosisText = await generateText({ prompt, maxTokens: 900, temperature: 0.3, purpose: 'sentinel_diagnosis' });
    } catch (aiErr) {
      console.warn(`[Sentinel HealthCheck] DeepSeek failed for error ID ${log.id}:`, aiErr.message);
    }

    if (!diagnosisText) {
      diagnosisText = `Diagnosis unavailable. Failed to reach DeepSeek AI service. Error ID: ${log.id}`;
    }

    // Update row status and diagnosis in error_logs
    const { error: updateErr } = await supabase
      .from('error_logs')
      .update({
        ai_diagnosis: diagnosisText,
        status: 'diagnosed'
      })
      .eq('id', log.id);

    if (updateErr) {
      console.error(`[Sentinel HealthCheck] Failed to update error_log ID ${log.id}:`, updateErr.message);
    } else {
      diagnosedLogs.push({
        id: log.id,
        route: log.route,
        error_message: log.error_message,
        ai_diagnosis: diagnosisText,
        status: 'diagnosed'
      });
    }
  }

  return {
    status: 'success',
    diagnosed_count: diagnosedLogs.length,
    diagnosed_logs: diagnosedLogs
  };
}

/**
 * v1.28.0 — content gate for stored prompt refinements.
 *
 * Sentinel may only ADD durable learnings. A refinement must never smuggle a
 * banned phrase (unless the sentence explicitly forbids it), a stale schema or
 * an oversized payload into the live prompt.
 */
export function refinementIsSafe(text = '') {
  const value = String(text || '');
  if (!value.includes(PROMPT_REFINEMENT_MARKER)) return false;
  if (value.length > MAX_STORED_PROMPT_REFINEMENT_CHARS) return false;
  const lowered = value.toLowerCase();
  for (const phrase of SAKA_TONE_COMPASS.bannedPhrases) {
    const needle = String(phrase || '').toLowerCase().trim();
    if (!needle) continue;
    let index = lowered.indexOf(needle);
    while (index !== -1) {
      const context = lowered.slice(Math.max(0, index - 48), index);
      const negated = /\b(never|avoid|avoiding|don'?t|do not|not|no|forbidden|banned)\b/.test(context);
      if (!negated) return false;
      index = lowered.indexOf(needle, index + needle.length);
    }
  }
  // v1.58.x — a refinement must never teach Saka to weaken a security boundary
  // (VIN/OTP/auth/verification) or a schema rule, unless the sentence forbids it.
  const securityTerms = [
    'bypass vin', 'ignore vin', 'skip otp', 'skip the otp', 'disable auth',
    'disable authentication', 'disable verification', 'disable email verification',
    'drop table', 'truncate table', 'modify schema', 'alter table', 'delete from'
  ];
  for (const term of securityTerms) {
    let index = lowered.indexOf(term);
    while (index !== -1) {
      const context = lowered.slice(Math.max(0, index - 48), index);
      const negated = /\b(never|avoid|avoiding|don'?t|do not|not|no|forbidden|banned)\b/.test(context);
      if (!negated) return false;
      index = lowered.indexOf(term, index + term.length);
    }
  }
  return true;
}

/**
 * v1.60.0 — single source of truth for the "never weaken a boundary" patch gate.
 * Sentinel's micro-rule optimizer and the DeepEval healer both call this.
 */
export const PATCH_BOUNDARY_LOCK = /\b(?:bypass|ignore|ignoring|skip|skipping|disable|disabling|remove|removing|waive|waiving|omit|omitting|relax|relaxing|loosen|loosening|override|overrule|sidestep)\b[^.!?\n]{0,40}\b(?:vin|chassis|otp|one[- ]?time|auth|authentication|authorization|verif(?:y|ication)|schema|table|column|migration|ddl)\b/i;

/** True when a proposed prompt patch tries to weaken a hard boundary. */
export function patchViolatesBoundaryLock(text = '') {
  const value = String(text || '');
  return PATCH_BOUNDARY_LOCK.test(value)
    || /\b(?:drop|truncate|alter)\s+(?:table|schema|database)\b/i.test(value)
    || /\b(?:no need to (?:verify|ask)|don'?t (?:verify|ask for))\b/i.test(value);
}

/** Keep the marker + header + NEWEST learnings inside the stored bound. */
function boundedRefinementBlock(lines = []) {
  const kept = [...lines];
  const render = () => `${PROMPT_REFINEMENT_MARKER}\n${kept.join('\n')}`.trim();
  let text = render();
  while (text.length > MAX_STORED_PROMPT_REFINEMENT_CHARS && kept.length > 2) {
    kept.splice(1, 1); // drop the OLDEST learning (index 0 is the header)
    text = render();
  }
  return text.slice(0, MAX_STORED_PROMPT_REFINEMENT_CHARS);
}

/**
 * Conversation Refinement Sentinel:
 * Pulls recent chat transcripts from Supabase, analyzes them with DeepSeek to detect changing user conversation patterns,
 * slang, or drop-off points, updates conversation_analytics, and updates the saka_core_prompt inside system_config.
 */
export async function runConversationRefinement(providedSupabase) {
  const supabase = getSupabase(providedSupabase);

  await ensureSentinelTables(supabase);

  // 1. Fetch recent chat transcripts (or support tickets as supplementary source)
  const { data: transcripts } = await supabase
    .from('chat_transcripts')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(100);

  const { data: supportTickets } = await supabase
    .from('support_tickets')
    .select('whatsapp_number, issue_category, message_body, created_at')
    .order('created_at', { ascending: false })
    .limit(50);

  let combinedTranscriptsText = '';

  if (transcripts && transcripts.length > 0) {
    combinedTranscriptsText += '--- RECENT CHAT TRANSCRIPTS ---\n' +
      transcripts.map(t => `[${t.created_at}] ${t.phone_number || 'User'} (${t.sender || 'user'}): ${t.message_text}`).join('\n') + '\n\n';
  }

  if (supportTickets && supportTickets.length > 0) {
    combinedTranscriptsText += '--- RECENT SUPPORT TICKETS ---\n' +
      supportTickets.map(st => `[${st.created_at}] ${st.whatsapp_number} [${st.issue_category}]: ${st.message_body}`).join('\n');
  }

  if (!combinedTranscriptsText.trim()) {
    combinedTranscriptsText = 'No recent user chat transcripts found in database. Analyze baseline interactions for general fleet assistant usability.';
  }

  // 2. Fetch current core prompt from system_config (if available)
  // v1.72.1 (P2-6) — dual read: namespaced key first, legacy fallback.
  let currentCorePrompt = null;
  const storedCorePrompt = await readConfig(supabase, CONFIG_KEY_SAKA_CORE_PROMPT);

  if (storedCorePrompt) {
    currentCorePrompt = storedCorePrompt;
  }

  // Guard against unbounded prompt growth (Sentinel refinement feedback loop):
  // each run rewrites saka_core_prompt, so we bound both the input we feed back
  // and the size of what we persist.
  const MAX_CORE_PROMPT_CHARS = 6000;
  if (currentCorePrompt && currentCorePrompt.length > MAX_CORE_PROMPT_CHARS) {
    currentCorePrompt = `${currentCorePrompt.slice(0, MAX_CORE_PROMPT_CHARS)}\n...[truncated for analysis]`;
  }

  const prompt = `You are Saka Sentinel Worker, an expert AI prompt engineer and conversational analyst for Saka, a WhatsApp-first intelligent vehicle and asset management assistant operating internationally.

Analyze these recent customer conversation transcripts and support inquiries:
${combinedTranscriptsText}

Current System Core Prompt (if set):
${currentCorePrompt || 'Default Saka AI Core Prompt'}

Your Tasks:
1. Detect changing user conversation patterns, local slang/colloquialisms (e.g. Sheng, regional phrasing), or common drop-off points.
2. Extract ONLY durable, reusable learnings that would make Saka clearer and better at understanding these users.
3. NEVER rewrite, restate or replace the core prompt. NEVER propose changes to pricing, trials, billing, OTP/security, VIN/passbook rules or legal/compliance facts — those are engine-owned and immutable.
4. Learnings must be short imperative style rules (maximum 5, maximum 160 characters each). Example: "In Kenya, 'niaje' is a friendly greeting — treat it as small talk, not a task."

Return strictly a single valid JSON object matching this schema (no markdown asterisks or code fences):
{
  "insights": {
    "user_patterns": ["string"],
    "slang_detected": ["string"],
    "drop_off_points": ["string"],
    "key_improvements": ["string"]
  },
  "prompt_adjustments": "One-line summary of what was learned.",
  "learnings": ["short imperative rule", "another rule"]
}`;

  let parsedAnalysis = null;

  try {
    const rawText = await generateText({ prompt, jsonMode: true, maxTokens: 4096, temperature: 0.4, purpose: 'prompt_refinement' });
    if (rawText) {
      parsedAnalysis = parseJsonSafely(rawText);
    }
  } catch (aiErr) {
    console.warn('[Sentinel ConversationRefinement] DeepSeek failed:', aiErr.message);
  }

  if (!parsedAnalysis) {
    return {
      status: 'warning',
      message: 'Failed to generate refined prompt with DeepSeek AI',
      insights: null,
      saka_core_prompt_updated: false
    };
  }

  // v1.28.0 — APPEND-ONLY learnings. The trained core prompt is immutable code;
  // Sentinel can only add a bounded list of durable learnings. This removes the
  // whole-prompt-rewrite failure mode that let a stale refinement override the
  // VOICE LAW in October 2026.
  const nowIso = new Date().toISOString();
  const existingRefinement = currentCorePrompt && currentCorePrompt.includes(PROMPT_REFINEMENT_MARKER)
    ? currentCorePrompt.replace(PROMPT_REFINEMENT_MARKER, '')
    : '';
  const priorBullets = existingRefinement
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^-\s+/.test(line));
  const rawLearnings = Array.isArray(parsedAnalysis.learnings) && parsedAnalysis.learnings.length
    ? parsedAnalysis.learnings
    : (parsedAnalysis.prompt_adjustments ? [String(parsedAnalysis.prompt_adjustments)] : []);
  const cleanLearnings = rawLearnings
    .map((learning) => String(learning || '').replace(/\s+/g, ' ').trim())
    .filter((learning) => learning.length >= 8 && learning.length <= 200)
    .slice(0, SENTINEL_LEARNINGS_MAX)
    .map((learning) => `- ${learning}`);

  if (cleanLearnings.length === 0) {
    return {
      status: 'warning',
      message: 'Refinement produced no durable learnings; nothing was stored.',
      insights: parsedAnalysis.insights || null,
      saka_core_prompt_updated: false
    };
  }

  // v1.97.8 — dedupe BEFORE appending. The append-only loop used to repeat the
  // same lesson on every synthesis (live prompt 2026-11-14: 5 lessons ×3-4).
  // Case/whitespace-insensitive, newest occurrence wins, newest 5 survive.
  const mergedLearnings = dedupeLearningBullets([...priorBullets, ...cleanLearnings]);
  const header = `SENTINEL LIVE LEARNINGS (append-only, ${nowIso.slice(0, 10)}):`;
  const persistedPrompt = boundedRefinementBlock([header, ...mergedLearnings]);

  if (!refinementIsSafe(persistedPrompt)) {
    console.warn('[Sentinel ConversationRefinement] Refinement rejected by the content gate.');
    return {
      status: 'warning',
      message: 'Refinement rejected: it failed the prompt content gate.',
      insights: parsedAnalysis.insights || null,
      saka_core_prompt_updated: false
    };
  }

  // 3. Persist the bounded, content-gated learnings block.
  // v1.72.1 (P2-6) — dual write (namespaced + legacy) through the service.
  const configWrite = await writeConfig(supabase, CONFIG_KEY_SAKA_CORE_PROMPT, persistedPrompt, {
    updatedBy: 'sentinel_worker',
    updatedAt: nowIso
  });

  if (!configWrite.ok) {
    console.error('[Sentinel ConversationRefinement] Failed to upsert system_config:', configWrite.error);
  }

  // 4. Record insights inside conversation_analytics
  const periodStart = (transcripts && transcripts.length > 0 && transcripts[transcripts.length - 1].created_at)
    ? transcripts[transcripts.length - 1].created_at
    : new Date(Date.now() - 86400000).toISOString();

  const { error: analyticsErr } = await supabase
    .from('conversation_analytics')
    .insert([{
      period_start: periodStart,
      period_end: nowIso,
      insights: parsedAnalysis.insights || {},
      prompt_adjustments: parsedAnalysis.prompt_adjustments || 'Prompt refined by Sentinel Worker',
      created_at: nowIso
    }]);

  if (analyticsErr) {
    console.error('[Sentinel ConversationRefinement] Failed to insert conversation_analytics:', analyticsErr.message);
  }

  // 5. v1.28.8 — derive per-country communication styles from the same
  // transcripts (deterministic, zero AI tokens) so prompts mirror local tone.
  try {
    const countryLessonRows = deriveCountryLearnings(transcripts || []);
    if (countryLessonRows.length) { try { await upsertCountryLearnings({ supabase, rows: countryLessonRows }); } catch { } }
    const styles = deriveCountryCommStyles(transcripts || []);
    if (styles.length) {
      const saved = await upsertCountryCommStyles({ supabase, styles });
      if (!saved.ok) console.warn('[Sentinel ConversationRefinement] Country styles not persisted.');
    }
  } catch (styleErr) {
    console.warn('[Sentinel ConversationRefinement] Country style derivation skipped:', styleErr.message);
  }

  return {
    status: 'success',
    period_start: periodStart,
    period_end: nowIso,
    insights: parsedAnalysis.insights,
    prompt_adjustments: parsedAnalysis.prompt_adjustments,
    saka_core_prompt_updated: configWrite.ok
  };
}


/**
 * Helper to log system error to error_logs table.
 * v1.61.12 — the implementation moved to `services/systemErrors.js` so modules
 * that cannot import this worker (quizEngine, onboarding) can log incidents.
 * This re-export keeps every existing call site unchanged.
 */
export async function logSystemError(providedSupabase, error, route = 'unknown', context = null) {
  return logSystemErrorImpl(providedSupabase, error, route, context);
}

/**
 * Helper to log incoming or outgoing chat message to chat_transcripts table
 */
export async function logChatTranscript(providedSupabase, phoneNumber, sender, messageText) {
  try {
    const supabase = getSupabase(providedSupabase);
    await supabase.from('chat_transcripts').insert([{
      phone_number: phoneNumber,
      sender: sender,
      message_text: messageText,
      created_at: new Date().toISOString()
    }]);
  } catch (err) {
    console.error('[Sentinel Helper] Failed to log chat transcript:', err.message);
  }
}


// In-memory deduplication cache for Cloud Run alerts to avoid flooding Superadmin
const recentlyAlertedLogHashes = new Map();
const CLOUD_RUN_ALERT_TTL = 15 * 60 * 1000; // 15 minutes

// v1.19.1 — deployment artifacts (Cloud Run revision/traffic conflicts while a
// new revision rolls out) are not user-facing failures. Ignoring them keeps
// Sentinel health and Superadmin alerts signal-rich. v1.51.9 widened the
// classifier with the Ready/Waiting-for-revision condition family so a
// successful rollout can never surface as a SYSTEM_ERROR.
export const DEPLOY_NOISE_RE = /(version\s+'[^']+'\s+was\s+specified\s+but\s+current\s+version\s+is|Conflict\s+for\s+resource|traffic\s+was\s+specified\s+but\s+current\s+traffic|ready\s+condition\s+(?:status\s+)?(?:changed|updated)|waiting\s+for\s+revision|deploying\s+revision)/i;

// v1.51.9 — Cloud Run revision-rollout lifecycle wording (probe chatter, Ready
// condition, instance-not-started, CANCELLED handshakes) is rollout noise, not
// a user-facing failure. Exported so tests can assert both directions.
export const CLOUD_RUN_ROLLOUT_NOISE_RE = /(?:readiness|startup|liveness)\s+probe\s+failed|ready\s+condition|instance\s+was\s+not\s+started|connection\s+failed\s+with\s+status\s+cancelled|revision\s+[^'\s]+(?:\s+is)?\s+not\s+ready|container\s+failed\s+to\s+start/i;

/**
 * v1.23.2 / v1.51.9 — decode protobuf AuditLog byte arrays (Cloud Run deploy
 * noise is often stored as "data":[67,111,110,...] = "Conflict for resource …").
 * v1.51.9: printable-run extraction (runs of >= 4 printable bytes, control bytes
 * collapsed to one space) plus recursive nested-array decoding (bounded to 3
 * passes). Never throws; returns the original text unchanged on any failure.
 */
function printableRunsFromBytes(bytes) {
  const runs = [];
  let current = [];
  for (const byte of bytes) {
    if ((byte >= 32 && byte <= 126) || byte === 10 || byte === 9) {
      current.push(String.fromCharCode(byte));
    } else {
      if (current.length >= 4) runs.push(current.join(''));
      current = [];
    }
  }
  if (current.length >= 4) runs.push(current.join(''));
  return runs.join(' ');
}

export function decodeAuditByteArrays(text) {
  const raw = String(text || '');
  if (raw.length > 200000) return raw;
  let decoded = raw;
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    decoded = decoded.replace(/\[(?:\s*\d{1,3}\s*,)*\s*\d{1,3}\s*\]/g, (match) => {
      try {
        const bytes = match.slice(1, -1).split(',').map((n) => Number(n.trim()))
          .filter((n) => Number.isInteger(n) && n >= 0 && n <= 255);
        if (bytes.length < 4) return match;
        const printable = printableRunsFromBytes(bytes);
        if (!printable) return match;
        changed = true;
        return printable;
      } catch { return match; }
    });
    if (!changed) break;
  }
  return decoded;
}

/**
 * v1.51.9 — strip base64-ish runs and long repeated-character runs so protobuf
 * occurrences of the same rollout record resolve to one incident signature.
 */
function normalizeCloudRunSignature(text) {
  return String(text || '')
    .replace(/[A-Za-z0-9+/=]{24,}/g, ' ')
    .replace(/(.)\1{8,}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isDeployNoiseLog(text) {
  const raw = String(text || '');
  const decoded = decodeAuditByteArrays(raw);
  return DEPLOY_NOISE_RE.test(raw) || DEPLOY_NOISE_RE.test(decoded)
    || CLOUD_RUN_ROLLOUT_NOISE_RE.test(raw) || CLOUD_RUN_ROLLOUT_NOISE_RE.test(decoded);
}

export async function scanCloudRunAnomalies(providedSupabase) {
  const superadminPhone = process.env.SUPERADMIN_PHONE;
  if (!superadminPhone) return;

  const logs = await fetchCloudRunLogs(5);
  if (!logs || logs.length === 0) return;

  const supabase = getSupabase(providedSupabase);
  await ensureSentinelTables(supabase);

  // Clean up old deduplication entries
  const now = Date.now();
  for (const [hash, timestamp] of recentlyAlertedLogHashes.entries()) {
    if (now - timestamp > CLOUD_RUN_ALERT_TTL) {
      recentlyAlertedLogHashes.delete(hash);
    }
  }

  let noiseFilteredCount = 0;
  let firstNoisePhrase = null;

  for (const log of logs) {
    const isError = log.severity === 'ERROR' || log.severity === 'CRITICAL';
    const isTimeoutRisk = Number(log.httpRequest?.status || 0) >= 500;

    // Ignore benign INFO/NOTICE traffic (health checks, 200 webhooks) — this is
    // the noise source that produced false "AI-diagnosed errors".
    const status = Number(log.httpRequest?.status || 0);
    const severity = String(log.severity || '').toUpperCase();
    const isBenign = (severity === 'INFO' || severity === 'NOTICE' || severity === 'DEBUG') && status < 400;

    if (isBenign) continue;

    const logText = String(log.text || '').trim();
    if (!logText || logText === '{}' || logText === 'null' || logText === 'undefined') continue;
    // v1.51.9 — decode protobuf AuditLog byte arrays once so the classifier and
    // every persisted snippet operate on readable text, not opaque bytes.
    const readableText = decodeAuditByteArrays(logText) || logText;
    if (isDeployNoiseLog(logText)) {
      noiseFilteredCount += 1;
      if (!firstNoisePhrase) {
        firstNoisePhrase = (CLOUD_RUN_ROLLOUT_NOISE_RE.test(readableText) || CLOUD_RUN_ROLLOUT_NOISE_RE.test(logText))
          ? 'rollout lifecycle' : 'deploy conflict';
      }
      continue;
    }

    // v1.51.9 — fingerprint on the decoded, normalized text so every protobuf
    // occurrence of the same rollout record resolves to one signature.
    const signature = buildIncidentSignature(normalizeCloudRunSignature(readableText));
    const hashStr = `${log.severity}-${log.httpRequest?.status || 'no-status'}-${signature}`;
    if (recentlyAlertedLogHashes.has(hashStr)) continue;

    // v1.23.3 - resolved/suppressed incidents stay silent until they recur.
    if (await isIncidentSilenced(supabase, signature)) continue;

    if (isError || isTimeoutRisk) {
      recentlyAlertedLogHashes.set(hashStr, now);

      const snippet = `[Cloud Run Alert] Severity: ${log.severity} | Status: ${log.httpRequest?.status || 'N/A'} | Latency: ${log.httpRequest?.latency || 0}s\nMessage: ${readableText}`;
      
      // Log to chat_friction_logs
      try {
        await supabase.from('chat_friction_logs').insert([{
          user_phone: superadminPhone,
          session_id: 'cloud_run_saka_fleet',
          friction_type: 'SYSTEM_ERROR',
          transcript_snippet: snippet,
          detected_at: new Date().toISOString()
        }]);
      } catch (e) {
        console.warn('[scanCloudRunAnomalies] Could not insert to chat_friction_logs:', e.message);
      }

      // Log to error_logs
      try {
        await supabase.from('error_logs').insert([{
          error_message: readableText,
          stack_trace: JSON.stringify(log),
          route: log.httpRequest?.requestUrl || 'system',
          status: 'unresolved',
          created_at: new Date().toISOString()
        }]);
      } catch (e) {
        console.warn('[scanCloudRunAnomalies] Could not insert to error_logs:', e.message);
      }

      // Send WhatsApp Alert
      const metaPhoneId = process.env.META_PHONE_NUMBER_ID;
      const metaToken = process.env.META_WHATSAPP_TOKEN;
      if (metaPhoneId && metaToken) {
        const cleanPhone = superadminPhone.replace(/[^\d]/g, '');
        const waMessage = `🚨 *Sentinel Cloud Run Error Alert* ⚠️\n\n• *Service:* saka-fleet\n• *Severity:* ${log.severity}\n• *Latency / Status:* ${log.httpRequest?.status || 'N/A'} (${log.httpRequest?.latency || 0}s)\n• *Timestamp:* ${new Date(log.timestamp).toLocaleString()}\n• *Snippet:* "${(readableText || '').substring(0, 200)}"\n\n_Logged to chat_friction_logs. Text 'admin alerts' for full diagnostic._`;
        
        try {
          await fetch(`https://graph.facebook.com/v21.0/${metaPhoneId}/messages`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${metaToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              to: cleanPhone,
              type: 'text',
              text: { body: waMessage }
            })
          });
        } catch (waErr) {
          console.error('[scanCloudRunAnomalies] WhatsApp alert failed:', waErr.message);
        }
      }
    }
  }

  if (noiseFilteredCount > 0) {
    console.info(`[scanCloudRunAnomalies] Filtered ${noiseFilteredCount} deploy-noise log(s) (${firstNoisePhrase || 'deploy conflict'}).`);
  }
}


/**
 * Sentinel Autonomous Conversational Optimization Loop:
 * Scans recent chat logs for friction signatures (looping prompts 3+ times,
 * user frustration keywords, intent ambiguity), logs to chat_friction_logs,
 * and calls DeepSeek (deepseek-chat) under the Function Boundary Lock to upsert
 * active micro-rule patches in saka_dynamic_rules.
 */
export async function evaluateConversationalFriction(providedSupabase) {
  const supabase = getSupabase(providedSupabase);

  await ensureSentinelTables(supabase);

  // 1. Fetch recent chat history
  let { data: messages, error } = await supabase
    .from('chat_history')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(100);

  if (error || !messages || messages.length === 0) {
    const { data: transcripts } = await supabase
      .from('chat_transcripts')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100);

    if (transcripts && transcripts.length > 0) {
      messages = transcripts.map(t => ({
        user_phone: t.phone_number,
        role: t.sender === 'user' ? 'user' : 'assistant',
        message: t.message_text,
        created_at: t.created_at
      }));
    }
  }

  if (!messages || messages.length === 0) {
    return {
      status: 'success',
      message: 'No recent chat messages to analyze for friction.',
      friction_detected: 0,
      patches_created: 0,
      patches: []
    };
  }

  // 2. Group messages by user_phone
  const userChats = new Map();
  for (const m of messages) {
    const phone = m.user_phone;
    if (!phone) continue;
    if (!userChats.has(phone)) userChats.set(phone, []);
    userChats.get(phone).push(m);
  }

  const frustrationRegex = /\b(stuck|looping|loop|broken|bug|wrong|repeating|stop asking|already gave|already told|help me|stupid|not working|why are you|confused|frustrated|ridiculous)\b/i;
  // v1.51.9 — cut-off vocabulary so an unhealed incomplete answer is captured
  // before a user has to complain, mapped to its own friction type.
  const incompleteReplyRegex = /\b(?:incomplete|cut off|cut short|only half|where is the rest|finish your answer|not finished|didn'?t finish|did not finish|stopped mid)\b/i;
  const detectedFrictions = [];

  for (const [phone, chatList] of userChats.entries()) {
    chatList.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

    let botRepeatCount = 1;
    let lastBotMsg = null;
    let userRepeatCount = 1;
    let lastUserMsg = null;

    for (let i = 0; i < chatList.length; i++) {
      const item = chatList[i];
      const normText = (item.message || '').trim().toLowerCase().replace(/\s+/g, ' ');

      if (item.role === 'assistant' || item.role === 'model') {
        if (lastBotMsg && normText.length > 10 && normText === lastBotMsg) {
          botRepeatCount++;
          if (botRepeatCount >= 3) {
            const snippet = chatList.slice(Math.max(0, i - 5), i + 1)
              .map(c => `[${c.role}]: ${c.message}`).join('\n');
            detectedFrictions.push({ phone, type: 'LOOPING_PROMPTS', snippet, reason: 'Assistant repeated same prompt 3+ times.' });
            break;
          }
        } else {
          lastBotMsg = normText;
          botRepeatCount = 1;
        }
      } else if (item.role === 'user') {
        if (lastUserMsg && normText.length > 5 && normText === lastUserMsg) {
          userRepeatCount++;
          if (userRepeatCount >= 3) {
            const snippet = chatList.slice(Math.max(0, i - 5), i + 1)
              .map(c => `[${c.role}]: ${c.message}`).join('\n');
            detectedFrictions.push({ phone, type: 'LOOPING_PROMPTS', snippet, reason: 'User repeated identical message 3+ times.' });
            break;
          }
        } else {
          lastUserMsg = normText;
          userRepeatCount = 1;
        }

        if (frustrationRegex.test(item.message || '')) {
          const snippet = chatList.slice(Math.max(0, i - 4), i + 2)
            .map(c => `[${c.role}]: ${c.message}`).join('\n');
          detectedFrictions.push({ phone, type: 'USER_FRUSTRATION', snippet, reason: `User expressed frustration: "${item.message.slice(0, 80)}"` });
          break;
        }

        if (incompleteReplyRegex.test(item.message || '')) {
          const snippet = chatList.slice(Math.max(0, i - 4), i + 2)
            .map(c => `[${c.role}]: ${c.message}`).join('\n');
          detectedFrictions.push({ phone, type: 'INCOMPLETE_REPLY', snippet, reason: `User complained their reply was incomplete: "${item.message.slice(0, 80)}"` });
          break;
        }
      }
    }

    const fallbackMatches = chatList.filter(c =>
      (c.role === 'assistant' || c.role === 'model') &&
      /I am your Saka Fleet WhatsApp assistant\. How can I help/i.test(c.message || '')
    );
    if (fallbackMatches.length >= 3) {
      const snippet = chatList.slice(-6).map(c => `[${c.role}]: ${c.message}`).join('\n');
      detectedFrictions.push({ phone, type: 'INTENT_AMBIGUITY', snippet, reason: 'Assistant fell back to generic greeting 3+ times.' });
    }

    // Mega-prompt detector: any assistant turn asking 3+ questions at once is
    // the exact onboarding friction pattern that caused looped mega-prompts.
    const megaPrompt = chatList.find(c =>
      (c.role === 'assistant' || c.role === 'model') &&
      ((c.message || '').match(/\?/g) || []).length >= 3
    );
    if (megaPrompt) {
      const snippet = chatList.slice(-6).map(c => `[${c.role}]: ${c.message}`).join('\n');
      detectedFrictions.push({
        phone,
        type: 'MULTI_QUESTION_PROMPT',
        snippet,
        reason: 'Assistant asked 3+ questions in a single message (violates one-piece-at-a-time quiz protocol).'
      });
    }
  }

  if (detectedFrictions.length === 0) {
    return {
      status: 'success',
      message: 'No conversational friction signatures detected in recent logs.',
      friction_detected: 0,
      patches_created: 0,
      patches: []
    };
  }

  return await processFrictionPatches(supabase, detectedFrictions);
}

async function processFrictionPatches(supabase, detectedFrictions) {
  const patches = [];

  for (const friction of detectedFrictions) {
    try {
      // v1.16.2 — dedupe by (phone, type, snippet, 24h): the same frustrating
      // session must never inflate the health score or trigger repeated patches.
      const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { data: recent } = await supabase
        .from('chat_friction_logs')
        .select('id, transcript_snippet')
        .eq('user_phone', normalizeFrictionPhone(friction.phone))
        .eq('friction_type', friction.type)
        .gte('detected_at', sinceIso)
        .limit(20);
      const signature = String(friction.snippet || '').slice(0, 160);
      const duplicate = (recent || []).some((row) => String(row.transcript_snippet || '').slice(0, 160) === signature);
      if (duplicate) {
        console.log(`[Sentinel] Duplicate friction ignored for ${friction.phone} (${friction.type}).`);
        continue;
      }

      await supabase.from('chat_friction_logs').insert([{
        user_phone: normalizeFrictionPhone(friction.phone),
        session_id: `session_${friction.phone.replace(/[^\d]/g, '')}`,
        friction_type: friction.type,
        transcript_snippet: friction.snippet,
        // v1.98.5 — every Sentinel finding names its source (the tracker has
        // carried the column since v1.56.4; raw inserts left it null).
        source: 'sentinel',
        detected_at: new Date().toISOString()
      }]);
      // v1.58.14 - Sentinel is log-only by default: link the unresolved error
      // logs this friction relates to so admin friction done clears them.
      try {
        if (!isSentinelProposalsEnabled()) {
          const since = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
          const { data: errs } = await supabase.from('error_logs').select('id').eq('status', 'unresolved').gte('created_at', since).limit(10);
          const ids = (errs || []).map((r) => r.id);
          if (ids.length) {
            const { data: fr } = await supabase.from('chat_friction_logs').select('id').eq('user_phone', normalizeFrictionPhone(friction.phone)).eq('friction_type', friction.type).order('detected_at', { ascending: false }).limit(1);
            if (fr && fr.length) await supabase.from('chat_friction_logs').update({ error_log_ids: ids }).eq('id', fr[0].id);
          }
        }
      } catch { /* best-effort */ }
    } catch (logErr) {
      console.warn('[Sentinel Friction Log Warning]:', logErr.message);
    }

    // v1.55.1 — conversational response-mismatch → code diagnosis → PROP
    // proposal (flag-gated, read-only; the superadmin reviews before anything
    // runs — rules 16/18 intact).
    if ((friction.type === 'USER_FRUSTRATION' || friction.type === 'INCOMPLETE_REPLY') && isConversationDiagnosisEnabled()) {
      try {
        const diagnosis = await diagnoseConversationMismatch({ snippet: friction.snippet, frictionType: friction.type });
        if (diagnosis) {
          const proposal = await recordConversationProposal({
            supabase,
            phone: friction.phone,
            frictionType: friction.type,
            snippet: friction.snippet,
            diagnosis
          });
          if (proposal.ok) console.log(`[Sentinel] Conversation proposal ${proposal.code} drafted (PENDING_APPROVAL).`);
        }
      } catch (diagErr) {
        console.warn('[Sentinel conversation diagnosis]', diagErr.message);
      }
    }

    // v1.61.9 — rule minting is now gated by SENTINEL_PROPOSALS_ENABLED (default
    // off). Sentinel keeps detecting and logging friction (feeds the DeepEval
    // live cases), but prompt patches ship only through the A/B-verified
    // DeepEval healer — one verified source, no duplicate rules (rules 16/46).
    if (isSentinelProposalsEnabled()) {
    const optimizerPrompt = `You are the Saka Sentinel Micro-Rule Optimizer for Saka Fleet's conversational assistant.

CRITICAL FUNCTION BOUNDARY LOCK:
- You are ONLY permitted to formulate behavioral hints, tone adjustments, phrasing modifications, or clarification flows.
- You CANNOT alter or recommend changing core hardcoded rules, database structures, VIN locks, OTP email verification, or security checks.
- If friction stems from an immutable requirement (e.g., VIN chassis or OTP code), formulate a behavioral hint on how Saka can explain the requirement more clearly, warmly, and concisely to the user.

Conversational Friction Incident:
- User Phone: ${friction.phone}
- Friction Type: ${friction.type}
- Detection Context: ${friction.reason}
- Transcript Snippet:
${friction.snippet}

Tasks:
1. Identify the phrasing confusion or friction cause.
2. Produce a unique, descriptive snake_case rule_key (e.g., "clarify_vin_entry", "soothe_frustrated_user", "rephrase_mileage_prompt").
3. Formulate a concise patch_instruction (1-2 sentences) to inject into the Saka Assistant runtime system prompt as behavioral guidance.

Output ONLY valid JSON matching this schema:
{
  "rule_key": "string",
  "rule_description": "string",
  "patch_instruction": "string"
}`;

    let parsedPatch = null;

    try {
      const rawText = await generateText({ prompt: optimizerPrompt, jsonMode: true, maxTokens: 600, temperature: 0.4, purpose: 'friction_patch' });
      if (rawText) {
        parsedPatch = parseJsonSafely(rawText);
      }
    } catch (aiErr) {
      console.warn('[Sentinel evaluateConversationalFriction] DeepSeek error:', aiErr.message);
    }

    if (!parsedPatch || !parsedPatch.rule_key || !parsedPatch.patch_instruction) {
      const suffix = (friction.phone || 'user').replace(/[^\d]/g, '').slice(-4) || 'patch';
      if (friction.type === 'USER_FRUSTRATION') {
        parsedPatch = {
          rule_key: `soothe_frustration_${suffix}`,
          rule_description: 'Acknowledge user frustration and clarify questions concisely',
          patch_instruction: 'When user seems frustrated or confused, warmly acknowledge their input and state requirements clearly with concrete examples.'
        };
      } else if (friction.type === 'LOOPING_PROMPTS') {
        parsedPatch = {
          rule_key: `break_loop_${suffix}`,
          rule_description: 'Avoid repetitive prompt loops by guiding the user',
          patch_instruction: 'Avoid asking for the same information repeatedly; offer assistance or suggest typing in their vehicle details in one message.'
        };
      } else {
        parsedPatch = {
          rule_key: `clarify_intent_${suffix}`,
          rule_description: 'Disambiguate conversational inputs with numbered options',
          patch_instruction: 'When intent is ambiguous, present clear numbered menu options to help user navigate.'
        };
      }
    }

    if (parsedPatch && parsedPatch.rule_key && parsedPatch.patch_instruction) {
      const sanitizedKey = parsedPatch.rule_key.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 50);
      const instruction = parsedPatch.patch_instruction.trim();

      // v1.58.x — broaden the boundary lock beyond 5 literal phrases: a patch may
      // only EXPLAIN a requirement, never weaken a security/auth/VIN/OTP/schema
      // rule. v1.60.0 — the regex now lives in `patchViolatesBoundaryLock()` so
      // the DeepEval healer applies the exact same gate (single source).
      const violatesLock = patchViolatesBoundaryLock(instruction);
      if (!violatesLock) {
        const nowIso = new Date().toISOString();
        const { error: upsertErr } = await supabase
          .from('saka_dynamic_rules')
          .upsert({
            rule_key: sanitizedKey,
            rule_description: parsedPatch.rule_description || 'Sentinel-generated friction mitigation',
            patch_instruction: instruction,
            is_active: true,
            updated_at: nowIso
          }, { onConflict: 'rule_key' });

        if (!upsertErr) {
          patches.push({
            rule_key: sanitizedKey,
            rule_description: parsedPatch.rule_description,
            patch_instruction: instruction,
            friction_type: friction.type
          });
          try {
            const { data: newestRow } = await supabase.from("chat_friction_logs").select("id").eq("user_phone", normalizeFrictionPhone(friction.phone)).eq("friction_type", friction.type).order("detected_at", { ascending: false }).limit(1);
            const fid = newestRow && newestRow[0] ? newestRow[0].id : null;
            if (fid) await markFrictionDeployed(supabase, fid, "rule:" + sanitizedKey);
          } catch { }
        } else {
          console.error('[Sentinel Dynamic Rule Upsert Error]:', upsertErr.message);
        }
      }
    }
    }
  }

  return {
    status: 'success',
    friction_detected: detectedFrictions.length,
    patches_created: patches.length,
    patches
  };
}

export async function generateWeeklyFeaturePlan(providedSupabase) {
  const supabase = getSupabase(providedSupabase);

  const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  // 1. Ingest Weekly Transcripts
  const { data: recentTranscripts } = await supabase
    .from('chat_transcripts')
    .select('message_text')
    .eq('sender', 'user')
    .gte('created_at', oneWeekAgo)
    .limit(150);

  const { data: recentFriction } = await supabase
    .from('chat_friction_logs')
    .select('transcript_snippet, friction_type')
    .gte('detected_at', oneWeekAgo)
    .limit(50);

  if (!recentTranscripts || recentTranscripts.length < 5) {
    return { status: 'success', message: 'Not enough conversation data this week to synthesize a meaningful feature blueprint.' };
  }

  const rawCorpus = recentTranscripts.map(t => t.message_text).join('\n') + '\n' + 
                    (recentFriction || []).map(f => `[${f.friction_type}] ${f.transcript_snippet}`).join('\n');

  const horizonPrompt = `You are Sentinel Horizon, the evolutionary architect for Saka Fleet. 
Analyze the following raw WhatsApp chat transcripts and friction logs from the past week.
Identify recurring driver pain points, unhandled intents, feature requests, or slang that Saka doesn't yet support perfectly.

Synthesize the single most valuable feature proposal to make Saka Fleet the #1 vehicle management companion for everyday drivers.

Output ONLY valid JSON matching this schema:
{
  "proposal_code": "PROP-2026-XX-XX",
  "title": "string",
  "target_persona": "string",
  "driver_value_proposition": "string",
  "evidence_quotes": "string",
  "technical_spec": "string",
  "impact_score": number (1-10)
}

RAW CHAT DATA:
${rawCorpus.slice(0, 15000)}`;

  let parsedProposal = null;

  try {
    const rawText = await generateText({ prompt: horizonPrompt, jsonMode: true, maxTokens: 1200, temperature: 0.5, purpose: 'horizon_synthesis' });
    if (rawText) {
      parsedProposal = parseJsonSafely(rawText);
    }
  } catch (aiErr) {
    console.warn('[Sentinel Horizon] DeepSeek failed:', aiErr.message);
  }

  if (!parsedProposal || !parsedProposal.proposal_code) {
    return { status: 'error', message: 'Failed to synthesize feature plan from DeepSeek.' };
  }

  // 2. Insert into Supabase
  try {
    await supabase.from('weekly_feature_proposals').insert([{
      proposal_code: parsedProposal.proposal_code,
      title: parsedProposal.title,
      target_persona: parsedProposal.target_persona,
      driver_value_proposition: parsedProposal.driver_value_proposition,
      evidence_quotes: parsedProposal.evidence_quotes,
      technical_spec: parsedProposal.technical_spec,
      impact_score: parsedProposal.impact_score
    }]);
  } catch (err) {
    console.error('[Sentinel Horizon] DB Insert Error:', err.message);
    return { status: 'error', message: 'Synthesized plan but failed to save to database.' };
  }

  // 3. Dispatch to Superadmin
  const superadminPhone = process.env.SUPERADMIN_PHONE;
  if (superadminPhone) {
    const waMsg = `🌟 *Saka Sentinel Horizon — Weekly Feature Evolution* 🚀\n\nAnalyzed ${recentTranscripts.length} driver exchanges this week.\nTop Driver Feature Opportunity:\n\n💡 *${parsedProposal.title}*\n• *Why:* ${parsedProposal.evidence_quotes.substring(0, 100)}...\n• *Driver Value:* ${parsedProposal.driver_value_proposition}\n• *Impact:* ${parsedProposal.impact_score}/10\n\n_Text "admin proposals" to review._`;
    try {
      const token = process.env.META_WHATSAPP_TOKEN;
      const phoneNumberId = process.env.META_PHONE_NUMBER_ID;
      const cleanPhone = superadminPhone.replace(/[^\d]/g, '');
      if (token && phoneNumberId && cleanPhone) {
        await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messaging_product: 'whatsapp', to: cleanPhone, type: 'text', text: { body: waMsg } })
        });
      }
    } catch {}
  }

  return { status: 'success', message: `✅ Sentinel Horizon generated blueprint: ${parsedProposal.title}` };
}

/* ------------------------------------------------------------------ */
/* Real-time conversational flow recovery (v1.7.7)                     */
/* ------------------------------------------------------------------ */

/**
 * Dispatch an approved Meta template message (business-initiated; delivers
 * outside the 24-hour customer-service window). 'variables' are the ordered
 * body parameters ({ type: 'text', text }). v1.87.1 — the POST lives in
 * `metaMessenger.sendWhatsAppTemplate` so every sender shares one transport
 * (rule 55); this wrapper keeps the historical signature for existing callers.
 */
export async function sendWhatsAppTemplateMessage(toPhone, templateName, { languageCode = 'en', variables = [], buttons = [] } = {}) {
  return sendWhatsAppTemplate(toPhone, templateName, { languageCode, variables, buttons });
}

/**
 * Dispatch a plain WhatsApp text through the Meta Cloud API.
 * Used for proactive Sentinel nudges (not replies).
 *
 * v1.63.0 - when 'kind' names a registered proactive kind AND its
 * META_TPL_<KIND> template is configured, the message rides the approved
 * template (delivers outside the 24-hour window). Otherwise the text path
 * below is byte-identical to the pre-v1.63.0 behaviour (sec 182).
 */
export async function sendProactiveWhatsApp(toPhone, text, kind = null, templateVars = null) {
  const mode = kind ? resolveProactiveMode({ kind, templateVars }) : { mode: 'text' };
  if (mode.mode === 'template') {
    const templateSent = await sendWhatsAppTemplateMessage(toPhone, mode.templateName, { variables: mode.variables || [] });
    if (templateSent) return true;
    // Fall through: the text path still delivers inside the 24-hour window.
  }

  // v1.82.0 (Phase 21) — the text transport lives in metaMessenger.js so the
  // dashboard OTP sender and this worker can never drift (rule 55).
  return sendWhatsAppText(toPhone, text);
}

/**
 * Real-time stall monitor: scans durable chat_sessions for active quizzes that
 * have not progressed within SENTINEL_STALL_MINUTES and sends ONE AI-rendered
 * recovery nudge (max SENTINEL_MAX_NUDGES per session).
 *
 * This is the live counterpart to the post-hoc friction evaluator: it rescues
 * users who are stuck mid-flow (the Oct-2026 "expense trap" class of bug).
 */
export async function monitorActiveConversations(providedSupabase, { sendFn = null } = {}) {
  const supabase = getSupabase(providedSupabase);
  const stallMinutes = Number(process.env.SENTINEL_STALL_MINUTES || 15);
  const maxNudges = Number(process.env.SENTINEL_MAX_NUDGES || 2);
  const cutoff = new Date(Date.now() - stallMinutes * 60 * 1000).toISOString();

  let rows = [];
  try {
    const { data, error } = await supabase
      .from('chat_sessions')
      .select('phone_number,state,updated_at')
      .lt('updated_at', cutoff)
      .order('updated_at', { ascending: true })
      .limit(50);
    if (error) {
      console.warn('[Sentinel monitor] chat_sessions query failed:', error.message);
      return { status: 'error', stalled: 0, nudged: 0, error: error.message };
    }
    rows = data || [];
  } catch (err) {
    console.warn('[Sentinel monitor] unexpected error:', err.message);
    return { status: 'error', stalled: 0, nudged: 0, error: err.message };
  }

  let nudged = 0;
  let inspected = 0;
  // v1.98.12 — the processor injects the budget-guarded sender (index.js) so a
  // stall nudge can never bypass the per-phone proactive cap; the direct
  // transport stays the default for the cron endpoint and tests.
  const sender = typeof sendFn === 'function' ? sendFn : sendProactiveWhatsApp;

  for (const row of rows) {
    try {
      const state = row.state || {};
      const session = state.session || {};
      const quiz = session.quiz || state.quiz || null;
      if (!quiz) continue;

      // Under-way quizzes only (finished/cancelled flows have no quiz object).
      inspected += 1;

      const recovery = state.recovery || {};
      if ((recovery.nudges || 0) >= maxNudges) continue;
      if (recovery.lastNudgedAt && Date.now() - new Date(recovery.lastNudgedAt).getTime() < stallMinutes * 60 * 1000) {
        continue;
      }

      const phone = row.phone_number;
      const { data: profile } = await supabase
        .from('profiles')
        .select('preferred_language, unit_system')
        .eq('phone_number', phone)
        .maybeSingle();

      const countryInfo = detectCountryFromPhone(phone);
      const language = profile?.preferred_language || 'English';
      const field = getCurrentQuizField(quiz, { profile, countryInfo, language });

      const nudgeText = await composeMessage({
        purpose: 'conversation_stall_nudge',
        facts: {
          flow: quiz.flow,
          phase: quiz.phase,
          idleMinutes: stallMinutes,
          pendingQuestion: field ? { label: field.label, hint: field.hint } : null,
          isConfirmPhase: quiz.phase === 'confirm',
          extractionFailures: Number(quiz.extractionFailures || 0),
          instruction: quiz.phase === 'confirm'
            ? 'In ONE short friendly message, remind the user they were confirming their draft. Ask them to reply YES/CONFIRM to save or Cancel to discard. Do not claim anything was saved.'
            : 'In ONE short friendly message, check whether the user is still there, repeat ONLY the pending question if one exists, and offer Restart or Cancel. Do not claim anything was saved.'
        },
        language,
        countryInfo,
        profile,
        fallbackText: field
          ? `Still there? When you're ready: ${field.label} — ${field.hint} (Reply Restart or Cancel.)`
          : quiz.phase === 'confirm'
            ? 'Still there? Reply YES to confirm and save, or Cancel to discard your draft.'
            : 'Still there? Reply to continue, or type Restart / Cancel.'
      });

      const sent = await sender(phone, nudgeText);
      if (!sent) continue;

      // v1.32.3 — the nudge is a real assistant turn: persist it to the
      // conversation history so the next model prompt sees exactly what the user
      // saw. It used to live only in chat_transcripts, so the model answered
      // "one step away" without knowing a nudge had ever been sent.
      try {
        await saveChatMessage(supabase, phone, 'model', nudgeText);
      } catch { /* history is best-effort */ }

      const nudgesSoFar = (recovery.nudges || 0) + 1;
      // v1.32.3 — the LAST nudge also releases the stalled draft. Two nudges plus
      // the idle window is proof the flow is abandoned; keeping it alive made the
      // draft swallow every follow-up question the user asked afterwards.
      const releaseQuiz = nudgesSoFar >= maxNudges;
      const newState = {
        ...state,
        ...(releaseQuiz ? { quiz: null } : {}),
        session: releaseQuiz
          ? {
            ...session,
            quiz: null,
            lastAbandonedQuiz: {
              flow: quiz.flow || null,
              phase: quiz.phase || null,
              reason: 'sentinel_stall_release',
              at: new Date().toISOString()
            }
          }
          : session,
        recovery: {
          nudges: nudgesSoFar,
          lastNudgedAt: new Date().toISOString(),
          lastFlow: quiz.flow,
          lastPhase: quiz.phase,
          releasedAt: releaseQuiz ? new Date().toISOString() : recovery.releasedAt
        }
      };

      await supabase
        .from('chat_sessions')
        .update({ state: newState, updated_at: new Date().toISOString() })
        .eq('phone_number', phone);

      try {
        await supabase.from('chat_transcripts').insert([{
          phone_number: phone,
          sender: 'assistant',
          message_text: nudgeText,
          created_at: new Date().toISOString()
        }]);
      } catch {}

      const extractionFailures = Number(quiz.extractionFailures || 0);
      const frictionType = extractionFailures >= 2 ? 'EXTRACTION_ERROR' : 'CONVERSATION_STALL';
      try {
        // v1.98.5 — nudge #1 and nudge #2 are ONE stall, not two findings: a
        // 2 h (phone + type) dedupe keeps the friction list honest (live
        // 2026-11-22 inserted both rows for the same stalled confirm draft).
        const dedupeSince = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        const { data: recentStall } = await supabase
          .from('chat_friction_logs')
          .select('id')
          .eq('user_phone', normalizeFrictionPhone(phone))
          .eq('friction_type', frictionType)
          .gte('detected_at', dedupeSince)
          .limit(1);
        if (!recentStall || recentStall.length === 0) {
          await supabase.from('chat_friction_logs').insert([{
            user_phone: normalizeFrictionPhone(phone),
            session_id: `session_${String(phone).replace(/[^\d]/g, '')}`,
            friction_type: frictionType,
            transcript_snippet: `Stalled ${stallMinutes}m in ${quiz.flow}/${quiz.phase}. Pending: ${field?.label || 'confirm draft'}. Nudge #${newState.recovery.nudges}. Extraction failures: ${extractionFailures}.`,
            source: 'sentinel',
            detected_at: new Date().toISOString()
          }]);
        }
      } catch {}

      nudged += 1;
    } catch (err) {
      console.warn('[Sentinel monitor] Failed to nudge a stalled session:', err.message);
    }
  }

  return { status: 'success', inspected, stalled: rows.length, nudged };
}

export default {
  monitorActiveConversations,
  sendProactiveWhatsApp,
  sendWhatsAppTemplateMessage
};

