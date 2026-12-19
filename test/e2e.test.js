import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrainHeroicClient } from '../src/trainheroic.js';
import { HevyClient } from '../src/hevy.js';
import { runSync } from '../src/sync.js';
import { loadConfig } from '../src/config.js';
import { rawSession, rawUnlogged, HEVY_TEMPLATES } from './fixtures.js';

function json(status, body) {
  return { ok: status >= 200 && status < 300, status, headers: new Map(), text: async () => JSON.stringify(body) };
}

function fakeWorld({ sessions }) {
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
      if (u.pathname === '/user/simple') return json(200, { id: 42 });
      if (u.pathname === '/v5/users/42') return json(200, { id: 42, use_metric: 0 });
      if (u.pathname === '/3.0/athlete/programworkout/range') {
        sessionRequests += 1;
        const s = u.searchParams.get('startDate');
        const e = u.searchParams.get('endDate');
        return json(200, sessions().filter((r) => r.date >= s && r.date <= e));
      }
    }
    if (u.host === 'api.hevyapp.com') {
      assert.equal(init.headers['api-key'], 'hevy-key');
      hevy.calls.push(`${method} ${u.pathname}`);
      const body = init.body ? JSON.parse(init.body) : null;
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

function setup(sessions) {
  const dir = mkdtempSync(join(tmpdir(), 'thsync-'));
  const cfg = loadConfig({ DATA_DIR: dir, SYNC_TIMEZONE: 'America/Denver', TH_WEIGHT_UNIT: 'auto' });
  const world = fakeWorld({ sessions });
  const th = new TrainHeroicClient({ email: 'a@b.c', password: 'pw', fetchImpl: world.fetchImpl });
  const hevy = new HevyClient({ apiKey: 'hevy-key', fetchImpl: world.fetchImpl, minIntervalMs: 0 });
  return { dir, cfg, world, th, hevy };
}

const quiet = () => {};
const range = { since: '2026-12-01', until: '2026-12-15' };

test('blocks sessions with unmapped exercises, then syncs after mapping, idempotently', async () => {
  let sessions = [rawSession(), rawUnlogged()];
  const { dir, cfg, world, th, hevy } = setup(() => sessions);

  const first = await runSync({ th, hevy, cfg, ...range, log: quiet });
  assert.equal(first.created, 0);
  assert.equal(first.blocked.length, 1);
  assert.deepEqual(first.pending, ['DB Curl', 'Mystery Sled Thing']);

  const mapping = JSON.parse(readFileSync(join(dir, 'mapping.json'), 'utf8'));
  assert.equal(mapping['Barbell Back Squat'].hevy_id, 'D04AC939');
  assert.equal(mapping['Mystery Sled Thing'].hevy_id, null);
  // What a person does when reviewing mapping.json: accept a suggestion, skip the rest.
  assert.equal(mapping['DB Curl'].suggestions[0].title, 'Bicep Curl (Dumbbell)');
  mapping['DB Curl'] = { hevy_id: mapping['DB Curl'].suggestions[0].id, source: 'manual' };
  mapping['Mystery Sled Thing'] = { skip: true };
  writeFileSync(join(dir, 'mapping.json'), JSON.stringify(mapping));

  const second = await runSync({ th, hevy, cfg, ...range, log: quiet });
  assert.equal(second.created, 1);
  assert.equal(world.hevy.workouts.length, 1);
  const w = world.hevy.workouts[0];
  assert.equal(w.exercises.length, 3);
  assert.equal(w.start_time, '2026-12-10T19:00:00Z');

  const third = await runSync({ th, hevy, cfg, ...range, log: quiet });
  assert.equal(third.unchanged, 1);
  assert.equal(third.created + third.updated, 0);

  // The athlete logs the 4th squat set later: the Hevy workout is updated in place.
  sessions = [rawSession({ made: [1, 1, 1, 1] })];
  const fourth = await runSync({ th, hevy, cfg, ...range, log: quiet });
  assert.equal(fourth.updated, 1);
  assert.equal(world.hevy.workouts.length, 1);
  assert.equal(world.hevy.workouts[0].exercises[0].sets.length, 4);
});

test('--create-missing creates a custom exercise; lost state is rebuilt from markers', async () => {
  const { dir, cfg, world, th, hevy } = setup(() => [rawSession()]);
  const r = await runSync({ th, hevy, cfg, ...range, createMissing: true, log: quiet });
  assert.equal(r.created, 1);
  assert.ok(world.hevy.templates.some((t) => t.title === 'Mystery Sled Thing' && t.type === 'reps_only'));
  assert.equal(world.hevy.workouts[0].exercises.length, 4);

  // Fresh data dir (state lost), same Hevy account: nothing is duplicated.
  const cfg2 = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), 'thsync-')), SYNC_TIMEZONE: 'America/Denver' });
  writeFileSync(join(cfg2.dataDir, 'mapping.json'), readFileSync(join(dir, 'mapping.json')));
  const again = await runSync({ th, hevy, cfg: cfg2, ...range, log: quiet });
  assert.equal(again.created, 0);
  assert.equal(world.hevy.workouts.length, 1);
});

test('dry run writes nothing to Hevy', async () => {
  const { cfg, world, th, hevy } = setup(() => [rawSession()]);
  const r = await runSync({ th, hevy, cfg, ...range, dryRun: true, allowPartial: true, log: quiet });
  assert.equal(r.created, 1);
  assert.equal(world.hevy.workouts.length, 0);
  assert.ok(!world.hevy.calls.some((c) => c.startsWith('POST') || c.startsWith('PUT')));
});
