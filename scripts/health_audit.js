/**
 * Saka Fleet — One-command health audit (v1.16.2)
 * ------------------------------------------------
 * Read-only. Runs the stateless suites, lints the CI workflows, snapshots the
 * pipeline/DB state and prints one report. Never writes to the database.
 *
 * Usage: npm run health
 */

import { spawnSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { auditEnv, envTemplateKeys } from '../src/services/envAudit.js';

const STATLESS_SUITES = [
  'test_trial_unbind.js',
  // v1.63.0 - proactive template registry (11 kinds, env-gated, byte-identical fallback).
  'test_proactive_templates.js',
  // v1.96.0 - superadmin template test-fire probe + reply-button audit (stateless).
  'test_template_testfire.js',
  'test_vehicle_compliance.js',
  // v1.84.0 — Phase 23: the private vehicle-document vault (upload, dedupe,
  // Free file-less rows, list, delete, signed links, wipe carriers).
  'test_vehicle_documents.js',
  'test_driver_profile_onboarding.js',
  'test_dunning_reengagement.js',
  'test_revision_guard.js',
  'test_followups.js',
  'test_subscription_billing.js',
  // v1.70.0 — per-purpose tier overrides (mechanical -> Haiku, canary-honored intent_classify).
  'test_phase6_purpose_tiers.js',
  'test_trial_engine.js',
  'test_agent_training.js',
  // v1.52.0 — the user's own data (expiries, trial, compliance) rides every snapshot.
  'test_user_data_access.js',
  // v1.52.1 — conversational-first ratchet: no new canned user-facing replies.
  'test_no_canned_replies.js',
  // v1.54.1 — universal OCR normalization (amounts, currency symbols, plates).
  'test_ocr_normalizer.js',
  // v1.54.3 — conversation compliance harness (persona laws + fallback lint).
  'test_conversation_compliance.js',
  // v1.55.0 — the unsaved draft is visible to the model (secret-free memory).
  'test_conversation_memory.js',
  // v1.55.1 — response-mismatch diagnosis sanitizer (proposal guardrail).
  'test_conversation_diagnosis.js',
  // v1.56.0 — current odometer/mileage answers come from the vehicle record.
  'test_odometer_answer.js',
  // v1.56.4 - friction-point tracker (pending/deployed + 4h auto-clear + log).
  'test_friction_tracker.js',
  // v1.98.12 - proactive budget: per-phone 2/day cap + once-per-day breaker.
  'test_proactive_budget.js',
  // v1.57.0 - per-country learning buckets (Uganda != Italy).
  'test_country_learnings.js',
  // v1.57.1 - coupon false-positive + trial capacity regressions.
  'test_v1571.js',
  // v1.58.3 - cross-vehicle ledger scoping + one-line plate routing.
  'test_v1583.js',
  // v1.58.25 - compliance capture: owner self-documents, partial asks, merges.
  'test_compliance_capture.js',
  // v1.58.8 - OTP-gated profile wipe (clean sign-up).
  'test_profile_wipe.js',
  // v1.91.0 — Phase 28A: superadmin write actions (impersonate, reset,
  // extend-trial, passbook, facilitate-transfer, email) — all stateless.
  'test_dashboard_admin.js',
  // v1.58.10 - autonomous customer care (tickets + inbound-email relay).
  'test_customer_care.js',
  // v1.58.5 - bi-weekly Sentinel deep audit (checks + proposal minting + idempotency).
  'test_deep_audit.js',
  // v1.24.2 — the wipe registry and its TRUNCATE SQL must never drift apart.
  'test_db_reset_scope.js',
  // v1.24.4 — operator status probes (public vs secret-gated payloads).
  'test_status_probe.js',
  // v1.25.0 — engine-owned product answers (pricing bound to the tier matrix).
  'test_product_qa.js',
  // v1.25.1 — slow-turn ack copy rotation + anti-spam floor.
  'test_turn_ack.js',
  // v1.25.2 — architecture/README drift guard (version + knob defaults).
  'test_doc_sync.js',
  // v1.28.0 — typo tolerance, contact-save nudge and generated knowledge docs.
  'test_text_normalizer.js',
  'test_contact_nudge.js',
  'test_kb_docs.js',
  // v1.28.2 — Anthropic thinking/truncation guard.
  'test_anthropic_payload.js',
  // v1.28.7 — PDF glyph safety (valid PDF, no emoji tofu, nullish data safe).
  'test_pdf_engine.js',
  // v1.28.8 — abandoned-cart + post-expiry ladders and country comm styles.
  'test_recovery_ladders.js',
  // v1.28.9 — every asset kind's metric profile (odometer vs hours, litres vs kWh).
  'test_asset_metrics.js',
  // v1.29.0 — Apex report builders (ledgers, deep-dive, portfolio, driver performance).
  'test_report_builders.js',
  // v1.30.0 — exhaustive expense catalog (real chats, asset-kind menus, badges).
  'test_expense_catalog.js',
  // v1.31.0 — reminder/earning/compliance/attribute catalogs + demo seed payload.
  'test_variable_catalogs.js',
  'test_demo_seed.js',
  // v1.32.0 — branded short links (PDF reports, checkout URLs).
  'test_link_shortener.js',
  // v1.32.4 — env/secret parity: registry ≡ .env.example, no value ever leaks.
  'test_env_audit.js',
  // v1.33.0 — editable ledger: detectors, whitelist, audit + restore round-trip.
  'test_entry_ledger.js',
  // v1.59.7 - labels on every entry (receipts, reminders, odometer readings).
  'test_labels_everywhere.js',
  // v1.34.0 — narrative draft engine: deterministic one-sentence records.
  'test_narrative_draft.js',
  // v1.36.0 — record answers: deterministic ledger Q&A (sum/count/avg/list).
  'test_record_answers.js',
  // v1.39.0 — marketing site contract + web onboarding handshake.
  'test_landing_static.js',
  'test_web_onboarding.js',
  // v1.58.14 - duplicate website signup prevention (phone variants + email).
  'test_duplicate_signup.js',
  // v1.58.14 - Sentinel proposals master switch + log-only findings.
  'test_sentinel_policy.js',
  // v1.58.14 - Resend inbound email (Svix verify + ticket + care ping).
  'test_inbound_email.js',
  // v1.58.15 - document retention (receipt delete, prunes, wipe images).
  'test_document_retention.js',
  // v1.58.18 - care console (worker role, lifecycle, threading, audit).
  'test_care_worker.js',
  // v1.58.26 - launch award: first 50 welcome trials get 6 months, then the default flow.
  'test_launch_award.js',
  // v1.60.0 — DeepEval-style conversation judge: criteria, gates, corpus, healing.
  'test_conv_eval.js',
  // v1.61.0 — global synthetic scenario generator: buckets, prompts, sanitizer, writes.
  'test_synthetic_cases.js',
  // v1.61.2 — driver-document read/confirm lane (PSV live friction, 2026-11-05).
  'test_driver_compliance_answers.js',
  // v1.61.12 — every incident reaches error_logs; silent-catch ratchet.
  'test_error_logging.js',
  // v1.87.2 — Resend quota detection, one-per-UTC-day marker + superadmin alert.
  'test_resend_quota.js',
  // v1.61.14 — per-user context cache (built at chat initiation, TTL + invalidation).
  'test_user_context_cache.js',
  // v1.61.15 — trial capacity (15-asset walk, lapse-on-read) + eval spend controls.
  'test_trial_capacity.js',
  'test_eval_spend.js',
  // v1.61.16 — coupon integrity (canonical creation, binding, atomic claims).
  'test_coupon_integrity.js',
  // v1.61.17 — asset_type CHECK (legacy-constraint proof) + confirm-gate pollution.
  'test_asset_type_check.js',
  // v1.62.0 — DeepSeek off-peak schedule: windows, CLI gates, discount accounting.
  'test_deepseek_schedule.js',
  // v1.64.0 — unified session.pending: registry, resolver, truth table, shim.
  'test_pending_state.js',
  // v1.73.4 — inbound template buttons/lists: shapes, D1 registry, A1 diagnostic.
  'test_interactive_reply.js',
  // v1.79.0 — Phase 18: voice notes → Speech-to-Text (payload, languages, guards).
  'test_stt_service.js',
  // v1.80.0 — Phase 19: Amina (pre-gate, investigation loop, resolve/escalate)
  // + her learning loop + the analytics math (tyre wear, cost per km).
  'test_care_ai.js',
  'test_care_learning.js',
  'test_vehicle_analytics.js',
  // v1.74.0 — Phase 13 dashboard foundation: flag gate, hashed tokens, TTLs,
  // attempts cap, single-use links, 30-day sessions, cookie contract.
  'test_dashboard.js',
  // v1.81.0 — Phase 20: the CSV bulk import engine (parser, validation classes,
  // the one-read dedupe, the chunked insert shape, rule-26 source pin).
  'test_csv_import.js',
  // v1.78.0 — Phase 17: conversational superadmin agent + legacy profile backfill.
  'test_admin_agent.js',
  'test_profile_backfill.js'
];

const WORKFLOW_DIR = '.github/workflows';
let failures = 0;

function section(title) {
  console.log(`\n=== ${title} ===`);
}

function ok(label, detail = '') {
  console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
}

function bad(label, detail = '') {
  failures += 1;
  console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
}

/** v1.25.7 — advisory finding: visible, but never fails the audit. */
function warn(label, detail = '') {
  console.log(`  ⚠️ ${label}${detail ? ` — ${detail}` : ''}`);
}

function runSuite(file) {
  const res = spawnSync(process.execPath, ['--env-file=.env', file], { encoding: 'utf8' });
  const output = `${res.stdout || ''}${res.stderr || ''}`;
  const passed = res.status === 0 && /assertions passed|TESTS PASSED|PART 1 OK/i.test(output);
  const match = output.match(/(\d+)\s+(?:assertions passed|assertions)/i);
  if (passed) ok(file, match ? `${match[1]} assertions` : 'green');
  else bad(file, output.split('\n').filter((l) => /fail|error/i.test(l)).slice(-1)[0] || `exit ${res.status}`);
}

function lintWorkflows() {
  if (!fs.existsSync(WORKFLOW_DIR)) return bad('workflow lint', 'missing .github/workflows');
  for (const name of fs.readdirSync(WORKFLOW_DIR)) {
    if (!name.endsWith('.yml') && !name.endsWith('.yaml')) continue;
    const full = path.join(WORKFLOW_DIR, name);
    const buffer = fs.readFileSync(full);
    const text = buffer.toString('utf8');
    if (buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
      bad(`${name} lint`, 'UTF-8 BOM breaks GitHub Actions parsing');
      continue;
    }
    if (/[^\x00-\x7F]/.test(text)) {
      bad(`${name} lint`, 'non-ASCII characters risk GitHub parsing');
      continue;
    }
    const trailingSlashPath = /^\s{10,}[\w./-]+\/\s*$/m.test(text);
    if (trailingSlashPath) {
      bad(`${name} lint`, 'artifact path entry must not end with "/" (use "/**")');
      continue;
    }
    ok(`${name} lint`, 'BOM-free, ASCII, artifact paths safe');
  }
}

/**
 * v1.32.4 — env parity: missing REQUIRED keys are red, missing recommended are
 * amber, and registry/template drift is red (names only, never a value).
 */
function envParity() {
  try {
    const templateKeys = envTemplateKeys();
    const audit = auditEnv(process.env, { templateKeys });
    if (audit.missingRequired.length) bad('env required keys', audit.missingRequired.join(', '));
    else ok('env required keys', `${audit.presentCount}/${audit.totalKeys} registered set`);
    if (audit.missingRecommended.length) warn('env recommended keys', audit.missingRecommended.join(', '));
    if (audit.templateDrift.length) bad('env registry drift', `${audit.templateDrift.length} registered knob(s) missing from .env.example`);
    if (audit.undocumentedTemplate.length) bad('env template drift', audit.undocumentedTemplate.join(', '));
    if (audit.placeholders.length) warn('env template values', audit.placeholders.join(', '));
    ok('env fingerprint', audit.fingerprint);
  } catch (err) {
    bad('env parity', err.message);
  }
}

async function dbSnapshot() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return bad('DB snapshot', 'credentials missing');
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  try {
    const proposals = await supabase
      .from('remediation_proposals')
      .select('proposal_code,status,approval_kind,attempts,created_at')
      .order('created_at', { ascending: false })
      .limit(3);
    if (proposals.error) throw proposals.error;
    const latest = (proposals.data || [])[0];
    if (latest) ok('latest proposal', `${latest.proposal_code} ${latest.status}${latest.approval_kind ? ` (${latest.approval_kind})` : ''}`);
    else ok('latest proposal', 'none yet');

    const audit = await supabase
      .from('sentinel_audit_runs')
      .select('run_date,health_score,error_count,friction_count,last_scanned_at')
      .order('created_at', { ascending: false })
      .limit(1);
    const row = (audit.data || [])[0];
    if (row) ok('Sentinel', `health ${row.health_score}, ${row.error_count} error(s), ${row.friction_count} friction, scanned ${row.last_scanned_at}`);

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const friction = await supabase.from('chat_friction_logs').select('id', { count: 'exact', head: true }).gte('detected_at', since);
    ok('friction (24h)', String(friction.count ?? 0));

    const followups = await supabase.from('pending_followups').select('id', { count: 'exact', head: true }).eq('status', 'pending');
    ok('pending follow-ups', String(followups.count ?? 0));

    const pastDue = await supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('subscription_status', 'PAST_DUE');
    ok('past-due accounts', String(pastDue.count ?? 0));
  } catch (err) {
    bad('DB snapshot', err.message);
  }
}

function gitState() {
  try {
    const branch = execSync('git rev-parse --abbrev-ref HEAD', { encoding: 'utf8' }).trim();
    const head = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
    const dirty = execSync('git status --porcelain', { encoding: 'utf8' }).trim();
    ok('git', `${branch} @ ${head}${dirty ? ' (uncommitted changes)' : ' (clean)'}`);
    // v1.25.7 — field-work guard: warn when this checkout is behind origin/main
    // (cline.bot or another operator shipped fixes that are not pulled yet).
    try {
      execSync('git fetch --quiet origin main', { encoding: 'utf8', stdio: 'ignore', timeout: 15000 });
      const behind = Number(execSync('git rev-list --count HEAD..origin/main', { encoding: 'utf8' }).trim());
      if (behind > 0) warn('branch sync', `local is ${behind} commit(s) behind origin/main - run npm run sync:origin`);
      else ok('branch sync', 'up to date with origin/main');
    } catch {
      warn('branch sync', 'origin/main not reachable (offline or no remote)');
    }
  } catch (err) {
    bad('git', err.message);
  }
}

function releaseTracker() {
  try {
    const archPath = 'SAKA_FLEET_ARCHITECTURE.md';
    const arch = fs.readFileSync(archPath, 'utf8');
    const m = arch.match(/\*\*Version:\*\*\s*([0-9]+\.[0-9]+\.[0-9]+)/);
    if (!m) { bad('release tracker', 'Version line missing'); return; }
    execSync('git ls-files --error-unmatch ' + archPath, { encoding: 'utf8' });
    ok('release tracker', 'v' + m[1] + ' (architecture tracker committed)');
  } catch (err) { bad('release tracker', err.message); }
}
async function main() {
  console.log('🩺 SAKA FLEET HEALTH AUDIT');
  section('Stateless suites');
  for (const suite of STATLESS_SUITES) runSuite(suite);

  section('Workflow lint');
  lintWorkflows();

  section('Git state');
  gitState();
  releaseTracker();

  section('Env parity');
  envParity();

  section('Pipeline & DB snapshot');
  await dbSnapshot();

  console.log(`\n${failures === 0 ? '🎉 ALL HEALTH CHECKS PASSED' : `❌ ${failures} HEALTH CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('❌ Health audit crashed:', err.message);
  process.exit(1);
});
