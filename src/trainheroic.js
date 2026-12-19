// Minimal client for TrainHeroic's undocumented athlete API.
//
// Endpoints and field semantics come from the MIT-licensed trainheroic-unofficial project
// (github.com/alandotcom/trainheroic-unofficial), which reverse-engineered them:
//   POST https://apis.trainheroic.com/auth   (form: email, password) -> { id, session_id }
//   GET  https://api.trainheroic.com/user/simple
//   GET  https://api.trainheroic.com/v5/users/{id}
//   GET  https://api.trainheroic.com/3.0/athlete/programworkout/range?startDate=&endDate=
// Every request carries the session id in a `session-token` header.

import { requestJson, HttpError } from './http.js';
import { addDays, isoDate } from './time.js';

const AUTH_URL = 'https://apis.trainheroic.com/auth';
const API_BASE = 'https://api.trainheroic.com';

// TrainHeroic parameter-type codes -> unit labels.
export const PARAM_UNIT = {
  0: null,
  1: 'lb', // weight; the value is in the athlete's display unit (see weightUnit in convert.js)
  2: '%max',
  3: 'reps',
  4: 'sec',
  5: 'yd',
  6: 'm',
  7: 'in',
  10: 'mi',
  11: 'ft',
  12: 'in',
  13: 'bpm',
  14: 'rpe',
  18: 'sec',
};

export class TrainHeroicClient {
  constructor({ email, password, fetchImpl = globalThis.fetch }) {
    this.email = email;
    this.password = password;
    this.fetch = fetchImpl;
    this.session = null;
  }

  async login() {
    const { data } = await requestJson(this.fetch, 'POST', AUTH_URL, {
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ email: this.email, password: this.password }).toString(),
      retries: 2,
    });
    if (!data || !data.session_id) throw new Error('TrainHeroic login returned no session_id.');
    this.session = data.session_id;
    this.userId = data.id;
    return data;
  }

  async get(path) {
    if (!this.session) await this.login();
    const url = `${API_BASE}${path}`;
    const headers = () => ({ accept: 'application/json', 'session-token': this.session });
    try {
      return (await requestJson(this.fetch, 'GET', url, { headers: headers() })).data;
    } catch (err) {
      if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
        await this.login();
        return (await requestJson(this.fetch, 'GET', url, { headers: headers() })).data;
      }
      throw err;
    }
  }

  async whoami() {
    return this.get('/user/simple');
  }

  /** Best guess at whether the athlete logs weights in kg. Returns null when unknown. */
  async usesMetric() {
    const me = await this.whoami();
    const id = me?.id;
    if (!id) return null;
    const profile = unwrap(await this.get(`/v5/users/${id}`));
    const v = profile?.use_metric ?? profile?.useMetric;
    if (v === undefined || v === null) return null;
    return v === true || v === 1 || v === '1';
  }

  /** Raw program-workout rows for an inclusive date range, fetched in windows (long spans 504). */
  async workoutsInRange(startDate, endDate, windowDays = 60, { onWindow } = {}) {
    const byId = new Map();
    const totalWindows = Math.max(1, Math.ceil((Date.parse(endDate) - Date.parse(startDate)) / 86400000 / windowDays + 1e-9));
    let done = 0;
    let cursor = startDate;
    while (cursor <= endDate) {
      const winEnd = minDate(isoDate(addDays(cursor, windowDays - 1)), endDate);
      const rows = unwrap(await this.get(`/3.0/athlete/programworkout/range?startDate=${cursor}&endDate=${winEnd}`));
      for (const row of Array.isArray(rows) ? rows : []) {
        const key = row?.id ?? `${row?.date}:${row?.workout_title}`;
        if (!byId.has(key)) byId.set(key, row);
      }
      done += 1;
      onWindow?.({ done, total: Math.max(done, totalWindows), through: winEnd });
      cursor = isoDate(addDays(winEnd, 1));
    }
    return [...byId.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }
}

function minDate(a, b) {
  return a < b ? a : b;
}

function unwrap(body) {
  if (body && typeof body === 'object' && !Array.isArray(body) && 'data' in body) {
    const keys = Object.keys(body);
    if (keys.every((k) => ['success', 'data', 'message', 'error'].includes(k))) return body.data;
  }
  return body;
}

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function toInt(v) {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  return null;
}

const nonEmpty = (v) => v !== undefined && v !== null && String(v).trim() !== '';
const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/**
 * Reduce one raw range row to what the athlete actually performed.
 *
 * The saved copy (`summarizedSavedWorkout.saved_workout`) pre-fills every slot with the
 * prescription, so a slot only counts as performed when `param_{i}_made === 1`.
 *
 * Returns { id, date, title, program, notes, rpe, personal, exercises: [{ thExerciseId, title,
 * notes, units: [u1, u2], superset, sets: [{ p1, p2 }] }] }. Exercises with nothing performed are
 * dropped, so a workout with exercises.length === 0 was not logged.
 */
export function parseWorkout(raw) {
  const ssw = isRecord(raw?.summarizedSavedWorkout) ? raw.summarizedSavedWorkout : {};
  const prescription = isRecord(ssw.workout) ? ssw.workout : {};
  const saved = isRecord(ssw.saved_workout) ? ssw.saved_workout : {};

  // Prescription exercise rows by id, for titles and unit types the saved row may omit.
  const templates = new Map();
  for (const set of arr(prescription.workoutSets)) {
    for (const ex of arr(set.workoutSetExercises)) {
      const id = toInt(ex.id);
      if (id !== null) templates.set(id, ex);
    }
  }

  const exercises = [];
  let blockIndex = 0;
  for (const key of ['workoutSets', 'addedWorkoutSets']) {
    for (const set of arr(saved[key])) {
      blockIndex += 1;
      const rows = arr(set.workoutSetExercises);
      const isSuperset = rows.length > 1 && (set.is_super_set === 1 || set.is_super_set === true || set.is_super_set === '1');
      for (const ex of rows) {
        const tpl = templates.get(toInt(ex.workout_set_exercise_id)) ?? {};
        const sets = [];
        for (let i = 1; i <= 10; i += 1) {
          if (toInt(ex[`param_${i}_made`]) !== 1) continue;
          const p1 = ex[`param_1_data_${i}`];
          const p2 = ex[`param_2_data_${i}`];
          if (!nonEmpty(p1) && !nonEmpty(p2)) continue;
          sets.push({ p1: nonEmpty(p1) ? String(p1).trim() : null, p2: nonEmpty(p2) ? String(p2).trim() : null });
        }
        if (sets.length === 0) continue;
        const t1 = toInt(ex.param_1_type ?? tpl.param_1_type);
        const t2 = toInt(ex.param_2_type ?? tpl.param_2_type);
        exercises.push({
          thExerciseId: toInt(ex.exercise_id ?? tpl.exercise_id),
          title: str(ex.exercise_title) ?? str(ex.title) ?? str(tpl.title) ?? '(unnamed exercise)',
          notes: str(ex.notes),
          units: [PARAM_UNIT[t1] ?? null, PARAM_UNIT[t2] ?? null],
          superset: isSuperset ? blockIndex : null,
          sets,
        });
      }
    }
  }

  const { minutes: durationMin, source: durationSource } = sessionDuration(saved, raw);
  return {
    id: toInt(raw?.id),
    date: str(raw?.date)?.slice(0, 10) ?? null,
    durationMin,
    durationSource, // which field the duration came from (for diagnostics), or null
    timeKeys: timeKeyNames(saved, raw),
    title: str(raw?.workout_title) ?? str(prescription.title) ?? 'TrainHeroic workout',
    program: str(raw?.program_title) ?? str(raw?.team_title),
    notes: str(saved.notes),
    rpe: toInt(saved.rpe),
    personal: raw?.personal_cal === true,
    exercises,
  };
}

function arr(v) {
  return Array.isArray(v) ? v.filter(isRecord) : [];
}

// Session length. The athlete range response's duration field isn't documented by trainheroic-unofficial; the coach
// calendar calls it `session_duration` (minutes). Check that first, then other plausible names and start/end stamps.
const DURATION_MINUTE_KEYS = ['session_duration', 'duration_minutes', 'durationMinutes', 'sessionDuration', 'workout_duration', 'duration'];
const DURATION_SECOND_KEYS = ['duration_seconds', 'durationSeconds', 'elapsed_seconds', 'elapsed_time', 'time_spent', 'total_time'];
const START_KEYS = ['started_at', 'start_time', 'startTime', 'date_started'];
const END_KEYS = ['completed_at', 'end_time', 'endTime', 'date_completed', 'finished_at'];

function sessionDuration(saved, raw) {
  for (const [obj, where] of [[saved, 'saved_workout'], [raw, 'item']]) {
    for (const k of DURATION_MINUTE_KEYS) {
      const n = Number(obj?.[k]);
      // A bare "duration" over 6 hours is almost certainly seconds.
      if (Number.isFinite(n) && n > 0) return { minutes: Math.round(n > 360 ? n / 60 : n), source: `${where}.${k}` };
    }
    for (const k of DURATION_SECOND_KEYS) {
      const n = Number(obj?.[k]);
      if (Number.isFinite(n) && n > 0) return { minutes: Math.max(1, Math.round(n / 60)), source: `${where}.${k}` };
    }
    const start = START_KEYS.map((k) => Date.parse(obj?.[k] ?? '')).find(Number.isFinite);
    const end = END_KEYS.map((k) => Date.parse(obj?.[k] ?? '')).find(Number.isFinite);
    if (start && end && end > start && end - start < 8 * 3600e3) return { minutes: Math.max(1, Math.round((end - start) / 60000)), source: `${where}.start/end` };
  }
  return { minutes: null, source: null };
}

/** Names (never values) of time-looking fields, so the right duration field can be found from logs. */
function timeKeyNames(saved, raw) {
  const pick = (obj, where) => Object.keys(isRecord(obj) ? obj : {}).filter((k) => /dur|time|elapsed|start|end|complet|finish/i.test(k)).map((k) => `${where}.${k}`);
  return [...pick(saved, 'saved_workout'), ...pick(raw, 'item')];
}
