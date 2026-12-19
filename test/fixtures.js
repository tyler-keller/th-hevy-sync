import assert from 'node:assert/strict';

// A raw /3.0/athlete/programworkout/range row shaped like the documented response.
export function rawSession({ id = 101, date = '2026-12-10', made = [1, 1, 1, 0], savedExtra = {} } = {}) {
  const squatTpl = {
    id: 9001,
    exercise_id: 55,
    title: 'Barbell Back Squat',
    param_1_type: 3,
    param_2_type: 1,
    param_1_data_1: '5', param_2_data_1: '225',
    param_1_data_2: '5', param_2_data_2: '225',
    param_1_data_3: '5', param_2_data_3: '225',
    param_1_data_4: '5', param_2_data_4: '225',
  };
  const plankTpl = { id: 9002, exercise_id: 77, title: 'Plank', param_1_type: 4, param_2_type: 0, param_1_data_1: '1:00' };
  const savedSquat = {
    id: 5001,
    workout_set_exercise_id: 9001,
    exercise_id: 55,
    notes: 'felt fast',
    param_1_data_1: '5', param_2_data_1: '225', param_1_made: made[0],
    param_1_data_2: '5', param_2_data_2: '235', param_2_made: made[1],
    param_1_data_3: '4', param_2_data_3: '245', param_3_made: made[2],
    param_1_data_4: '5', param_2_data_4: '225', param_4_made: made[3], // prescription prefill, not done
  };
  const savedPlank = { id: 5002, workout_set_exercise_id: 9002, exercise_id: 77, param_1_data_1: '1:30', param_1_made: 1 };
  return {
    id,
    date,
    workout_title: 'Lower A',
    program_title: 'Off-season',
    summarizedSavedWorkout: {
      workout: {
        title: 'Lower A',
        workoutSets: [
          { order: 1, workoutSetExercises: [squatTpl] },
          { order: 2, workoutSetExercises: [plankTpl] },
        ],
      },
      saved_workout: {
        id: 7001,
        notes: 'good day',
        rpe: 8,
        ...savedExtra,
        workoutSets: [
          { id: 6001, workoutSetExercises: [savedSquat] },
          { id: 6002, workoutSetExercises: [savedPlank] },
        ],
        addedWorkoutSets: [
          {
            id: 6003,
            is_super_set: 1,
            workoutSetExercises: [
              { id: 5003, exercise_id: 88, exercise_title: 'DB Curl', param_1_type: 3, param_2_type: 1, param_1_data_1: '12', param_2_data_1: '30', param_1_made: 1 },
              { id: 5004, exercise_id: 89, exercise_title: 'Mystery Sled Thing', param_1_type: 3, param_2_type: 0, param_1_data_1: '10', param_1_made: 1 },
            ],
          },
        ],
      },
    },
  };
}

// A scheduled future session with only the prescription pre-filled (nothing performed).
export function rawUnlogged() {
  const r = rawSession({ id: 102, date: '2026-12-12', made: [0, 0, 0, 0] });
  const s = r.summarizedSavedWorkout.saved_workout;
  s.workoutSets[1].workoutSetExercises[0].param_1_made = 0;
  s.addedWorkoutSets = [];
  return r;
}

export const HEVY_TEMPLATES = [
  { id: 'D04AC939', title: 'Squat (Barbell)', type: 'weight_reps', is_custom: false },
  { id: 'C6272009', title: 'Plank', type: 'duration', is_custom: false },
  { id: 'A1B2C3D4', title: 'Bicep Curl (Dumbbell)', type: 'weight_reps', is_custom: false },
  { id: '79D0BB3A', title: 'Bench Press (Barbell)', type: 'weight_reps', is_custom: false },
  { id: 'E1F2A3B4', title: 'Romanian Deadlift (Barbell)', type: 'weight_reps', is_custom: false },
  { id: 'B5C6D7E8', title: 'Pull Up', type: 'bodyweight_reps', is_custom: false },
  { id: 'F9A0B1C2', title: 'Lat Pulldown (Cable)', type: 'weight_reps', is_custom: false },
];

function json(status, body) {
  return { ok: status >= 200 && status < 300, status, headers: new Map(), text: async () => JSON.stringify(body) };
}

export function fakeWorld({ sessions }) {
  const hevy = { templates: structuredClone(HEVY_TEMPLATES), workouts: [], calls: [] };
  let sessionRequests = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    if (u.host === 'apis.trainheroic.com' && u.pathname === '/auth') {
      const form = new URLSearchParams(init.body);
      if (form.get('password') !== 'pw') return json(401, {});
      return json(200, { id: 42, session_id: 'S'.repeat(48), scope: 'athlete', role: 'athlete' });
    }
    if (u.host === 'api.trainheroic.com') {
      assert.equal(init.headers['session-token'], 'S'.repeat(48));
      if (u.pathname === '/user/simple') return json(200, { id: 42, first_name: 'Sam' });
      if (u.pathname === '/v5/users/42') return json(200, { id: 42, use_metric: 0 });
      if (u.pathname === '/3.0/athlete/programworkout/range') {
        sessionRequests += 1;
        const s = u.searchParams.get('startDate');
        const e = u.searchParams.get('endDate');
        return json(200, sessions().filter((r) => r.date >= s && r.date <= e));
      }
    }
    if (u.host === 'api.hevyapp.com') {
      if (init.headers['api-key'] !== 'hevy-key') return json(401, { error: 'Invalid api key' });
      hevy.calls.push(`${method} ${u.pathname}`);
      const body = init.body ? JSON.parse(init.body) : null;
      if (u.pathname === '/v1/user/info') return json(200, { data: { id: 'hevy-user-1', name: 'sam_lifts' } });
      if (u.pathname === '/v1/exercise_templates' && method === 'GET') {
        return json(200, { page: 1, page_count: 1, exercise_templates: hevy.templates });
      }
      if (u.pathname === '/v1/exercise_templates' && method === 'POST') {
        const id = `CUSTOM${hevy.templates.length}`;
        hevy.templates.push({ id, title: body.exercise.title, type: body.exercise.exercise_type, is_custom: true });
        return json(200, { id: 123 });
      }
      if (u.pathname === '/v1/workouts' && method === 'GET') {
        return json(200, { page: 1, page_count: 1, workouts: hevy.workouts });
      }
      if (u.pathname === '/v1/workouts' && method === 'POST') {
        const w = { id: `w${hevy.workouts.length + 1}`, ...body.workout };
        hevy.workouts.push(w);
        return json(201, { workout: [w] });
      }
      const m = u.pathname.match(/^\/v1\/workouts\/(.+)$/);
      if (m && method === 'PUT') {
        const i = hevy.workouts.findIndex((w) => w.id === m[1]);
        hevy.workouts[i] = { id: m[1], ...body.workout };
        return json(200, { workout: [hevy.workouts[i]] });
      }
    }
    return json(404, { error: `unhandled ${method} ${url}` });
  };
  return { fetchImpl, hevy, rangeCalls: () => sessionRequests };
}
