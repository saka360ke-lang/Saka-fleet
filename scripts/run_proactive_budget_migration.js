import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { runSql, hasSqlAccess, getProjectRef } from '../src/db/sqlRunner.js';
import { PROACTIVE_BUDGET_SQL } from '../src/services/proactiveBudget.js';

/**
 * Saka Fleet - proactive budget + ladder-quiet migration (v1.98.12).
 * Adds `reminders.ladder_quiet_until` and creates `proactive_send_log`
 * (idempotent; the SAME DDL runs as the boot ensure). Run:
 *   npm run migrate:proactive-budget
 */

export async function applyProactiveBudgetMigration() {
  if (!hasSqlAccess()) {
    console.error('Missing SQL transport: set SUPABASE_ACCESS_TOKEN or DATABASE_URL');
    return { success: false };
  }
  console.log(`Executing proactive-budget migration on Supabase project: ${getProjectRef()}...`);
  const result = await runSql(PROACTIVE_BUDGET_SQL, { label: 'proactiveBudgetMigration' });
  if (!result.ok) {
    console.error('Migration failed:', result.error || result.body);
    return { success: false, ...result };
  }
  console.log('OK proactive-budget migration applied (reminders.ladder_quiet_until + proactive_send_log).');
  return { success: true, ...result };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  applyProactiveBudgetMigration()
    .then((r) => process.exit(r.success ? 0 : 1))
    .catch((err) => {
      console.error('Migration error:', err);
      process.exit(1);
    });
}
