import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/web.js';
import { loadCatalog } from '../src/strong.js';
import { rawSession, rawUnlogged, fakeWorld } from './fixtures.js';

const catalog = loadCatalog();
const idOf = (title) => catalog.find((e) => e.title === title).id;

async function start(opts = {}) {
  const world = fakeWorld({ sessions: () => [rawSession(), rawUnlogged()] });
  const dataRoot = mkdtempSync(join(tmpdir(), 'thsync-web-'));
  const server = createApp({
    fetchImpl: world.fetchImpl,
    dataRoot,
    secureCookies: false,
    earliest: '2026-12-01',
    catalog,
    env: { SYNC_TIMEZONE: 'America/Denver' },
    log: () => {},
    ...opts,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = {};
  const call = async (method, path, body, { raw = false, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method,
      redirect: 'manual',
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const [k, v] = kv.split('=');
      jar[k] = v;
    }
    if (raw) return res;
    return { status: res.status, body: await res.json() };
  };
  const waitJob = async () => {
    for (;;) {
      const { body } = await call('GET', '/api/job');
      if (body.job.status !== 'running') return body.job;
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return { world, dataRoot, server, call, waitJob, close: () => server.close() };
}

test('web: TrainHeroic sign-in, match against Hevy built-ins, build and download the Strong CSV', async () => {
  const app = await start();
  try {
    assert.equal((await app.call('GET', '/api/session')).body.loggedIn, false);
    assert.equal((await app.call('POST', '/api/scan', {})).status, 401);

    const bad = await app.call('POST', '/api/login', { email: 'a@b.c', password: 'nope' });
    assert.equal(bad.status, 401);
    assert.match(bad.body.error, /TrainHeroic didn't accept/);

    const ok = await app.call('POST', '/api/login', { email: 'a@b.c', password: 'pw', tz: 'America/Denver' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.thName, 'Sam');
    assert.equal(ok.body.detectedUnit, 'lb');

    // Scan: logged sessions only, matched against the embedded Hevy catalog.
    assert.equal((await app.call('POST', '/api/scan', {})).status, 202);
    const scanJob = await app.waitJob();
    assert.equal(scanJob.status, 'done', scanJob.error);
    const scan = scanJob.result;
    assert.equal(scan.sessions, 1);
    assert.equal(scan.templates.length, catalog.length);
    const ex = Object.fromEntries(scan.exercises.map((e) => [e.title, e]));
    assert.deepEqual(ex['Barbell Back Squat'].choice, { kind: 'match', id: 'D04AC939', source: 'auto' });
    assert.equal(ex['Mystery Sled Thing'].choice, null);
    assert.ok(ex['DB Curl'].suggestions.some((s) => s.id === idOf('Bicep Curl (Dumbbell)')));

    // Only built-in matches or "leave out" are accepted; no custom exercises.
    assert.equal((await app.call('POST', '/api/mapping', { choices: { Plank: { kind: 'create' } } })).status, 400);
    assert.equal((await app.call('POST', '/api/mapping', { choices: { Plank: { kind: 'match', id: 'NOTREAL1' } } })).status, 400);
    assert.equal(
      (
        await app.call('POST', '/api/mapping', {
          choices: {
            'Barbell Back Squat': { kind: 'match', id: 'D04AC939' },
            Plank: { kind: 'match', id: idOf('Plank') },
            'DB Curl': { kind: 'match', id: idOf('Bicep Curl (Dumbbell)') },
            'Mystery Sled Thing': { kind: 'skip' },
          },
        })
      ).status,
      200,
    );

    assert.equal((await app.call('GET', '/api/export.csv')).status, 404); // not built yet

    // Review step: the scan lists workouts; rename a pattern, then move one workout's date and give it its own name.
    assert.deepEqual(scan.workouts.map((w) => [w.id, w.date, w.title]), [[101, '2026-12-10', 'Lower A']]);
    assert.deepEqual(scan.edits, { names: {}, workouts: {} });
    assert.equal((await app.call('POST', '/api/edits', { names: {}, workouts: { 101: { date: '2026-13-45' } } })).status, 400);
    assert.equal((await app.call('POST', '/api/edits', { names: { 'Lower A': 'Week 1 · Deload' }, workouts: {} })).status, 200);
    await app.call('POST', '/api/build', { weightUnit: 'lb' });
    let b = (await app.waitJob()).result;
    assert.equal(b.sample.title, 'Week 1 · Deload');
    assert.equal(
      (await app.call('POST', '/api/edits', { names: { 'Lower A': 'Week 1 · Deload' }, workouts: { 101: { date: '2026-12-11', name: '  Max   day ' } } })).status,
      200,
    );

    await app.call('POST', '/api/build', { weightUnit: 'lb', startTime: '18:00' });
    const build = (await app.waitJob()).result;
    assert.equal(build.workouts, 1);
    assert.equal(build.sets, 5);
    assert.deepEqual(build.leftOut, [{ title: 'Mystery Sled Thing', sets: 1 }]);
    assert.equal(build.sample.title, 'Max day');
    assert.equal(build.sample.date, '2026-12-11');
    const squat = build.sample.exercises.find((e) => e.thTitle === 'Barbell Back Squat');
    assert.equal(squat.hevyTitle, 'Squat (Barbell)');
    assert.deepEqual(squat.sets[0], [{ value: '5', unit: 'reps' }, { value: '225', unit: 'lb' }]);
    assert.equal(build.sample.exercises.find((e) => e.thTitle === 'Mystery Sled Thing').hevyTitle, null);
    assert.match(build.filename, /^trainheroic-for-hevy-\d{4}-\d{2}-\d{2}\.csv$/);

    const dl = await app.call('GET', '/api/export.csv', undefined, { raw: true });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-type'), /^text\/csv/);
    assert.equal(dl.headers.get('content-disposition'), `attachment; filename="${build.filename}"`);
    const csv = await dl.text();
    const lines = csv.split('\r\n');
    assert.equal(lines[0], 'Date;Workout Name;Exercise Name;Set Order;Weight;Weight Unit;Reps;RPE;Distance;Distance Unit;Seconds;Notes;Workout Notes;Workout Duration');
    assert.equal(lines.length, 1 + 5 + 1);
    assert.equal(lines[1], '2026-12-11 18:00:00;"Max day";"Squat (Barbell)";1;102.06;kg;5;;;;0;"felt fast";"";60m');
    assert.ok(!csv.includes('Mystery Sled Thing'));
    assert.ok(!csv.includes('TrainHeroic:') && !csv.includes('good day') && !csv.includes('Off-season'), 'no description or auto notes');

    // Switching to kg rebuilds from the cached history (no new TrainHeroic reads) and changes the weights.
    const reads = app.world.rangeCalls();
    await app.call('POST', '/api/build', { weightUnit: 'kg', startTime: '18:00' });
    assert.equal((await app.waitJob()).result.weightUnit, 'kg');
    assert.equal(app.world.rangeCalls(), reads);
    const csvKg = await (await app.call('GET', '/api/export.csv', undefined, { raw: true })).text();
    assert.ok(csvKg.split('\r\n')[1].includes(';225;kg;'));

    // Nothing is sent to Hevy, and only the exercise mapping is stored: no credentials.
    assert.equal(app.world.hevy.calls.length, 0);
    const [dir] = readdirSync(app.dataRoot);
    assert.deepEqual(readdirSync(join(app.dataRoot, dir)).sort(), ['edits.json', 'mapping.json']);
    assert.deepEqual(JSON.parse(readFileSync(join(app.dataRoot, dir, 'edits.json'), 'utf8')), {
      names: { 'Lower A': 'Week 1 · Deload' },
      workouts: { 101: { date: '2026-12-11', name: 'Max day' } },
    });
    const stored = readFileSync(join(app.dataRoot, dir, 'mapping.json'), 'utf8');
    assert.ok(!stored.includes('a@b.c') && !stored.includes('"pw"'));

    await app.call('POST', '/api/logout', {});
    assert.equal((await app.call('GET', '/api/export.csv')).status, 401);
  } finally {
    app.close();
  }
});

test('web: access code gates the page and API; JSON required; sign-in is rate limited', async () => {
  const app = await start({ accessCode: 'letmein', trustProxy: true });
  try {
    const locked = await app.call('GET', '/', undefined, { raw: true });
    assert.equal(locked.status, 403);
    assert.match(await locked.text(), /link from the person who shared this page/);
    assert.equal((await app.call('GET', '/api/session')).status, 403);
    assert.equal((await app.call('GET', '/?k=nope', undefined, { raw: true })).status, 403);
    assert.equal((await app.call('GET', '/?k=letmein', undefined, { raw: true })).status, 302);
    const page = await app.call('GET', '/', undefined, { raw: true });
    assert.equal(page.status, 200);
    assert.ok(!(await page.clone().text()).includes('{{CONTACT}}'));
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal((await app.call('GET', '/healthz')).status, 200);

    const notJson = await app.call('POST', '/api/login', undefined, { raw: true, headers: { 'content-type': 'text/plain' } });
    assert.equal(notJson.status, 415);

    // 10 attempts per 15 minutes per client IP (X-Real-IP from nginx); a spoofed X-Forwarded-For prefix doesn't help.
    for (let i = 0; i < 10; i += 1) {
      const r = await app.call('POST', '/api/login', { email: 'x@y.z', password: 'nope' }, { headers: { 'x-real-ip': '203.0.113.9' } });
      assert.equal(r.status, 401);
    }
    const limited = await app.call('POST', '/api/login', { email: 'x@y.z', password: 'nope' }, { headers: { 'x-real-ip': '203.0.113.9' } });
    assert.equal(limited.status, 429);
    const other = await app.call('POST', '/api/login', { email: 'x@y.z', password: 'nope' }, { headers: { 'x-real-ip': '198.51.100.7' } });
    assert.equal(other.status, 401);
  } finally {
    app.close();
  }
});

test('web: contact name is configurable and HTML-escaped', async () => {
  const app = await start({ accessCode: 'k', contactName: 'Sam <b>&</b>' });
  try {
    const locked = await (await app.call('GET', '/', undefined, { raw: true })).text();
    assert.match(locked, /link from Sam &#60;b&#62;&#38;&#60;\/b&#62;\./);
    assert.equal((await app.call('GET', '/api/session')).body.error, 'This page needs the link from Sam <b>&</b>.');
  } finally {
    app.close();
  }
});
