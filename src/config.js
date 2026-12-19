import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** Load KEY=VALUE lines from a .env file without overriding variables already set. */
export function loadDotEnv(path) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trimStart().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

export function loadConfig(env = process.env) {
  const num = (k, d) => (env[k] !== undefined && env[k] !== '' ? Number(env[k]) : d);
  const cfg = {
    thEmail: env.TRAINHEROIC_EMAIL,
    thPassword: env.TRAINHEROIC_PASSWORD,
    hevyApiKey: env.HEVY_API_KEY,
    dataDir: resolve(env.DATA_DIR || './data'),
    tz: env.SYNC_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    startTime: env.WORKOUT_START_TIME || '12:00',
    durationMinutes: num('WORKOUT_DURATION_MIN', 60),
    weightUnit: (env.TH_WEIGHT_UNIT || 'auto').toLowerCase(),
    autoMatchThreshold: num('AUTO_MATCH_THRESHOLD', 0.85),
    lookbackDays: num('LOOKBACK_DAYS', 14),
    firstSyncDays: num('FIRST_SYNC_DAYS', 30),
    isPrivate: /^(1|true|yes)$/i.test(env.HEVY_PRIVATE || ''),
  };
  if (!['auto', 'lb', 'kg'].includes(cfg.weightUnit)) throw new Error('TH_WEIGHT_UNIT must be auto, lb or kg.');
  if (!/^\d{1,2}:\d{2}$/.test(cfg.startTime)) throw new Error('WORKOUT_START_TIME must be HH:MM.');
  return cfg;
}

export function requireCreds(cfg, { th = true, hevy = true } = {}) {
  const missing = [];
  if (th && !cfg.thEmail) missing.push('TRAINHEROIC_EMAIL');
  if (th && !cfg.thPassword) missing.push('TRAINHEROIC_PASSWORD');
  if (hevy && !cfg.hevyApiKey) missing.push('HEVY_API_KEY');
  if (missing.length) throw new Error(`Missing settings: ${missing.join(', ')} (set them in .env or the environment).`);
}
