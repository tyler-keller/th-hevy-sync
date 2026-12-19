// Build a Strong-format CSV of TrainHeroic sessions, for Hevy's free "Import Strong CSV" feature.
//
// Hevy's official API needs Hevy Pro, but every Hevy account can import a workout history exported from the
// Strong app (Profile -> Settings -> Export & Import Data -> Import Data -> Import Strong CSV). This writes
// that format. Layout follows the Fitbod->Hevy converter (github.com/sinan92/fitbod-to-hevy-converter), which
// targets Hevy's importer: semicolon separated, CRLF, a header row, free text quoted, weights in kg with a
// unit column, `Set Order` numbered per exercise.
//
// Exercise names must be Hevy's exact built-in titles (src/hevy-catalog.json). Hevy turns any other name into
// a custom exercise, and free accounts are capped at 7, so unmatched exercises are left out instead.

import { readFileSync } from 'node:fs';
import { convertSet, filterForType, hasData } from './convert.js';

export const STRONG_COLUMNS = [
  'Date',
  'Workout Name',
  'Exercise Name',
  'Set Order',
  'Weight',
  'Weight Unit',
  'Reps',
  'RPE',
  'Distance',
  'Distance Unit',
  'Seconds',
  'Notes',
  'Workout Notes',
  'Workout Duration',
];
const QUOTED = new Set(['Workout Name', 'Exercise Name', 'Notes', 'Workout Notes']);
const SEP = ';';
const EOL = '\r\n';

/** Hevy's built-in exercises, minus archived ones (Hevy may not recognise those on import). */
export function loadCatalog(path = new URL('./hevy-catalog.json', import.meta.url)) {
  const { exercises } = JSON.parse(readFileSync(path, 'utf8'));
  return exercises.filter((e) => !e.archived).map((e) => ({ ...e, is_custom: false }));
}

export function csvField(value, quote = false) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  return quote || s.includes(SEP) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const pad = (n) => String(n).padStart(2, '0');

/** "YYYY-MM-DD HH:mm:ss", `minutes` after `startTime` on `date`. Wraps within the day. */
function localStamp(date, startTime, minutes) {
  const [h, m] = startTime.split(':').map(Number);
  const t = Math.min(h * 60 + m + minutes, 23 * 60 + 59);
  return `${date} ${pad(Math.floor(t / 60))}:${pad(t % 60)}:00`;
}

const round = (n, places) => Math.round(n * 10 ** places) / 10 ** places;
// Notes stay on one line: line breaks inside quoted fields are valid CSV, but there's no need to test Hevy's parser on them.
const oneLine = (parts) => parts.filter(Boolean).map((p) => String(p).replace(/\s*[\r\n]+\s*/g, ' ').trim()).filter(Boolean).join(' · ');

/**
 * Rows for parsed TrainHeroic sessions.
 * resolve(exercise) -> { title, type } for a Hevy built-in exercise, or null to leave it out.
 * Returns { rows, stats: { workouts, sets, skippedExercises: Map<title, sets>, emptyWorkouts } }.
 */
export function toStrongRows(
  workouts,
  resolve,
  { weightUnit = 'lb', startTime = '12:00', durationMinutes = 60, workoutNotes = true, exerciseAnnotations = true } = {},
) {
  const rows = [];
  const stats = { workouts: 0, sets: 0, skippedExercises: new Map(), emptyWorkouts: [] };
  const perDayMinutes = new Map(); // date -> minutes already used that day, so same-day sessions don't overlap or merge

  for (const w of [...workouts].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)) {
    const blocks = [];
    for (const ex of w.exercises) {
      const target = resolve(ex);
      if (!target) {
        stats.skippedExercises.set(ex.title, (stats.skippedExercises.get(ex.title) ?? 0) + ex.sets.length);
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
      if (!sets.length) continue;
      const notes = [];
      if (ex.notes) notes.push(ex.notes);
      if (exerciseAnnotations && target.title !== ex.title) notes.push(`TrainHeroic: ${ex.title}`);
      if (exerciseAnnotations && dropped.length) notes.push(`Not converted: ${dropped.join(', ')}`);
      // Consecutive blocks of the same Hevy exercise (e.g. two TrainHeroic names mapped to one) become one exercise.
      const last = blocks.at(-1);
      if (last && last.title === target.title) {
        last.sets.push(...sets);
        if (notes.length) last.notes.push(...notes);
      } else blocks.push({ title: target.title, sets, notes });
    }
    if (!blocks.length) {
      stats.emptyWorkouts.push(w);
      continue;
    }

    const minutes = w.durationMin > 0 ? w.durationMin : durationMinutes; // TrainHeroic's session length when it has one
    const offset = perDayMinutes.get(w.date) ?? 0;
    perDayMinutes.set(w.date, offset + minutes + 15);
    const date = localStamp(w.date, startTime, offset);
    const notesText = workoutNotes ? oneLine([w.notes, w.program, w.rpe !== null && w.rpe !== undefined ? `session RPE ${w.rpe}` : null]) : '';
    stats.workouts += 1;

    for (const b of blocks) {
      b.sets.forEach((s, i) => {
        stats.sets += 1;
        const hasDistance = s.distance_meters !== undefined;
        rows.push({
          Date: date,
          'Workout Name': w.title,
          'Exercise Name': b.title,
          'Set Order': i + 1,
          Weight: s.weight_kg !== undefined ? round(s.weight_kg, 2) : 0,
          'Weight Unit': 'kg',
          Reps: s.reps ?? 0,
          RPE: s.rpe ?? null,
          Distance: hasDistance ? s.distance_meters : null,
          'Distance Unit': hasDistance ? 'm' : null,
          Seconds: s.duration_seconds ?? 0,
          Notes: i === 0 ? oneLine(b.notes) : '',
          'Workout Notes': notesText,
          'Workout Duration': `${minutes}m`,
        });
      });
    }
  }
  return { rows, stats };
}

export function serializeStrongCsv(rows) {
  return [STRONG_COLUMNS.join(SEP), ...rows.map((r) => STRONG_COLUMNS.map((c) => csvField(r[c], QUOTED.has(c))).join(SEP))].join(EOL) + EOL;
}

/** resolve() for toStrongRows from a mapping.json object and the catalog. */
export function catalogResolver(mapping, catalog) {
  const byId = new Map(catalog.map((t) => [String(t.id), t]));
  return (ex) => {
    const e = mapping[ex.title];
    if (!e || e.skip || !e.hevy_id) return null;
    const t = byId.get(String(e.hevy_id));
    return t ? { id: t.id, title: t.title, type: t.type } : null;
  };
}
