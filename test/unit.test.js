import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWorkout } from '../src/trainheroic.js';
import { score, suggest } from '../src/matcher.js';
import { convertSet, toHevyWorkout, parseNumber, exerciseTypeForUnits } from '../src/convert.js';
import { zonedToUtcIso } from '../src/time.js';
import { rawSession, rawUnlogged, HEVY_TEMPLATES } from './fixtures.js';

test('parseWorkout keeps only made sets and merges template info', () => {
  const w = parseWorkout(rawSession());
  assert.equal(w.id, 101);
  assert.equal(w.date, '2026-12-10');
  assert.equal(w.notes, 'good day');
  assert.equal(w.rpe, 8);
  const squat = w.exercises.find((e) => e.thExerciseId === 55);
  assert.equal(squat.title, 'Barbell Back Squat');
  assert.deepEqual(squat.units, ['reps', 'lb']);
  assert.deepEqual(squat.sets, [
    { p1: '5', p2: '225' },
    { p1: '5', p2: '235' },
    { p1: '4', p2: '245' },
  ]);
  assert.equal(squat.notes, 'felt fast');
  const curl = w.exercises.find((e) => e.title === 'DB Curl');
  assert.ok(curl.superset !== null);
  assert.equal(w.exercises.length, 4);
});

test('parseWorkout reports no exercises for a prescription-only session', () => {
  assert.equal(parseWorkout(rawUnlogged()).exercises.length, 0);
});

test('matcher maps common TrainHeroic names onto Hevy titles', () => {
  const cases = {
    'Barbell Back Squat': 'Squat (Barbell)',
    'DB Curl': 'Bicep Curl (Dumbbell)',
    'BB Bench Press': 'Bench Press (Barbell)',
    'RDL': 'Romanian Deadlift (Barbell)',
    'Pull-ups': 'Pull Up',
    'Plank': 'Plank',
    'Lat Pull Down': 'Lat Pulldown (Cable)',
  };
  for (const [th, hevy] of Object.entries(cases)) {
    assert.equal(suggest(th, HEVY_TEMPLATES, 1)[0].title, hevy, th);
  }
  assert.equal(score('Plank', 'Plank'), 1);
  assert.ok(suggest('Mystery Sled Thing', HEVY_TEMPLATES, 1)[0].score < 0.85);
});

test('convertSet converts units', () => {
  assert.deepEqual(convertSet({ p1: '5', p2: '225' }, ['reps', 'lb'], 'lb').fields, {
    weight_kg: 102.06, reps: 5, distance_meters: null, duration_seconds: null, rpe: null,
  });
  assert.equal(convertSet({ p1: '5', p2: '100' }, ['reps', 'lb'], 'kg').fields.weight_kg, 100);
  assert.equal(convertSet({ p1: '1:30', p2: null }, ['sec', null], 'lb').fields.duration_seconds, 90);
  assert.equal(convertSet({ p1: '400', p2: null }, ['m', null], 'lb').fields.distance_meters, 400);
  assert.equal(convertSet({ p1: '100', p2: null }, ['yd', null], 'lb').fields.distance_meters, 91);
  assert.equal(convertSet({ p1: '8', p2: '7.7' }, ['reps', 'rpe'], 'lb').fields.rpe, 7.5);
  assert.deepEqual(convertSet({ p1: 'AMRAP', p2: '135' }, ['reps', 'lb'], 'lb').dropped, ['AMRAP reps']);
  assert.equal(parseNumber('8-12', 'reps'), 8);
});

test('exerciseTypeForUnits picks a Hevy type', () => {
  assert.equal(exerciseTypeForUnits(['reps', 'lb']), 'weight_reps');
  assert.equal(exerciseTypeForUnits(['reps', null]), 'reps_only');
  assert.equal(exerciseTypeForUnits(['sec', null]), 'duration');
  assert.equal(exerciseTypeForUnits(['m', 'sec']), 'distance_duration');
});

test('zonedToUtcIso handles offsets and DST', () => {
  assert.equal(zonedToUtcIso('2026-12-10', '12:00', 'America/New_York'), '2026-12-10T17:00:00Z');
  assert.equal(zonedToUtcIso('2026-07-10', '12:00', 'America/New_York'), '2026-07-10T16:00:00Z');
  assert.equal(zonedToUtcIso('2026-12-10', '07:30', 'Europe/Berlin'), '2026-12-10T06:30:00Z');
});

test('toHevyWorkout builds a valid body and filters fields by exercise type', () => {
  const w = parseWorkout(rawSession());
  const byTitle = {
    'Barbell Back Squat': { id: 'D04AC939', type: 'weight_reps', title: 'Squat (Barbell)' },
    Plank: { id: 'C6272009', type: 'duration', title: 'Plank' },
    'DB Curl': { id: 'A1B2C3D4', type: 'weight_reps', title: 'Bicep Curl (Dumbbell)' },
  };
  const { workout, skippedExercises } = toHevyWorkout(w, (ex) => byTitle[ex.title] ?? null, {
    tz: 'America/Denver', startTime: '06:00', durationMinutes: 75,
  });
  assert.deepEqual(skippedExercises, ['Mystery Sled Thing']);
  assert.equal(workout.title, 'Lower A');
  assert.equal(workout.start_time, '2026-12-10T13:00:00Z');
  assert.equal(workout.end_time, '2026-12-10T14:15:00Z');
  assert.match(workout.description, /\[th:101\]/);
  assert.match(workout.description, /session RPE 8/);
  const squat = workout.exercises[0];
  assert.equal(squat.sets.length, 3);
  assert.deepEqual(squat.sets[2], { type: 'normal', weight_kg: 111.13, reps: 4 });
  assert.match(squat.notes, /felt fast/);
  assert.match(squat.notes, /TrainHeroic: Barbell Back Squat/);
  assert.deepEqual(workout.exercises[1].sets, [{ type: 'normal', duration_seconds: 90 }]);
  assert.equal(workout.exercises[2].superset_id, 0);
});
