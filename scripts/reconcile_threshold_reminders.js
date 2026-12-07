#!/usr/bin/env node
/**
 * Saka Fleet — threshold-reminder duplicate reconciliation (v1.98.12)
 * -------------------------------------------------------------------
 * Live 2026-12-07: KAS628T carried TWO active "Oil change" threshold rows with
 * the same target (370000 km) — one had fired its 75p tier, the other had not,
 * so the same alert could fire twice. This operator script finds EXACT
 * duplicates — rows sharing (vehicle_id, reminder_type, target_value,
 * threshold_unit) — keeps the row carrying the audit trail (any notified_*
 * flag set, else the oldest), deletes the untouched duplicates and writes ONE
 * THRESHOLD_DUPLICATE_RECONCILED audit row per group with both ids.
 *
 * Amendment 1 law: rows whose target_value or threshold_unit DIFFER are NOT
 * duplicates — they are never touched and are reported as such.
 *
 * Usage:
 *   node scripts/reconcile_threshold_reminders.js --dry-run   (default)
 *   node scripts/reconcile_threshold_reminders.js --apply
 */
import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';

const APPLY = process.argv.includes('--apply');
const DRY_RUN = !APPLY;
const THRESHOLD_UNITS = ['distance', 'hours'];
const FLAG_KEYS = ['notified_75p', 'notified_25p', 'notified_5p', 'notified_0p', 'notified_overdue'];

function flagSummary(row) {
  return FLAG_KEYS.map((key) => `${key.replace('notified_', '')}=${row[key] === true}`).join(' ');
}

async function main() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_KEY missing');
  const supabase = createClient(url, key);

  const { data, error } = await supabase
    .from('reminders')
    .select('id,vehicle_id,reminder_type,threshold_unit,target_value,status,created_at,notified_75p,notified_25p,notified_5p,notified_0p,notified_overdue')
    .eq('status', 'active')
    .in('threshold_unit', THRESHOLD_UNITS)
    .order('created_at', { ascending: true })
    .limit(1000);
  if (error) throw new Error(`reminders read failed: ${error.message}`);

  const rows = data || [];
  const groups = new Map();
  for (const row of rows) {
    const groupKey = [row.vehicle_id, row.reminder_type, String(row.threshold_unit), Number(row.target_value).toFixed(2)].join('|');
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(row);
  }

  const plan = [];
  for (const [groupKey, members] of groups) {
    if (members.length <= 1) continue;
    // Amendment 1 — only EXACT duplicates (same target_value AND unit) are
    // reconciled; grouping already guarantees it, re-checked for safety.
    const targets = new Set(members.map((row) => Number(row.target_value).toFixed(2)));
    const units = new Set(members.map((row) => String(row.threshold_unit)));
    if (targets.size > 1 || units.size > 1) {
      console.log(`SKIP ${groupKey} — target_value/threshold_unit differ (not duplicates; nothing deleted)`);
      continue;
    }
    const scored = members.map((row) => ({
      row,
      score: FLAG_KEYS.reduce((count, flag) => count + (row[flag] === true ? 1 : 0), 0)
    }));
    scored.sort((a, b) => b.score - a.score || new Date(a.row.created_at) - new Date(b.row.created_at));
    plan.push({ groupKey, kept: scored[0].row, deleted: scored.slice(1).map((entry) => entry.row) });
  }

  // Report same (vehicle, type) clusters with DIFFERENT targets so the operator
  // can see them and know they were deliberately left untouched.
  const byVehicleType = new Map();
  for (const row of rows) {
    const key = [row.vehicle_id, row.reminder_type].join('|');
    if (!byVehicleType.has(key)) byVehicleType.set(key, []);
    byVehicleType.get(key).push(row);
  }
  for (const [key, members] of byVehicleType) {
    if (members.length <= 1) continue;
    const targets = new Set(members.map((row) => `${row.threshold_unit}:${Number(row.target_value).toFixed(2)}`));
    if (targets.size > 1) {
      console.log(`DIFFERENT — ${key}: ${members.map((row) => `${row.id.slice(0, 8)} (${row.threshold_unit} ${row.target_value})`).join(', ')} — kept all (not duplicates)`);
    }
  }

  if (!plan.length) {
    console.log('OK no duplicate threshold reminders — nothing to do.');
    return;
  }

  for (const item of plan) {
    console.log(`\n- ${item.kept.reminder_type} · ${item.kept.threshold_unit} ${item.kept.target_value} · vehicle ${item.kept.vehicle_id}`);
    console.log(`  KEEP   ${item.kept.id}  created ${item.kept.created_at}  ${flagSummary(item.kept)}`);
    for (const victim of item.deleted) {
      console.log(`  DELETE ${victim.id}  created ${victim.created_at}  ${flagSummary(victim)}`);
    }
  }

  if (DRY_RUN) {
    console.log('\n--- dry run: no rows were changed (re-run with --apply) ---');
    return;
  }

  let deletedCount = 0;
  for (const item of plan) {
    const ids = item.deleted.map((row) => row.id);
    const { error: deleteError } = await supabase.from('reminders').delete().in('id', ids);
    if (deleteError) {
      console.error(`FAILED delete for ${item.groupKey}: ${deleteError.message}`);
      continue;
    }
    deletedCount += ids.length;
    try {
      await supabase.from('admin_audit_logs').insert([{
        admin_phone: 'operator',
        action: 'THRESHOLD_DUPLICATE_RECONCILED',
        details: {
          kept_id: item.kept.id,
          deleted_ids: ids,
          vehicle_id: item.kept.vehicle_id,
          reminder_type: item.kept.reminder_type,
          target_value: item.kept.target_value,
          threshold_unit: item.kept.threshold_unit
        }
      }]);
    } catch (auditErr) { console.warn('[threshold-reconcile] audit write failed:', auditErr.message); }
    console.log(`OK reconciled ${item.groupKey}: kept ${item.kept.id}, deleted ${ids.length}`);
  }
  console.log(`\nSummary: ${deletedCount} duplicate row(s) deleted across ${plan.length} group(s).`);
}

main().catch((err) => {
  console.error('threshold reconcile failed:', err?.message || err);
  process.exitCode = 1;
});