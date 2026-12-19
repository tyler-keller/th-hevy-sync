// Date helpers. Calendar dates are 'YYYY-MM-DD' strings handled in UTC to avoid DST drift.

export function addDays(date, n) {
  const d = typeof date === 'string' ? new Date(`${date}T00:00:00Z`) : new Date(date.getTime());
  d.setUTCDate(d.getUTCDate() + n);
  return d;
}

export function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

export function today(tz) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/** Offset in minutes of `tz` from UTC at the instant `utcMs`. */
function tzOffsetMinutes(tz, utcMs) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - utcMs) / 60000);
}

/** Convert a wall-clock time on a calendar date in `tz` to a UTC ISO timestamp (no millis). */
export function zonedToUtcIso(date, hhmm, tz) {
  const [h, m] = hhmm.split(':').map(Number);
  const [Y, M, D] = date.split('-').map(Number);
  const guess = Date.UTC(Y, M - 1, D, h, m);
  let ms = guess - tzOffsetMinutes(tz, guess) * 60000;
  // Second pass settles times near a DST transition.
  ms = guess - tzOffsetMinutes(tz, ms) * 60000;
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}
