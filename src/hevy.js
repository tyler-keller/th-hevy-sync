// Client for the official Hevy API (https://api.hevyapp.com/docs). Requires Hevy Pro.
// Auth: `api-key` header, key from https://hevy.com/settings?developer

import { requestJson } from './http.js';

const BASE = 'https://api.hevyapp.com';

export class HevyClient {
  constructor({ apiKey, fetchImpl = globalThis.fetch, minIntervalMs = 300 }) {
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.minIntervalMs = minIntervalMs;
    this.lastCall = 0;
  }

  async call(method, path, body) {
    const wait = this.lastCall + this.minIntervalMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastCall = Date.now();
    const headers = { 'api-key': this.apiKey, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const { data } = await requestJson(this.fetch, method, `${BASE}${path}`, {
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return data;
  }

  userInfo() {
    return this.call('GET', '/v1/user/info');
  }

  async listExerciseTemplates() {
    const out = [];
    for (let page = 1; ; page += 1) {
      const data = await this.call('GET', `/v1/exercise_templates?page=${page}&pageSize=100`);
      out.push(...(data?.exercise_templates ?? []));
      if (!data || page >= (data.page_count ?? 1)) break;
    }
    return out;
  }

  /** Returns the new template id. */
  async createExerciseTemplate({ title, exerciseType, equipment, muscleGroup = 'other', otherMuscles = [] }) {
    const data = await this.call('POST', '/v1/exercise_templates', {
      exercise: {
        title,
        exercise_type: exerciseType,
        equipment_category: equipment,
        muscle_group: muscleGroup,
        other_muscles: otherMuscles,
      },
    });
    return String(data?.id ?? data?.exercise_template?.id);
  }

  /** Iterate every workout on the account, newest first. */
  async *iterateWorkouts() {
    for (let page = 1; ; page += 1) {
      const data = await this.call('GET', `/v1/workouts?page=${page}&pageSize=10`);
      for (const w of data?.workouts ?? []) yield w;
      if (!data || page >= (data.page_count ?? 1)) break;
    }
  }

  /** Returns the created workout id. */
  async createWorkout(workout) {
    const data = await this.call('POST', '/v1/workouts', { workout });
    const w = Array.isArray(data?.workout) ? data.workout[0] : data?.workout ?? data;
    return w?.id;
  }

  async updateWorkout(id, workout) {
    return this.call('PUT', `/v1/workouts/${id}`, { workout });
  }
}
