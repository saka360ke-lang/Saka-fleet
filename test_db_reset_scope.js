import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESET_TABLES, PRESERVED_TABLES, resetBackupFilename } from './scripts/reset-db.js';

/**
 * Targeted suite: database slate reset scope invariants (v1.14.2).
 * Stateless — inspects the reset registry and its TRUNCATE SQL text only.
 * No database rows are created or deleted, so no cleanup is required.
 */

let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error(`❌ ${msg}`);
  passed += 1;
  console.log(`✅ ${msg}`);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const scriptSource = fs.readFileSync(path.join(here, 'scripts', 'reset-db.js'), 'utf8');

function truncateBlock() {
  const match = scriptSource.match(/TRUNCATE TABLE([\s\S]*?)RESTART IDENTITY CASCADE;/);
  return match ? match[1] : '';
}

function run() {
  console.log('--- Test 1: registry integrity ---');
  assert(Array.isArray(RESET_TABLES) && RESET_TABLES.length > 0, 'RESET_TABLES is populated');
  assert(Array.isArray(PRESERVED_TABLES) && PRESERVED_TABLES.length > 0, 'PRESERVED_TABLES is populated');
  assert(new Set(RESET_TABLES).size === RESET_TABLES.length, 'RESET_TABLES has no duplicates');
  assert(new Set(PRESERVED_TABLES).size === PRESERVED_TABLES.length, 'PRESERVED_TABLES has no duplicates');
  const overlap = RESET_TABLES.filter((t) => PRESERVED_TABLES.includes(t));
  assert(overlap.length === 0, `wipe and preserve scopes are disjoint (${overlap.join(', ') || 'no overlap'})`);

  console.log('--- Test 2: required operational tables are wiped ---');
  for (const table of [
    'profiles', 'vehicles', 'vin_registry', 'chat_sessions', 'superadmin_sessions',
    'ai_usage_logs', 'support_tickets', 'exchange_rates_cache', 'admin_audit_logs',
    'trial_sessions', 'subscriptions', 'usage_counters', 'paystack_webhook_events',
    'receipts', 'dashboard_sessions', 'vehicle_documents', 'admin_impersonations'
  ]) {
    assert(RESET_TABLES.includes(table), `${table} is in the wipe scope`);
  }

  console.log('--- Test 3: boot-critical config + governance ledger are preserved ---');
  for (const table of [
    'system_config', 'compliance_catalog', 'sentinel_audit_runs',
    'remediation_proposals', 'weekly_feature_proposals',
    'ai_model_registry', 'model_eval_runs'
  ]) {
    assert(PRESERVED_TABLES.includes(table), `${table} is preserved`);
    assert(!RESET_TABLES.includes(table), `${table} is not in the wipe scope`);
  }

  console.log('--- Test 4: TRUNCATE SQL matches the registry ---');
  const block = truncateBlock();
  assert(Boolean(block), 'global TRUNCATE block found in scripts/reset-db.js');
  for (const table of RESET_TABLES) {
    assert(block.includes(`public.${table}`), `TRUNCATE covers public.${table}`);
  }
  for (const table of PRESERVED_TABLES) {
    assert(!block.includes(`public.${table}`), `TRUNCATE excludes public.${table}`);
  }

  console.log('--- Test 5: backup filename is filesystem-safe ---');
  const name = resetBackupFilename(new Date('2026-10-29T12:34:56.789Z'));
  assert(/^reset-backup-[\w.-]+\.json$/.test(name), `backup filename is safe (${name})`);
  assert(!name.includes(':'), 'backup filename has no colons');

  console.log('--- Test 6: targeted-phone cascade clears owner_id-keyed rows too ---');
  for (const table of ['subscriptions', 'trial_sessions', 'usage_counters']) {
    assert(
      scriptSource.includes(`DELETE FROM public.${table} WHERE owner_id IN (SELECT id FROM public.profiles`),
      `targeted cascade deletes ${table} by owner_id before the profile is removed`
    );
  }
  assert(
    scriptSource.includes("DELETE FROM public.web_onboard_otps WHERE phone IN"),
    'targeted cascade deletes web_onboard_otps by phone'
  );
  assert(
    scriptSource.includes('DELETE FROM public.dashboard_sessions WHERE owner_id IN (SELECT id FROM public.profiles WHERE phone_number IN'),
    'targeted cascade deletes dashboard_sessions by owner_id (v1.74.0)'
  );

  console.log('--- Test 7: dashboard session role is part of the provisioned schema (v1.76.0) ---');
  const provisionSource = fs.readFileSync(path.join(here, 'scripts', 'provision_staging_schema.js'), 'utf8');
  const dashboardSource = fs.readFileSync(path.join(here, 'src', 'services', 'dashboard.js'), 'utf8');
  const migrationSource = fs.readFileSync(path.join(here, 'scripts', 'run_dashboard_role_migration.js'), 'utf8');
  for (const [name, source] of [['provisioning', provisionSource], ['boot DDL', dashboardSource], ['migration', migrationSource]]) {
    assert(
      source.includes('session_role text NOT NULL DEFAULT'),
      `${name} carries session_role with an owner default (existing rows never need a backfill)`
    );
  }
  assert(
    dashboardSource.includes('ADD COLUMN IF NOT EXISTS session_role'),
    'the boot DDL adds the role idempotently to a table created before v1.76.0'
  );

  console.log('--- Test 7b: the drip-feed feature-tip columns are schema carriers (v1.95.0) ---');
  const subscriptionSchemaSource = fs.readFileSync(path.join(here, 'src', 'db', 'subscriptionSchema.js'), 'utf8');
  const trialSchemaSource = fs.readFileSync(path.join(here, 'src', 'services', 'trialSchema.js'), 'utf8');
  const featureMigrationSource = fs.readFileSync(path.join(here, 'scripts', 'run_trial_feature_nudge_migration.js'), 'utf8');
  for (const [name, source] of [['boot subscription schema', subscriptionSchemaSource], ['trial schema', trialSchemaSource]]) {
    assert(
      source.includes('ADD COLUMN IF NOT EXISTS feature_nudge_sent_at')
      && source.includes('ADD COLUMN IF NOT EXISTS feature_nudge_followup_sent_at')
      && source.includes('ADD COLUMN IF NOT EXISTS feature_nudge_key'),
      `${name} carries all three drip-feed columns idempotently`
    );
  }
  assert(featureMigrationSource.includes('TRIAL_FEATURE_NUDGE_SQL'), 'the migration script applies the shared TRIAL_FEATURE_NUDGE_SQL (one source of truth)');
  assert(JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')).scripts['migrate:trial-feature-nudge'], 'npm run migrate:trial-feature-nudge is registered');

  console.log('--- Test 8: the monthly report opt-in is a schema carrier (v1.77.0) ---');
  const monthlyMigrationSource = fs.readFileSync(path.join(here, 'scripts', 'run_monthly_reports_migration.js'), 'utf8');
  assert(
    /monthly_report_opt_in boolean NOT NULL DEFAULT false/.test(provisionSource),
    'the provisioning schema carries profiles.monthly_report_opt_in (default false = opt-in)'
  );
  assert(
    provisionSource.includes('ADD COLUMN IF NOT EXISTS monthly_report_opt_in'),
    'the provisioning schema upgrades a pre-1.77.0 profiles table in place'
  );
  assert(
    /ADD COLUMN IF NOT EXISTS monthly_report_opt_in boolean NOT NULL DEFAULT false/.test(monthlyMigrationSource),
    'npm run migrate:monthly-reports is additive and idempotent'
  );

  console.log('--- Test 9: the impersonation store is part of every schema carrier (v1.91.0) ---');
  const impersonationMigrationSource = fs.readFileSync(path.join(here, 'scripts', 'run_admin_impersonations_migration.js'), 'utf8');
  for (const [name, source] of [['provisioning', provisionSource], ['boot DDL', dashboardSource], ['migration', impersonationMigrationSource]]) {
    assert(
      source.includes('admin_impersonations'),
      `${name} carries the admin_impersonations carrier (v1.91.0)`
    );
  }
  assert(
    dashboardSource.includes('ADMIN_IMPERSONATIONS_SQL') && /CREATE TABLE IF NOT EXISTS public\.\$\{ADMIN_IMPERSONATIONS_TABLE\}/.test(dashboardSource),
    'the boot DDL creates the table idempotently'
  );
  assert(
    scriptSource.includes('DELETE FROM public.admin_impersonations WHERE target_profile_id IN'),
    'the targeted-phone cascade clears impersonations by target profile (v1.91.0)'
  );
  assert(
    /idx_admin_impersonations_target/.test(provisionSource) && /idx_admin_impersonations_target/.test(dashboardSource),
    'both carriers index target_profile_id'
  );

  console.log('--- Test 10: Phase 29 carriers (earnings archive + overdue digest) ---');
  const transfersSource = fs.readFileSync(path.join(here, 'src', 'services', 'transfers.js'), 'utf8');
  const remindersSource = fs.readFileSync(path.join(here, 'src', 'services', 'maintenanceReminders.js'), 'utf8');
  const earningsMigrationSource = fs.readFileSync(path.join(here, 'scripts', 'run_earnings_archive_migration.js'), 'utf8');
  const digestMigrationSource = fs.readFileSync(path.join(here, 'scripts', 'run_overdue_digest_migration.js'), 'utf8');
  for (const table of ['earnings_report_queue', 'overdue_digest_log']) {
    assert(RESET_TABLES.includes(table), `${table} is in the wipe scope (v1.92.0)`);
    assert(truncateBlock().includes(`public.${table}`), `TRUNCATE covers public.${table} (v1.92.0)`);
    assert(provisionSource.includes(`public.${table}`), `the staging schema carries ${table} (v1.92.0)`);
  }
  for (const [name, source] of [['the transfers engine', transfersSource], ['the earnings migration', earningsMigrationSource]]) {
    assert((source.includes('EARNINGS_ARCHIVE_SQL') || source.includes('ALTER TABLE public.private_earnings')) && source.includes('archived_by_transfer_id'), `${name} carries the archive columns (v1.92.0)`);
  }
  assert(/ADD COLUMN IF NOT EXISTS archived_at timestamp with time zone/.test(transfersSource), 'the archive DDL is additive and idempotent');
  assert(transfersSource.includes("EARNINGS_REPORT_QUEUE_TABLE = 'earnings_report_queue'"), 'the earnings-report queue has one table constant');
  for (const [name, source] of [['the reminder engine', remindersSource], ['the digest migration', digestMigrationSource]]) {
    assert(source.includes('overdue_digest_log') && (source.includes('OVERDUE_DIGEST_SQL') || source.includes('CREATE TABLE IF NOT EXISTS public.overdue_digest_log')), `${name} carries the digest table (v1.92.0)`);
  }
  assert(/CREATE TABLE IF NOT EXISTS public\.overdue_digest_log/.test(remindersSource), 'the digest DDL creates the table idempotently');
  assert(scriptSource.includes('DELETE FROM public.earnings_report_queue WHERE owner_id IN'), 'targeted cascade clears the report queue by owner (v1.92.0)');
  assert(scriptSource.includes('DELETE FROM public.overdue_digest_log WHERE owner_id IN'), 'targeted cascade clears digest episodes by owner (v1.92.0)');

  console.log('--- Test 11: v1.98.12 proactive budget carriers ---');
  const budgetMigrationSource = fs.readFileSync(path.join(here, 'scripts', 'run_proactive_budget_migration.js'), 'utf8');
  const budgetServiceSource = fs.readFileSync(path.join(here, 'src', 'services', 'proactiveBudget.js'), 'utf8');
  const indexSource = fs.readFileSync(path.join(here, 'index.js'), 'utf8');
  assert(RESET_TABLES.includes('proactive_send_log'), 'proactive_send_log is in the wipe scope (v1.98.12)');
  assert(truncateBlock().includes('public.proactive_send_log'), 'TRUNCATE covers public.proactive_send_log (v1.98.12)');
  assert(scriptSource.includes('DELETE FROM public.proactive_send_log WHERE phone IN'), 'the targeted-phone cascade clears the proactive ledger (v1.98.12)');
  assert(provisionSource.includes('public.proactive_send_log') && provisionSource.includes('ladder_quiet_until'),
    'the staging schema carries both v1.98.12 carriers');
  assert(budgetMigrationSource.includes('PROACTIVE_BUDGET_SQL'), 'the migration reuses the ONE DDL constant');
  assert(budgetServiceSource.includes('ALTER TABLE public.reminders ADD COLUMN IF NOT EXISTS ladder_quiet_until'),
    'the reminders quiet column is additive and idempotent');
  assert(budgetServiceSource.includes('CREATE TABLE IF NOT EXISTS public.proactive_send_log'),
    'the budget ledger DDL is idempotent');
  assert(indexSource.includes('ensureProactiveBudgetSchema(supabase)'), 'the boot ensure is wired in index.js (v1.98.12)');

  console.log(`\n🎉 ${passed} reset-scope assertions passed.`);
}

try {
  run();
  process.exit(0);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
