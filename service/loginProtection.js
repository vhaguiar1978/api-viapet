const WINDOW_MS = Math.max(60_000, Number(process.env.LOGIN_RATE_WINDOW_MS) || 15 * 60_000);
const BLOCK_MS = Math.max(60_000, Number(process.env.LOGIN_RATE_BLOCK_MS) || 15 * 60_000);
const MAX_IP_ATTEMPTS = Math.max(3, Number(process.env.LOGIN_RATE_MAX_IP) || 12);
const MAX_ACCOUNT_ATTEMPTS = Math.max(3, Number(process.env.LOGIN_RATE_MAX_ACCOUNT) || 5);

const attempts = new Map();

function normalize(value) {
  return String(value || "unknown").trim().toLowerCase();
}

function read(key, now) {
  const current = attempts.get(key);
  if (!current || current.windowStartedAt + WINDOW_MS <= now) {
    const fresh = { count: 0, windowStartedAt: now, blockedUntil: 0 };
    attempts.set(key, fresh);
    return fresh;
  }
  return current;
}

export function checkLoginRateLimit({ ip, account }, now = Date.now()) {
  const records = [read(`ip:${normalize(ip)}`, now), read(`account:${normalize(account)}`, now)];
  const blockedUntil = Math.max(...records.map((record) => record.blockedUntil || 0));
  return {
    allowed: blockedUntil <= now,
    retryAfterSeconds: blockedUntil > now ? Math.max(1, Math.ceil((blockedUntil - now) / 1000)) : 0,
  };
}

export function recordFailedLogin({ ip, account }, now = Date.now()) {
  const definitions = [
    [`ip:${normalize(ip)}`, MAX_IP_ATTEMPTS],
    [`account:${normalize(account)}`, MAX_ACCOUNT_ATTEMPTS],
  ];
  let blockedUntil = 0;
  for (const [key, limit] of definitions) {
    const record = read(key, now);
    record.count += 1;
    if (record.count >= limit) record.blockedUntil = Math.max(record.blockedUntil, now + BLOCK_MS);
    blockedUntil = Math.max(blockedUntil, record.blockedUntil || 0);
  }
  return { blocked: blockedUntil > now, blockedUntil };
}

export function clearAccountLoginFailures(account) {
  attempts.delete(`account:${normalize(account)}`);
}

export function resetLoginProtectionForTests() {
  attempts.clear();
}
