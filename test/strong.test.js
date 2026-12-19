import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWorkout } from '../src/trainheroic.js';
import { loadCatalog, toStrongRows, serializeStrongCsv, catalogResolver, STRONG_COLUMNS, csvField } from '../src/strong.js';
import { rawSession } from './fixtures.js';

const catalog = loadCatalog();
const byTitle = (t) => catalog.find((e) => e.title === t);

function parse(rows) {
  const lines = rows.split('\r\n');
  assert.equal(lines.at(-1), '', 'file ends with CRLF');
  return lines.slice(0, -1);
}

test('catalog: Hevy built-ins with stable ids, unique titles, archived ones excluded', () => {
  assert.ok(catalog.length > 400);
  assert.equal(byTitle('Squat (Barbell)').id, 'D04AC939'); // same id the Hevy API uses
  assert.equal(byTitle('Plank').type, 'duration');
  assert.equal(new Set(catalog.map((e) => e.title)).size, catalog.length);
  assert.ok(catalog.every((e) => !e.archived && e.is_custom === false));
});

test('strong csv: Hevy importer layout, kg weights, performed sets only, left-out exercises dropped', () => {
  const w = parseWorkout(rawSession());
  const mapping = {
    'Barbell Back Squat': { hevy_id: byTitle('Squat (Barbell)').id },
    Plank: { hevy_id: byTitle('Plank').id },
    'DB Curl': { hevy_id: byTitle('Bicep Curl (Dumbbell)').id },
    'Mystery Sled Thing': { skip: true },
  };
  const { rows, stats } = toStrongRows([w], catalogResolver(mapping, catalog), { weightUnit: 'lb', startTime: '07:30', durationMinutes: 60 });
  const lines = parse(serializeStrongCsv(rows));

  assert.equal(lines[0], STRONG_COLUMNS.join(';'));
  assert.equal(lines[0], 'Date;Workout Name;Exercise Name;Set Order;Weight;Weight Unit;Reps;RPE;Distance;Distance Unit;Seconds;Notes;Workout Notes;Workout Duration');
  assert.equal(stats.workouts, 1);
  assert.equal(stats.sets, 5); // 3 squat (the 4th was only prescribed) + 1 plank + 1 curl
  assert.deepEqual([...stats.skippedExercises], [['Mystery Sled Thing', 1]]);

  const squat = rows.filter((r) => r['Exercise Name'] === 'Squat (Barbell)');
  assert.deepEqual(squat.map((r) => r['Set Order']), [1, 2, 3]);
  assert.deepEqual(squat.map((r) => r.Weight), [102.06, 106.59, 111.13]); // 225/235/245 lb
  assert.deepEqual(squat.map((r) => r.Reps), [5, 5, 4]);
  assert.ok(squat.every((r) => r['Weight Unit'] === 'kg' && r.Date === '2026-12-10 07:30:00' && r['Workout Duration'] === '60m'));
  assert.equal(squat[0].Notes, 'felt fast · TrainHeroic: Barbell Back Squat');
  assert.equal(squat[1].Notes, '');
  assert.equal(squat[0]['Workout Notes'], 'good day · Off-season · session RPE 8');

  const plank = rows.find((r) => r['Exercise Name'] === 'Plank');
  assert.equal(plank.Seconds, 90); // "1:30"
  assert.equal(plank.Weight, 0);
  assert.equal(plank.Reps, 0);
  assert.ok(!rows.some((r) => r['Exercise Name'] === 'Mystery Sled Thing'));

  // Free text is quoted and on one line, numbers are bare, empty optionals are blank.
  assert.equal(lines[1], '2026-12-10 07:30:00;"Lower A";"Squat (Barbell)";1;102.06;kg;5;;;;0;"felt fast · TrainHeroic: Barbell Back Squat";"good day · Off-season · session RPE 8";60m');
  assert.equal(lines.length, 1 + 5, 'one physical line per set');
});

test('strong csv: kg logs stay kg; same-day sessions get separate times; distance and time convert', () => {
  const a = parseWorkout(rawSession({ id: 1, date: '2026-12-10' }));
  const b = parseWorkout(rawSession({ id: 2, date: '2026-12-10' }));
  const erg = {
    id: 3,
    date: '2026-12-11',
    title: 'Conditioning',
    program: null,
    notes: 'windy; "hard"\r\nlast 500 rough',
    rpe: null,
    exercises: [{ title: 'Row Erg', notes: null, units: ['m', 'sec'], superset: null, sets: [{ p1: '500', p2: '1:52' }, { p1: '500', p2: '1:55' }] }],
  };
  const mapping = {
    'Barbell Back Squat': { hevy_id: byTitle('Squat (Barbell)').id },
    'Row Erg': { hevy_id: byTitle('Rowing Machine').id },
  };
  const { rows, stats } = toStrongRows([b, erg, a], catalogResolver(mapping, catalog), { weightUnit: 'kg', startTime: '12:00', durationMinutes: 60 });
  assert.equal(stats.workouts, 3);
  const dates = [...new Set(rows.map((r) => r.Date))];
  assert.deepEqual(dates, ['2026-12-10 12:00:00', '2026-12-10 13:15:00', '2026-12-11 12:00:00']);
  assert.equal(rows.find((r) => r['Exercise Name'] === 'Squat (Barbell)').Weight, 225);

  const row = rows.filter((r) => r['Exercise Name'] === 'Rowing Machine');
  assert.deepEqual(row.map((r) => [r.Distance, r['Distance Unit'], r.Seconds, r.Weight, r.Reps]), [
    [500, 'm', 112, 0, 0],
    [500, 'm', 115, 0, 0],
  ]);
  const csv = serializeStrongCsv(rows);
  assert.ok(csv.includes(';"windy; ""hard"" last 500 rough";'), 'separator and quotes escaped, line breaks flattened');
});

test('strong csv: a session whose exercises are all left out is reported, not written', () => {
  const w = parseWorkout(rawSession());
  const { rows, stats } = toStrongRows([w], () => null, {});
  assert.equal(rows.length, 0);
  assert.equal(stats.emptyWorkouts.length, 1);
  assert.equal(csvField(null), '');
  assert.equal(csvField('a;b'), '"a;b"');
});

test('duration: TrainHeroic session length when present (minutes, seconds, or start/end), else the default', () => {
  const mins = parseWorkout(rawSession({ savedExtra: { session_duration: 48 } }));
  assert.equal(mins.durationMin, 48);
  assert.equal(mins.durationSource, 'saved_workout.session_duration');
  assert.equal(parseWorkout(rawSession({ savedExtra: { duration_seconds: 3720 } })).durationMin, 62);
  assert.equal(parseWorkout(rawSession({ savedExtra: { duration: 5400 } })).durationMin, 90); // bare "duration" > 6h => seconds
  const span = parseWorkout(rawSession({ savedExtra: { started_at: '2026-12-10 17:02:00', completed_at: '2026-12-10 18:17:30' } }));
  assert.equal(span.durationMin, 76);
  assert.equal(span.durationSource, 'saved_workout.start/end');
  const none = parseWorkout(rawSession());
  assert.equal(none.durationMin, null);
  assert.ok(Array.isArray(none.timeKeys));

  const mapping = { 'Barbell Back Squat': { hevy_id: byTitle('Squat (Barbell)').id } };
  const a = parseWorkout(rawSession({ id: 1, savedExtra: { session_duration: 95 } }));
  const b = parseWorkout(rawSession({ id: 2 }));
  const { rows } = toStrongRows([a, b], catalogResolver(mapping, catalog), { startTime: '09:00', durationMinutes: 60 });
  const byDate = [...new Map(rows.map((r) => [r.Date, r['Workout Duration']]))];
  // The second same-day session starts after the first one's real length (95 min) plus 15.
  assert.deepEqual(byDate, [['2026-12-10 09:00:00', '95m'], ['2026-12-10 10:50:00', '60m']]);
});

test('notes options: no workout description and no auto annotations when turned off', () => {
  const w = parseWorkout(rawSession());
  const mapping = { 'Barbell Back Squat': { hevy_id: byTitle('Squat (Barbell)').id }, 'DB Curl': { hevy_id: byTitle('Bicep Curl (Dumbbell)').id } };
  const { rows } = toStrongRows([w], catalogResolver(mapping, catalog), { workoutNotes: false, exerciseAnnotations: false });
  assert.ok(rows.every((r) => r['Workout Notes'] === ''));
  assert.equal(rows.find((r) => r['Exercise Name'] === 'Squat (Barbell)').Notes, 'felt fast'); // her own note stays
  assert.equal(rows.find((r) => r['Exercise Name'] === 'Bicep Curl (Dumbbell)').Notes, '');
});
