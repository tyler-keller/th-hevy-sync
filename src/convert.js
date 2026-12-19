// Convert a parsed TrainHeroic workout into a Hevy POST /v1/workouts body.

import { createHash } from 'node:crypto';
import { zonedToUtcIso } from './time.js';

const LB_TO_KG = 0.45359237;
const TO_METERS = { m: 1, yd: 0.9144, mi: 1609.344, ft: 0.3048, in: 0.0254 };
const HEVY_RPE = [6, 7, 7.5, 8, 8.5, 9, 9.5, 10];

// Which set fields each Hevy exercise type accepts.
export const FIELDS_BY_TYPE = {
  weight_reps: ['weight_kg', 'reps', 'rpe'],
  reps_only: ['reps', 'rpe'],
  bodyweight_reps: ['weight_kg', 'reps', 'rpe'], // weight = added load
  bodyweight_assisted_reps: ['weight_kg', 'reps', 'rpe'], // weight = assistance
  duration: ['duration_seconds'],
  weight_duration: ['weight_kg', 'duration_seconds'],
  distance_duration: ['distance_meters', 'duration_seconds'],
  short_distance_weight: ['distance_meters', 'weight_kg'],
};

export const MARKER_RE = /\[th:(\d+)\]/;
export const marker = (id) => `[th:${id}]`;

/** Leading number of a cell like "225", "8-12", "5+" or "1:30" (mm:ss for durations). */
export function parseNumber(v, unit) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (unit === 'sec' && /^\d+:\d{1,2}(:\d{1,2})?$/.test(s)) {
    return s.split(':').map(Number).reduce((acc, n) => acc * 60 + n, 0);
  }
  const m = s.match(/^-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
}

function snapRpe(v) {
  if (v === null || v < 6) return null;
  return HEVY_RPE.reduce((best, x) => (Math.abs(x - v) < Math.abs(best - v) ? x : best), HEVY_RPE[0]);
}

/** Translate one performed TrainHeroic set into Hevy set fields (before type filtering). */
export function convertSet(set, units, weightUnit) {
  const out = { weight_kg: null, reps: null, distance_meters: null, duration_seconds: null, rpe: null };
  const dropped = [];
  [set.p1, set.p2].forEach((raw, i) => {
    const unit = units[i];
    if (raw === null || unit === null) return;
    const n = parseNumber(raw, unit);
    if (n === null) {
      dropped.push(`${raw}${unit ? ` ${unit}` : ''}`);
      return;
    }
    switch (unit) {
      case 'reps':
        out.reps = Math.round(n);
        break;
      case 'lb':
        out.weight_kg = Math.round((weightUnit === 'kg' ? n : n * LB_TO_KG) * 100) / 100;
        break;
      case 'sec':
        out.duration_seconds = Math.round(n);
        break;
      case 'rpe':
        out.rpe = snapRpe(n);
        break;
      default:
        if (unit in TO_METERS) out.distance_meters = Math.round(n * TO_METERS[unit]);
        else dropped.push(`${raw} ${unit}`); // %max, bpm: no Hevy field
    }
  });
  return { fields: out, dropped };
}

export function filterForType(fields, hevyType) {
  const allowed = FIELDS_BY_TYPE[hevyType];
  const set = { type: 'normal' };
  for (const [k, v] of Object.entries(fields)) {
    if (v === null) continue;
    if (allowed && !allowed.includes(k)) continue;
    set[k] = v;
  }
  return set;
}

export const hasData = (s) => Object.keys(s).some((k) => k !== 'type' && k !== 'rpe');

/** Hevy exercise_type for a new custom template, from the TrainHeroic units of an exercise. */
export function exerciseTypeForUnits(units) {
  const has = (u) => units.includes(u);
  const distance = units.some((u) => u in TO_METERS);
  if (distance && has('sec')) return 'distance_duration';
  if (distance && has('lb')) return 'short_distance_weight';
  if (distance) return 'distance_duration';
  if (has('sec') && has('lb')) return 'weight_duration';
  if (has('sec')) return 'duration';
  if (has('lb')) return 'weight_reps';
  return 'reps_only';
}

/**
 * Build the Hevy workout body.
 * resolve(exercise) -> { id, type } | null  (null = exercise is skipped)
 * Returns { workout, skippedExercises, notes } or { workout: null } when nothing is left.
 */
export function toHevyWorkout(th, resolve, opts) {
  const { weightUnit = 'lb', tz = 'UTC', startTime = '12:00', durationMinutes = 60, isPrivate = false } = opts;
  const exercises = [];
  const skippedExercises = [];
  const superset = new Map();

  for (const ex of th.exercises) {
    const target = resolve(ex);
    if (!target) {
      skippedExercises.push(ex.title);
      continue;
    }
    const dropped = [];
    const sets = [];
    for (const s of ex.sets) {
      const { fields, dropped: d } = convertSet(s, ex.units, weightUnit);
      dropped.push(...d);
      const hs = filterForType(fields, target.type);
      if (hasData(hs)) sets.push(hs);
    }
    if (sets.length === 0) {
      skippedExercises.push(ex.title);
      continue;
    }
    const noteParts = [];
    if (ex.notes) noteParts.push(ex.notes);
    if (target.title && target.title !== ex.title) noteParts.push(`TrainHeroic: ${ex.title}`);
    if (dropped.length) noteParts.push(`Unconverted values: ${dropped.join(', ')}`);
    let supersetId = null;
    if (ex.superset !== null) {
      if (!superset.has(ex.superset)) superset.set(ex.superset, superset.size);
      supersetId = superset.get(ex.superset);
    }
    exercises.push({
      exercise_template_id: target.id,
      superset_id: supersetId,
      notes: noteParts.length ? noteParts.join('\n') : null,
      sets,
    });
  }

  if (exercises.length === 0) return { workout: null, skippedExercises };

  const start = zonedToUtcIso(th.date, startTime, tz);
  const end = new Date(Date.parse(start) + durationMinutes * 60000).toISOString().replace('.000Z', 'Z');
  const desc = [];
  if (th.notes) desc.push(th.notes);
  const meta = [th.program, th.rpe !== null && th.rpe !== undefined ? `session RPE ${th.rpe}` : null].filter(Boolean);
  if (meta.length) desc.push(meta.join(' · '));
  desc.push(`Synced from TrainHeroic ${marker(th.id)}`);

  return {
    workout: {
      title: th.title,
      description: desc.join('\n\n'),
      start_time: start,
      end_time: end,
      is_private: isPrivate,
      exercises,
    },
    skippedExercises,
  };
}

export function hashWorkout(workout) {
  return createHash('sha256').update(JSON.stringify(workout)).digest('hex').slice(0, 16);
}
