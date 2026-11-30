/**
 * Saka Fleet — slow-turn ack (v1.25.1).
 *
 * When a turn runs long the user deserves one gentle "still with you" line. It
 * must never become a metronome: the threshold is 8s, the copy rotates per
 * session, and at most one ack is sent per 60s so an outage cannot spam.
 * v1.51.9 — once a turn has produced its first outbound message no ack is ever
 * emitted (a "Still with you…" line followed by the final reply reads to the
 * user as an incomplete answer). Pure helpers so the behaviour stays
 * stateless-testable.
 */

export const SLOW_ACK_DEFAULT_MS = 8000;
export const SLOW_ACK_MIN_GAP_MS = 60000;

export const SLOW_ACK_LINES = Object.freeze([
  '⏳ Still with you…',
  '🙂 One sec — checking your garage…',
  '📒 Flipping through your passbook…',
  '🚗 Almost there…'
]);

/** Resolve the ack threshold; 0 disables it. */
export function resolveSlowAckMs(env = process.env) {
  const raw = Number(env?.SLOW_ACK_MS);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return SLOW_ACK_DEFAULT_MS;
}

/** Deterministic rotation — the same session never sees the same line twice in a row. */
export function pickSlowAckLine(seed = 0) {
  const length = SLOW_ACK_LINES.length;
  const raw = Math.trunc(Number(seed) || 0);
  const index = ((raw % length) + length) % length;
  return SLOW_ACK_LINES[index];
}

/** Gate the ack: only unfinished turns, never twice within the floor, and never after the first outbound reply. */
export function shouldSendSlowAck({ turnFinalized = false, now = Date.now(), lastAckAt = 0, minGapMs = SLOW_ACK_MIN_GAP_MS, replyStarted = false } = {}) {
  if (turnFinalized || replyStarted) return false;
  if (!Number.isFinite(now)) return false;
  if (!lastAckAt) return true;
  return now - Number(lastAckAt) >= minGapMs;
}

/**
 * v1.98.6 — a DELIVERED reply releases the anti-spam floor. Live 2026-11-30: the
 * floor persisted across turns, so in any active conversation (turns < 60 s
 * apart) the slow ack could never fire — the measured ack rate on slow turns was
 * 0%. Outage protection is unchanged: a turn that never delivers never resets
 * the floor, so a broken send path still cannot spam "Still with you…".
 */
export function resetAckFloor(session) {
  if (session && typeof session === 'object') session.lastSlowAckAt = 0;
  return session;
}

export default {
  SLOW_ACK_LINES,
  SLOW_ACK_DEFAULT_MS,
  SLOW_ACK_MIN_GAP_MS,
  resolveSlowAckMs,
  pickSlowAckLine,
  shouldSendSlowAck,
  resetAckFloor
};
