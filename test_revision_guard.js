/**
 * Saka Fleet — stale-revision guard suite (v1.98.7). Stateless (mock Supabase).
 *
 * Proves the zombie-revision fix: an older Cloud Run revision never runs
 * background loops, the marker can never be downgraded, and every guard
 * degrades open (rule 50).
 */
import assert from 'assert';
import { createMockSupabase } from './scripts/mockSupabase.js';
import {
  revisionNumber,
  isStaleRevision,
  backgroundGuardEnabled,
  backgroundLoopsAllowed,
  resetRevisionGuardCache
} from './src/services/revisionGuard.js';
import { announceRevisionLive } from './src/services/deployLiveAlert.js';

let passed = 0;
function check(condition, message) {
  assert(condition, message);
  passed += 1;
  console.log('  ok ' + message);
}

console.log('=== SAKA FLEET — stale-revision guard (v1.98.7) ===');

console.log('\n--- 1. revision parsing ---');
check(revisionNumber('saka-fleet-00451-mvr') === 451, 'the Cloud Run suffix parses numerically');
check(revisionNumber('saka-fleet-00001-5cp') === 1, 'leading zeros parse correctly');
check(revisionNumber('saka-fleet') === null && revisionNumber('') === null && revisionNumber(null) === null, 'names without a suffix are null');

console.log('\n--- 2. staleness is numeric ---');
check(isStaleRevision({ ownRevision: 'saka-fleet-00449-x9k', latestRevision: 'saka-fleet-00451-mvr' }) === true, 'an older revision is stale');
check(isStaleRevision({ ownRevision: 'saka-fleet-00451-mvr', latestRevision: 'saka-fleet-00451-mvr' }) === false, 'the current revision is never stale');
check(isStaleRevision({ ownRevision: 'saka-fleet-00500-abc', latestRevision: 'saka-fleet-00451-mvr' }) === false, 'a NEWER revision is never stale');
check(isStaleRevision({ ownRevision: 'saka-fleet-00451-mvr', latestRevision: 'saka-fleet-00449-x9k' }) === false && isStaleRevision({ ownRevision: 'a', latestRevision: 'b' }) === false, 'unknown names degrade open');
check(isStaleRevision({ ownRevision: 'saka-fleet-9999-x', latestRevision: 'saka-fleet-10000-y' }) === true, 'numeric order beats lexical order (9999 is stale against 10000)');

console.log('\n--- 3. the instance gate ---');
check(backgroundGuardEnabled({}) === true && backgroundGuardEnabled({ BACKGROUND_LOOPS_REQUIRE_CURRENT_REVISION: 'off' }) === false, 'the kill switch defaults on');
resetRevisionGuardCache();
check(await backgroundLoopsAllowed(createMockSupabase({}).client, { env: {}, now: 1000 }) === true, 'no K_REVISION (dev/CI) always allows loops');
resetRevisionGuardCache();
check(await backgroundLoopsAllowed(createMockSupabase({}).client, { env: { K_REVISION: 'saka-fleet-00449-x9k', BACKGROUND_LOOPS_REQUIRE_CURRENT_REVISION: 'off' }, now: 2000 }) === true, 'the kill switch allows a stale instance');
const markerMock = createMockSupabase({ system_config: [{ key: 'deploy.last_deployed_revision', value: 'saka-fleet-00451-mvr' }] });
resetRevisionGuardCache();
check(await backgroundLoopsAllowed(markerMock.client, { env: { K_REVISION: 'saka-fleet-00449-x9k' }, now: 3000 }) === false, 'a stale instance is refused');
resetRevisionGuardCache();
check(await backgroundLoopsAllowed(markerMock.client, { env: { K_REVISION: 'saka-fleet-00451-mvr' }, now: 4000 }) === true, 'the current instance is allowed');
check(await backgroundLoopsAllowed(markerMock.client, { env: { K_REVISION: 'saka-fleet-00449-x9k' }, now: 4100 }) === true, 'the 60s cache avoids a marker read per tick (cached allowed value)');
resetRevisionGuardCache();
const emptyMock = createMockSupabase({ system_config: [] });
check(await backgroundLoopsAllowed(emptyMock.client, { env: { K_REVISION: 'saka-fleet-00449-x9k' }, now: 5000 }) === true, 'an unreadable/absent marker fails open');

console.log('\n--- 4. the marker can never be downgraded ---');
const liveMock = createMockSupabase({ system_config: [{ key: 'deploy.last_deployed_revision', value: 'saka-fleet-00451-mvr' }] });
const downgrade = await announceRevisionLive({ supabase: liveMock.client, revision: 'saka-fleet-00449-x9k', version: '1.98.7', send: async () => {}, logger: { log() {}, warn() {} } });
check(downgrade.sent === false && downgrade.reason === 'superseded', 'a restarted old revision is superseded, never announced');
check(liveMock.db.system_config.some((row) => row.key === 'deploy.last_deployed_revision' && row.value === 'saka-fleet-00451-mvr'), 'the marker keeps the newest revision');
const forward = await announceRevisionLive({ supabase: liveMock.client, revision: 'saka-fleet-00452-new', version: '1.98.7', send: async () => {}, logger: { log() {}, warn() {} } });
check(forward.sent === true, 'a genuinely new revision still announces once');
const repeatMock = createMockSupabase({ system_config: [{ key: 'deploy.last_deployed_revision', value: 'saka-fleet-00452-new' }] });
const repeat = await announceRevisionLive({ supabase: repeatMock.client, revision: 'saka-fleet-00452-new', version: '1.98.7', send: async () => {}, logger: { log() {}, warn() {} } });
check(repeat.sent === false && repeat.reason === 'already announced', 'the same revision never re-announces');

console.log(`\n🎉 ${passed} revision-guard assertions passed.`);
