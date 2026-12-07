// Lightweight SQLite-backed provider health and cooldown circuit breaker.
// Tracks definitive provider-level rejections (401/402/403/429) without altering
// fail-closed project admission or retrying ambiguous 5xx/timeout outcomes.

export const DEFAULT_COOLDOWN_SECONDS = Object.freeze({
  billing_exhausted: 1800,
  rate_limited: 900,
  auth_rejected: 1800,
});

export const MAX_COOLDOWN_SECONDS = 21600;

export function classifyRejectionCooldown(httpStatus) {
  if (httpStatus === 402) return 'billing_exhausted';
  if (httpStatus === 429) return 'rate_limited';
  if (httpStatus === 401 || httpStatus === 403) return 'auth_rejected';
  return null;
}

export function parseRetryAfterSeconds(headers, nowMs = Date.now()) {
  const raw = typeof headers?.get === 'function' ? headers.get('retry-after') : null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return Math.min(parsed, MAX_COOLDOWN_SECONDS);
    }
    return null;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return null;
  const delta = Math.ceil((timestamp - nowMs) / 1000);
  if (delta < 1) return null;
  return Math.min(delta, MAX_COOLDOWN_SECONDS);
}

export function initializeProviderHealth(sql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS provider_health (
    provider TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    reason TEXT,
    http_status INTEGER,
    cooldown_until REAL NOT NULL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL
  )`);
}

function resolveCooldownSeconds({reason, retryAfterSeconds = null, consecutiveFailures = 1, env = {}}) {
  if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds >= 1) {
    return Math.min(retryAfterSeconds, MAX_COOLDOWN_SECONDS);
  }
  const override = Number(env?.PROVIDER_COOLDOWN_SECONDS);
  const base = Number.isFinite(override) && override >= 1
    ? Math.floor(override)
    : (DEFAULT_COOLDOWN_SECONDS[reason] ?? 900);
  const multiplier = Math.min(4, 2 ** Math.max(0, consecutiveFailures - 1));
  return Math.min(MAX_COOLDOWN_SECONDS, base * multiplier);
}

export function getProviderHealth(sql, provider, nowSec = Date.now() / 1000) {
  const row = sql.exec(
    'SELECT provider,status,reason,http_status,cooldown_until,consecutive_failures,updated_at FROM provider_health WHERE provider=?',
    provider,
  ).toArray()[0];
  if (!row) {
    return {
      provider,
      status: 'healthy',
      coolingDown: false,
      reason: null,
      httpStatus: null,
      cooldownUntil: 0,
      consecutiveFailures: 0,
      updatedAt: null,
    };
  }
  const coolingDown = row.status === 'cooldown' && Number(row.cooldown_until) > nowSec;
  return {
    provider: row.provider,
    status: coolingDown ? 'cooldown' : 'healthy',
    coolingDown,
    reason: coolingDown ? (row.reason ?? 'unavailable') : null,
    httpStatus: Number.isInteger(row.http_status) ? row.http_status : null,
    cooldownUntil: coolingDown ? Number(row.cooldown_until) : 0,
    consecutiveFailures: Number.isInteger(row.consecutive_failures) ? row.consecutive_failures : 0,
    updatedAt: Number.isFinite(row.updated_at) ? Number(row.updated_at) : null,
  };
}

export function recordProviderFailure(
  sql,
  provider,
  {reason, httpStatus = null, retryAfterSeconds = null, nowSec = Date.now() / 1000, env = {}} = {},
) {
  if (!reason) return null;
  const existing = sql.exec(
    'SELECT consecutive_failures FROM provider_health WHERE provider=?',
    provider,
  ).toArray()[0];
  const failures = (Number.isInteger(existing?.consecutive_failures) ? existing.consecutive_failures : 0) + 1;
  const duration = resolveCooldownSeconds({reason, retryAfterSeconds, consecutiveFailures: failures, env});
  const cooldownUntil = nowSec + duration;
  sql.exec(
    `INSERT INTO provider_health(provider,status,reason,http_status,cooldown_until,consecutive_failures,updated_at)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(provider) DO UPDATE SET
       status=excluded.status,
       reason=excluded.reason,
       http_status=excluded.http_status,
       cooldown_until=excluded.cooldown_until,
       consecutive_failures=excluded.consecutive_failures,
       updated_at=excluded.updated_at`,
    provider,
    'cooldown',
    reason,
    Number.isInteger(httpStatus) ? httpStatus : null,
    cooldownUntil,
    failures,
    nowSec,
  );
  return getProviderHealth(sql, provider, nowSec);
}

export function recordProviderSuccess(sql, provider, nowSec = Date.now() / 1000) {
  sql.exec(
    `INSERT INTO provider_health(provider,status,reason,http_status,cooldown_until,consecutive_failures,updated_at)
     VALUES(?,'healthy',NULL,NULL,0,0,?)
     ON CONFLICT(provider) DO UPDATE SET
       status='healthy',
       reason=NULL,
       http_status=NULL,
       cooldown_until=0,
       consecutive_failures=0,
       updated_at=excluded.updated_at`,
    provider,
    nowSec,
  );
}

export function listProviderHealth(sql, nowSec = Date.now() / 1000) {
  return sql.exec(
    'SELECT provider,status,reason,http_status,cooldown_until,consecutive_failures,updated_at FROM provider_health ORDER BY provider ASC',
  ).toArray().map((row) => {
    const coolingDown = row.status === 'cooldown' && Number(row.cooldown_until) > nowSec;
    return {
      provider: row.provider,
      status: coolingDown ? 'cooldown' : 'healthy',
      coolingDown,
      reason: coolingDown ? (row.reason ?? 'unavailable') : null,
      httpStatus: Number.isInteger(row.http_status) ? row.http_status : null,
      cooldownUntil: coolingDown ? Number(row.cooldown_until) : 0,
      consecutiveFailures: Number.isInteger(row.consecutive_failures) ? row.consecutive_failures : 0,
      updatedAt: Number.isFinite(row.updated_at) ? Number(row.updated_at) : null,
    };
  });
}
