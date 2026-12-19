// A raw /3.0/athlete/programworkout/range row shaped like the documented response.
export function rawSession({ id = 101, date = '2026-12-10', made = [1, 1, 1, 0] } = {}) {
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
