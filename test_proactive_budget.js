/**
 * Saka Fleet — Proactive budget & anti-spam breaker suite (v1.98.12, stateless)
 * ----------------------------------------------------------------------------
 * Proves the operator's Amendment 3 contract: a worker may tick any number of
 * times but the per-phone budget (PROACTIVE_MAX_PER_DAY=2) caps REAL sends,
 * the breaker line fires EXACTLY ONCE per 24 h exhaustion event, every later
 * suppressed attempt is silent (no send, no audit), and the next Nairobi day
 * re-arms everything. Amendment 2 layer TWO (phone-level) is pinned here; the
 * per-reminder layer (EXPIRY_LADDER_QUIET) is pinned in test_expiry_reminders.
 */

import { createMockSupabase } from './scripts/mockSupabase.js';
import { formatNairobiDate } from './src/services/dateParser.js';
import { PROACTIVE_BUDGET_BREAKER_COPY } from './src/services/flowKnowledge.js';
import {
  PROACTIVE_BREAKER_KIND,
  PROACTIVE_BUDGET_SQL,
  isProactiveBudgetEnabled,
  getProactiveMaxPerDay,
  budgetPhoneKey,
  budgetDayKey,
  breakerCopy,
  evaluateProactiveBudget,
  recordProactiveSend,
  createProactiveSender
} from './src/services/proactiveBudget.js';

let passed = 0;
function check(condition, message) {
  if (!condition) {
    console.error(`\u274C FAILED: ${message}`);
    process.exitCode = 1;
    throw new Error(message);
  }
  passed += 1;
  console.log(`\u2705 ${message}`);
}

const NOW = new Date('2026-12-07T09:00:00+03:00'); // Nairobi morning
const NEXT_DAY = new Date('2026-12-08T09:00:00+03:00');
const PHONE = '+254712345678';

async function run() {
  console.log('--- Test 1: defaults, clamps & one phone/day key ---');
  check(isProactiveBudgetEnabled() === true, 'the budget is ON by default');
  check(getProactiveMaxPerDay() === 2, 'the cap defaults to 2 proactive messages per phone per day');
  process.env.PROACTIVE_MAX_PER_DAY = '0';
  check(getProactiveMaxPerDay() === 1, 'the cap clamps up to 1');
  process.env.PROACTIVE_MAX_PER_DAY = '99';
  check(getProactiveMaxPerDay() === 10, 'the cap clamps down to 10');
  delete process.env.PROACTIVE_MAX_PER_DAY;
  check(budgetPhoneKey('+254 712 345-678') === '254712345678', 'the ledger key strips every non-digit (one phone = one budget)');
  check(budgetDayKey(NOW) === formatNairobiDate(NOW), 'the window is the Africa/Nairobi calendar day');
  check(breakerCopy() === PROACTIVE_BUDGET_BREAKER_COPY, 'the breaker copy comes from flowKnowledge (rule 13)');
  check(PROACTIVE_BUDGET_SQL.includes('ladder_quiet_until') && PROACTIVE_BUDGET_SQL.includes('proactive_send_log'),
    'the ONE DDL constant carries both v1.98.12 schema carriers');

  console.log('\n--- Test 2: the budget math ---');
  const mathDb = createMockSupabase({ proactive_send_log: [] });
  const fresh = await evaluateProactiveBudget(mathDb.client, PHONE, { now: NOW });
  check(fresh.exhausted === false && fresh.sentCount === 0 && fresh.max === 2, 'a fresh Nairobi day starts inside budget');
  await recordProactiveSend(mathDb.client, PHONE, 'expiry_reminder', { now: NOW });
  await recordProactiveSend(mathDb.client, '+254712345678', 'trial_ending', { now: NOW });
  const atCap = await evaluateProactiveBudget(mathDb.client, PHONE, { now: NOW });
  check(atCap.sentCount === 2 && atCap.exhausted === true, 'two sends exhaust the cap for that phone (formats collapse to one key)');
  const otherPhone = await evaluateProactiveBudget(mathDb.client, '+254799999999', { now: NOW });
  check(otherPhone.exhausted === false, 'another phone keeps its own untouched budget');

  console.log('\n--- Test 3: five ticks, two sends, ONE breaker (Amendment 3) ---');
  const sent = [];
  const guardDb = createMockSupabase({ proactive_send_log: [], admin_audit_logs: [] });
  const guard = createProactiveSender({
    supabase: guardDb.client,
    now: NOW,
    sendFn: async (phone, text, kind) => { sent.push({ phone, text, kind }); return true; }
  });
  const results = [];
  for (let i = 0; i < 5; i += 1) results.push(await guard(PHONE, `reminder ${i + 1}`, 'expiry_reminder'));
  check(sent.length === 3, '5 attempts produce exactly 2 real sends + 1 breaker message');
  check(results[0] === true && results[1] === true, 'the two in-budget sends pass through to the transport');
  check(sent[2].text === PROACTIVE_BUDGET_BREAKER_COPY && sent[2].kind === null, 'the breaker line is the flowKnowledge copy, sent once');
  check(results[2] === true && results[3] === null && results[4] === null, 'later attempts that day are suppressed (null, no send)');
  const breakerRows = guardDb.db.proactive_send_log.filter((row) => row.kind === PROACTIVE_BREAKER_KIND);
  check(breakerRows.length === 1, 'exactly ONE breaker marker exists for the day');
  const audits = guardDb.db.admin_audit_logs.filter((row) => row.action === 'PROACTIVE_BUDGET_EXHAUSTED');
  check(audits.length === 1, 'PROACTIVE_BUDGET_EXHAUSTED is audited EXACTLY once (never per suppressed send)');
  check(audits[0].details.phone_last4 === '5678' && audits[0].details.max_per_day === 2 && typeof audits[0].details.nairobi_day === 'string',
    'the audit carries the masked phone, the cap and the Nairobi day');

  console.log('\n--- Test 4: the Nairobi rollover re-arms everything ---');
  const nextSent = [];
  const guardNext = createProactiveSender({
    supabase: guardDb.client,
    now: NEXT_DAY,
    sendFn: async (phone, text) => { nextSent.push(text); return true; }
  });
  const rearmed = await guardNext(PHONE, 'next day reminder', 'expiry_reminder');
  check(rearmed === true && nextSent.length === 1, 'the next Nairobi day delivers again (budget re-armed)');
  const nextAudits = guardDb.db.admin_audit_logs.filter((row) => row.action === 'PROACTIVE_BUDGET_EXHAUSTED');
  check(nextAudits.length === 1, 'the rollover does not re-fire the breaker audit');

  console.log('\n--- Test 5: kill switch, superadmin bypass, failed sends ---');
  process.env.PROACTIVE_BUDGET_ENABLED = 'off';
  const offSent = [];
  const guardOff = createProactiveSender({ supabase: guardDb.client, now: NOW, sendFn: async (phone, text) => { offSent.push(text); return true; } });
  for (let i = 0; i < 4; i += 1) await guardOff(PHONE, `off ${i}`, 'x');
  check(offSent.length === 4, 'PROACTIVE_BUDGET_ENABLED=off restores the uncapped legacy behaviour');
  delete process.env.PROACTIVE_BUDGET_ENABLED;

  const previousAdmin = process.env.SUPERADMIN_PHONE;
  process.env.SUPERADMIN_PHONE = '+254700000000';
  const adminSent = [];
  const guardAdmin = createProactiveSender({ supabase: guardDb.client, now: NOW, sendFn: async (phone, text) => { adminSent.push(text); return true; } });
  for (let i = 0; i < 4; i += 1) await guardAdmin('+254700000000', `ops ${i}`, 'ops');
  check(adminSent.length === 4, 'superadmin ops alerts bypass the cap');
  if (previousAdmin === undefined) delete process.env.SUPERADMIN_PHONE;
  else process.env.SUPERADMIN_PHONE = previousAdmin;

  const failDb = createMockSupabase({ proactive_send_log: [], admin_audit_logs: [] });
  const guardFail = createProactiveSender({ supabase: failDb.client, now: NOW, sendFn: async () => null });
  await guardFail(PHONE, 'undeliverable', 'expiry_reminder');
  check((failDb.db.proactive_send_log || []).length === 0, 'a failed send (null) is never counted against the budget');

  console.log(`\n\uD83C\uDF89 ALL PROACTIVE BUDGET TESTS PASSED (${passed} assertions).`);
  console.log('Stateless suite: no real database rows were created, so no cleanup is required.');
}

run().catch((err) => {
  console.error('\u274C TEST FAILED:', err.message);
  process.exit(1);
});
