// v1.63.1 — per-user context cache: built at chat initiation, reused for 5
// minutes (a safety net), invalidated by EVERY facts-changing write through
// src/services/afterWrite.js. Facts only (never OTP/token/quiz state).
import fs from 'node:fs';
import {
  USER_CONTEXT_CACHE_TABLE,
  USER_CONTEXT_SQL,
  getUserContextTtlMinutes,
  sanitizeContextPayload,
  formatUserFactsBlock,
  buildContextPayload,
  getUserContextCache,
  invalidateUserContext
} from './src/services/userContextCache.js';
import { markUserDataChanged } from './src/services/afterWrite.js';
import { assignDriverToVehicle, unassignDriverFromVehicle } from './src/services/vehicles.js';
import { runReminderSweep } from './src/services/maintenanceReminders.js';

let pass = 0;
let fail = 0;
function check(name, condition, detail = '') {
  if (condition) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` -> ${JSON.stringify(detail)}` : ''}`);
  }
}

console.log('=== 1. config + pure helpers ===');
check('TTL defaults to 5 minutes (safety net, not the design)', getUserContextTtlMinutes({}) === 5, getUserContextTtlMinutes({}));
check('TTL 0 means "always rebuild"', getUserContextTtlMinutes({ USER_CONTEXT_CACHE_TTL_MINUTES: '0' }) === 0);
check('TTL clamps to 1..1440', getUserContextTtlMinutes({ USER_CONTEXT_CACHE_TTL_MINUTES: '-5' }) === 1 && getUserContextTtlMinutes({ USER_CONTEXT_CACHE_TTL_MINUTES: '99999' }) === 1440);
const dirty = { lines: ['Plan: Free.'], otp: '123456', token: 'secret', nested: { pin: '9999', ok: 'keep' } };
const clean = sanitizeContextPayload(dirty);
check('secrets are stripped from the payload', !('otp' in clean) && !('token' in clean) && !('pin' in clean.nested), clean);
check('non-secret facts survive sanitisation', clean.lines[0] === 'Plan: Free.' && clean.nested.ok === 'keep');
check('an empty payload formats to an empty block', formatUserFactsBlock({}) === '');
const block = formatUserFactsBlock({ builtAt: '2026-11-05T18:00:00.000Z', lines: ['Plan: Growth (trialing).', 'Vehicles on file (2): KBJ 819C'] });
check('the block is labelled authoritative and dated', /^USER FACTS \(engine-provided, current as of 2026-11-05 18:00 UTC/.test(block) && /- Plan: Growth/.test(block), block.split('\n')[0]);
check('the SQL creates the cache table idempotently', USER_CONTEXT_SQL.includes('CREATE TABLE IF NOT EXISTS public.user_context_cache') && USER_CONTEXT_SQL.includes('ENABLE ROW LEVEL SECURITY'));

console.log('\n=== 2. build + cache lifecycle ===');
function makeSupabase(state) {
  const chain = (table) => {
    const obj = {
      select: () => obj,
      eq: () => obj,
      is: () => obj,
      or: () => obj,
      in: () => obj,
      gte: () => obj,
      order: () => obj,
      limit: async () => ({ data: [] }),
      maybeSingle: async () => ({ data: table === USER_CONTEXT_CACHE_TABLE ? (state.row || null) : null }),
      upsert: async (rows) => { if (table === USER_CONTEXT_CACHE_TABLE) state.upserts.push(rows[0]); return { error: null }; },
      delete: () => ({ eq: (col, value) => { state.deletes.push({ col, value }); return Promise.resolve({ error: null }); } })
    };
    return obj;
  };
  return {
    from(table) {
      if (state.failAll) throw new Error('db down');
      return chain(table);
    }
  };
}
const profile = { id: 'p-1', phone_number: '+254734852529', full_name: 'David', email: 'david@example.com', email_verified: true, subscription_tier: 'growth', subscription_status: 'TRIALING', created_at: '2026-10-01T00:00:00Z' };
const vehicles = [{ id: 'v-1', plate_number: 'KBJ 819C', make_model: 'Toyota Hiace', current_mileage: 400500, fuel_type: 'Diesel', insurance_expiry: '2026-12-01' }];
const entitlements = { tierKey: 'growth', tierName: 'Growth', isTrial: true, trialDaysLeft: 12, effectiveVehicleCapacity: 5, currency: 'KES' };

const build = await buildContextPayload({ supabase: makeSupabase({ db: {} }), profile, vehicles, entitlements });
check('the payload carries engine facts (plan + vehicles)', build.ok === true && build.lines.some((l) => /Plan:/.test(l)) && build.lines.some((l) => /Vehicles on file \(1\)/.test(l)), build.lines?.slice(0, 3));
check('the payload records the plan for the prompt', build.payload.plan?.tierKey === 'growth' && build.payload.plan?.capacity === 5);

const state = { row: null, upserts: [], deletes: [] };
const supabase = makeSupabase(state);
const first = await getUserContextCache(supabase, '+254734852529', { profile, vehicles, entitlements, now: new Date('2026-11-05T18:00:00Z') });
check('a chat start builds and caches (cached: false)', first.ok === true && first.cached === false && first.lines.length > 0);
check('the cache row is keyed by the normalised phone with the owner', state.upserts.length === 1 && state.upserts[0].phone_number === '+254734852529' && state.upserts[0].owner_id === 'p-1', state.upserts[0]);
state.row = { payload: state.upserts[0].payload, built_at: state.upserts[0].built_at, expires_at: new Date('2026-11-05T18:15:00Z').toISOString() };
const reused = await getUserContextCache(supabase, '254734852529', { profile, vehicles, entitlements, now: new Date('2026-11-05T18:05:00Z') });
check('a fresh conversation turn reuses the cache (no second write)', reused.cached === true && state.upserts.length === 1, state.upserts.length);
const forced = await getUserContextCache(supabase, '254734852529', { forceRefresh: true, profile, vehicles, entitlements, now: new Date('2026-11-05T18:06:00Z') });
check('a chat initiation forces a rebuild', forced.cached === false && state.upserts.length === 2);
state.row = { payload: state.upserts[1].payload, built_at: '2026-11-05T17:00:00Z', expires_at: '2026-11-05T17:15:00Z' };
const stale = await getUserContextCache(supabase, '254734852529', { profile, vehicles, entitlements, now: new Date('2026-11-05T18:20:00Z') });
check('an expired row is rebuilt', stale.cached === false && state.upserts.length === 3);
const offState = { row: null, upserts: [], deletes: [] };
await getUserContextCache(makeSupabase(offState), '+254734852529', { profile, vehicles, entitlements, ttlMinutes: 0 });
check('TTL 0 rebuilds and never writes', offState.upserts.length === 0);
const down = await getUserContextCache(makeSupabase({ row: null, upserts: [], deletes: [], failAll: true }), '+254734852529', { profile, vehicles, entitlements });
check('a broken cache degrades to a live build (rule 50)', down.ok === true && down.cached === false && down.lines.length > 0);

console.log('\n=== 3. invalidation ===');
const invState = { row: null, upserts: [], deletes: [] };
invalidateUserContext(makeSupabase(invState), { phone: '+254734852529' });
invalidateUserContext(makeSupabase(invState), { ownerId: 'p-1' });
await new Promise((resolve) => setTimeout(resolve, 10));
check('a phone write drops the cached row', invState.deletes.some((entry) => entry.col === 'phone_number' && entry.value === '+254734852529'), invState.deletes);
check('an owner-level write drops by owner_id', invState.deletes.some((entry) => entry.col === 'owner_id' && entry.value === 'p-1'), invState.deletes);
invalidateUserContext(null, { ownerId: 'p-1' });
check('invalidation without a client is a no-op (never throws)', true);
check('the slate wipe includes the cache table', fs.readFileSync('scripts/reset-db.js', 'utf8').includes("'user_context_cache'"));

console.log('\n=== 4. afterWrite hook (v1.63.1) ===');
const hookState = { row: null, upserts: [], deletes: [] };
const hookSupabase = makeSupabase(hookState);
const hookReturn = markUserDataChanged({ supabase: hookSupabase, phone: '+254734852529', reason: 'test.phone' });
check('markUserDataChanged is synchronous fire-and-forget (returns undefined)', hookReturn === undefined);
await new Promise((resolve) => setTimeout(resolve, 10));
check('markUserDataChanged drops the cache by phone', hookState.deletes.some((entry) => entry.col === 'phone_number' && entry.value === '+254734852529'), hookState.deletes);
markUserDataChanged({ supabase: hookSupabase, ownerId: 'p-1', reason: 'test.owner' });
await new Promise((resolve) => setTimeout(resolve, 10));
check('markUserDataChanged drops the cache by owner_id', hookState.deletes.some((entry) => entry.col === 'owner_id' && entry.value === 'p-1'), hookState.deletes);
let hookThrew = false;
try {
  markUserDataChanged({});
  markUserDataChanged(null);
} catch { hookThrew = true; }
check('markUserDataChanged without a client is a no-op (never throws)', !hookThrew);
let downThrew = false;
try {
  markUserDataChanged({ supabase: makeSupabase({ row: null, upserts: [], deletes: [], failAll: true }), ownerId: 'p-1', reason: 'test.db_down' });
  await new Promise((resolve) => setTimeout(resolve, 10));
} catch { downThrew = true; }
check('a dead database never breaks the write that triggered it (rule 50)', !downThrew);
const missingTableSupabase = { from: () => ({ delete: () => ({ eq: () => Promise.reject(new Error('relation "user_context_cache" does not exist')) }) }) };
let missingThrew = false;
try {
  markUserDataChanged({ supabase: missingTableSupabase, phone: '+254700000009', reason: 'test.missing_table' });
  await new Promise((resolve) => setTimeout(resolve, 10));
} catch { missingThrew = true; }
check('a missing cache table never breaks the write (rule 50)', !missingThrew);

console.log('\n=== 5. converted call sites route through the hook (v1.63.1) ===');
const CONVERTED_SITES = [
  ['src/services/quizEngine.js', 2],
  ['src/services/subscriptions.js', 1],
  ['src/services/trialEngine.js', 1],
  ['src/services/vehicleCompliance.js', 1],
  ['src/services/vehicles.js', 2]
];
for (const [file, minCalls] of CONVERTED_SITES) {
  const src = fs.readFileSync(file, 'utf8');
  const calls = (src.match(/markUserDataChanged\(/g) || []).length;
  check(`${file} routes its facts-changing writes through markUserDataChanged (${calls}/${minCalls})`, calls >= minCalls, calls);
  check(`${file} no longer calls invalidateUserContext directly`, !src.includes('invalidateUserContext'));
}

console.log('\n=== 6. rule-51 ratchet: every audited site routes through the hook (v1.63.1) ===');
const RATCHET_FILES = [
  'src/services/entryLedger.js',
  'src/services/quizEngine.js',
  'src/services/maintenanceReminders.js',
  'src/services/vehicles.js',
  'src/services/driverAssignments.js',
  'src/services/receipts.js',
  'src/services/coupons.js',
  'src/services/subscriptions.js',
  'src/services/trialEngine.js',
  'src/services/onboarding.js',
  'src/services/vehicleCompliance.js',
  // v1.69.0 — Phase 5B-4: the four quick-log sites moved verbatim from
  // messages.js into commands.js; the ratchet follows the code (rule 51).
  'src/routes/whatsapp/commands.js'
];
let totalCalls = 0;
for (const file of RATCHET_FILES) {
  const src = fs.readFileSync(file, 'utf8');
  const calls = (src.match(/markUserDataChanged\(\{/g) || []).length;
  totalCalls += calls;
  check(`${file} carries its audited invalidation call(s) (${calls})`, calls >= 1, calls);
}
// Baseline pinned at v1.63.1: 42 call sites across 12 files (7 converted in 2A +
// 35 added in 2B). v1.97.0 adds ONE (subscriptions.manualOverride — the
// superadmin manual tier override must invalidate the owner cache) → 43.
// v1.98.12 adds ONE (reminders.refreshThreshold — a deduped threshold refresh
// changes remaining/last-service facts) → 44.
// The file count will change during structural refactors (e.g., Phase 6
// whatsapp.js split). When it does, update the baseline AND confirm each new
// file's site still invalidates - do not just bump the count.
check('the rule-51 baseline is exactly 44 call sites in 12 files', totalCalls === 44, totalCalls);
const REASONS = [
  ['src/services/entryLedger.js', ['ledger.relog', 'ledger.delete', 'ledger.restore']],
  ['src/services/quizEngine.js', ['quizEngine.vehicle_registration', 'quizEngine.logExpense', 'quizEngine.logEarnings', 'quizEngine.logMileage', 'quizEngine.logOperatingHours', 'quizEngine.editProfile', 'quizEngine.deleteAccount', 'quizEngine.emailUpdate']],
  ['src/services/maintenanceReminders.js', ['reminders.createThreshold', 'reminders.createExpiry', 'reminders.sweep', 'reminders.refreshThreshold']],
  ['src/services/vehicles.js', ['vehicles.assignDriver', 'vehicles.unassignDriver', 'vehicles.updateVehicleDetails', 'vehicles.deleteVehicle']],
  ['src/services/driverAssignments.js', ['driverAssignments.complianceCancelled', 'driverAssignments.submitCompliance', 'driverAssignments.accept']],
  ['src/services/receipts.js', ['receipts.record', 'receipts.delete']],
  ['src/services/coupons.js', ['coupons.redeemed']],
  ['src/services/subscriptions.js', ['subscriptions.applyState', 'subscriptions.addon', 'subscriptions.paymentFailed', 'subscriptions.cancelScheduled', 'subscriptions.notRenew', 'subscriptions.cancel', 'subscriptions.resume', 'subscriptions.downgradeToFree', 'subscriptions.keepVehicles', 'subscriptions.manualOverride']],
  ['src/services/trialEngine.js', ['trialEngine.startAccountTrial', 'trialEngine.extendCoupon']],
  ['src/services/onboarding.js', ['onboarding.saveAssetRecord', 'onboarding.stage2Specs']],
  ['src/services/vehicleCompliance.js', ['vehicleCompliance.submit']],
  ['src/routes/whatsapp/commands.js', ['whatsapp.quickLogExpense', 'whatsapp.quickLogMileage', 'whatsapp.quickLogHours', 'whatsapp.quickLogEarning']]
];
let reasonCount = 0;
for (const [file, reasons] of REASONS) {
  const src = fs.readFileSync(file, 'utf8');
  for (const reason of reasons) {
    reasonCount += 1;
    check(`${file} pins reason ${reason}`, src.includes(`reason: '${reason}'`));
  }
}
check('all 44 call-site reasons are pinned', reasonCount === 44, reasonCount);

console.log('\n=== 7. deliberately-left registry (rule-51 sweep, v1.63.1) ===');
// These tables are NOT in section 177's snapshot. A future snapshot expansion
// must remove from this list and add to the ratchet above.
const DELIBERATELY_LEFT = {
  chat_history: 'src/routes/whatsapp/messages.js',
  chat_transcripts: 'src/routes/whatsapp/messages.js',
  chat_sessions: 'src/services/sessionStore.js',
  processed_webhooks: 'src/routes/whatsapp/webhook.js',
  chat_friction_logs: 'src/services/frictionTracker.js',
  error_logs: 'src/services/systemErrors.js',
  admin_audit_logs: 'src/services/entryLedger.js',
  usage_counters: 'src/services/subscriptions.js',
  vin_registry: 'src/services/vehicles.js',
  driver_assignments: 'src/services/driverAssignments.js',
  odometer_readings: 'src/services/labelsEverywhere.js'
};
const afterWriteSource = fs.readFileSync('src/services/afterWrite.js', 'utf8');
for (const [table, ownerFile] of Object.entries(DELIBERATELY_LEFT)) {
  check(`${table} is documented as deliberately-left in afterWrite.js`, afterWriteSource.includes(table));
  const offenders = RATCHET_FILES.filter((file) => fs.readFileSync(file, 'utf8')
    .split('\n')
    .some((line) => line.includes('markUserDataChanged') && line.includes(table)));
  check(`${table} never rides a markUserDataChanged call`, offenders.length === 0, offenders);
  check(`${table} is still written by ${ownerFile} (registry stays honest)`, fs.readFileSync(ownerFile, 'utf8').includes(`'${table}'`));
}
check('the deliberately-left list covers all 11 non-snapshot table families', Object.keys(DELIBERATELY_LEFT).length === 11);

console.log('\n=== 8. C1 known limitation: ledger invalidates by actor phone only (v1.63.1) ===');
// deleteLedgerEntry invalidates by actorPhone, not ownerId - cross-party
// invalidation deferred and documented in section 177 (Known limitations).
const ledgerSource = fs.readFileSync('src/services/entryLedger.js', 'utf8');
const ledgerCalls = ledgerSource.split('\n').filter((line) => line.includes('markUserDataChanged({'));
check('the three ledger calls pass the actor phone', ledgerCalls.length === 3 && ledgerCalls.every((line) => line.includes('phone: actorPhone')), ledgerCalls);
check('the ledger calls never pass ownerId in the call itself (deferred, documented)', ledgerCalls.every((line) => !line.includes('ownerId')), ledgerCalls);

console.log('\n=== 9. remaining sites: assign, unassign, sweep (behavioural, v1.63.1) ===');
function makeChainMock(tableHooks = {}) {
  const deletes = [];
  const builder = (table) => {
    const filters = [];
    const api = {
      select: () => api,
      eq: (col, value) => { filters.push([col, value]); return api; },
      neq: (col, value) => { filters.push(['neq', col, value]); return api; },
      like: (col, value) => { filters.push(['like', col, value]); return api; },
      ilike: (col, value) => { filters.push(['ilike', col, value]); return api; },
      in: (col, values) => { filters.push([col, values]); return api; },
      is: (col, value) => { filters.push([col, value]); return api; },
      gte: () => api,
      lte: () => api,
      lt: () => api,
      gt: () => api,
      not: () => api,
      or: () => api,
      order: () => api,
      limit: () => api,
      insert: (rows) => {
        const data = Array.isArray(rows) ? rows : [rows];
        const chain = {
          select: () => chain,
          maybeSingle: async () => ({ data: data[0] || null, error: null }),
          single: async () => ({ data: data[0] || null, error: null }),
          then: (resolve, reject) => Promise.resolve({ data, error: null }).then(resolve, reject)
        };
        return chain;
      },
      update: () => {
        const hook = tableHooks[table];
        const chain = {
          eq: (col, value) => { filters.push([col, value]); return chain; },
          in: () => chain,
          is: () => chain,
          select: () => chain,
          maybeSingle: async () => (hook?.maybeSingle ? hook.maybeSingle(filters) : { data: null, error: null }),
          single: async () => (hook?.single ? hook.single(filters) : { data: null, error: null }),
          then: (resolve, reject) => {
            const result = hook?.single ? hook.single(filters) : { data: null, error: null };
            return Promise.resolve(result).then(resolve, reject);
          }
        };
        return chain;
      },
      delete: () => ({
        eq: (col, value) => { deletes.push({ table, col, value }); return Promise.resolve({ error: null }); },
        in: () => Promise.resolve({ error: null })
      }),
      then: (resolve, reject) => {
        const hook = tableHooks[table];
        const result = hook?.select ? hook.select(filters) : { data: [], error: null };
        return Promise.resolve(result).then(resolve, reject);
      },
      maybeSingle: async () => {
        const hook = tableHooks[table];
        return hook?.maybeSingle ? hook.maybeSingle(filters) : { data: null, error: null };
      },
      single: async () => {
        const hook = tableHooks[table];
        return hook?.single ? hook.single(filters) : { data: null, error: null };
      }
    };
    return api;
  };
  const client = { from: (table) => builder(table), storage: { from: () => ({ remove: async () => ({ error: null }) }) } };
  return { client, deletes };
}

const assignMock = makeChainMock({
  vehicles: {
    maybeSingle: async (filters) => {
      const isTargetFetch = filters.some(([col, value]) => col === 'id' && value === 'veh-9');
      return { data: isTargetFetch
        ? { id: 'veh-9', owner_id: 'owner-9', assigned_driver_id: null, plate_number: 'KDN 001A', status: 'ACTIVE' }
        : null, error: null };
    },
    single: async () => ({ data: { id: 'veh-9', owner_id: 'owner-9', assigned_driver_id: 'drv-7', plate_number: 'KDN 001A' }, error: null })
  }
});
const assigned = await assignDriverToVehicle({ vehicleId: 'veh-9', driverId: 'drv-7', supabase: assignMock.client });
check('assignDriverToVehicle succeeds against the chain mock', assigned.success === true, assigned);
check('assignDriverToVehicle invalidates the owner cache by owner_id', assignMock.deletes.some((d) => d.table === 'user_context_cache' && d.col === 'owner_id' && d.value === 'owner-9'), assignMock.deletes);

const unassignMock = makeChainMock({
  vehicles: {
    maybeSingle: async () => ({ data: { id: 'veh-9', owner_id: 'owner-9', assigned_driver_id: 'drv-7', plate_number: 'KDN 001A', metadata: {} }, error: null }),
    single: async () => ({ data: { id: 'veh-9', owner_id: 'owner-9', assigned_driver_id: null, plate_number: 'KDN 001A' }, error: null })
  }
});
const unassigned = await unassignDriverFromVehicle({ vehicleId: 'veh-9', supabase: unassignMock.client });
check('unassignDriverFromVehicle succeeds against the chain mock', unassigned.success === true, unassigned);
check('unassignDriverFromVehicle invalidates the owner cache by owner_id', unassignMock.deletes.some((d) => d.table === 'user_context_cache' && d.col === 'owner_id' && d.value === 'owner-9'), unassignMock.deletes);

const sweepMock = makeChainMock({
  reminders: {
    select: (filters) => (filters.some(([col]) => col === 'threshold_unit')
      ? { data: [{ id: 'rem-1', vehicle_id: 'veh-1', status: 'active', threshold_unit: 'distance', target_value: 50000, last_service_value: 40000 }], error: null }
      : { data: [], error: null })
  },
  vehicles: {
    select: (filters) => {
      const all = [
        { id: 'veh-1', owner_id: 'owner-a', assigned_driver_id: 'driver-b', plate_number: 'KDA 111A', current_mileage: 40000 },
        { id: 'veh-2', owner_id: 'owner-c', assigned_driver_id: null, plate_number: 'KDA 222B', current_mileage: 20000 }
      ];
      const idFilter = filters.find(([col]) => col === 'id');
      return { data: idFilter ? all.filter((v) => idFilter[1].includes(v.id)) : all, error: null };
    }
  }
});
const swept = await runReminderSweep({ supabase: sweepMock.client });
const sweepDeletes = sweepMock.deletes.filter((d) => d.table === 'user_context_cache');
check('runReminderSweep runs clean against the chain mock', swept.ok === true, swept);
check('the sweep invalidates once per distinct swept profile (2), not once per sweep', sweepDeletes.length === 2 && new Set(sweepDeletes.map((d) => d.value)).size === 2, sweepDeletes);
check('the sweep covers the owner and the assigned driver', sweepDeletes.some((d) => d.value === 'owner-a') && sweepDeletes.some((d) => d.value === 'driver-b'), sweepDeletes);

console.log('');
console.log(`${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
else console.log(`✅ ALL USER-CONTEXT CACHE TESTS PASSED (${pass} assertions).`);

