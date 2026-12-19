import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrainHeroicClient } from '../src/trainheroic.js';
import { HevyClient } from '../src/hevy.js';
import { runSync } from '../src/sync.js';
import { loadConfig } from '../src/config.js';
import { rawSession, rawUnlogged, fakeWorld } from './fixtures.js';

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
