#!/usr/bin/env node
// Web front end: a step-by-step page that turns a TrainHeroic history into a file for Hevy's free
// "Import Strong CSV" feature. No Hevy account access is needed (the Hevy API requires Hevy Pro).
//
// The TrainHeroic password is held only in server memory for the browser session and is never written to
// disk. Per TrainHeroic account, only mapping.json (the exercise matches) is stored, under
// WEB_DATA_DIR/<hash>/, so a later visit remembers the choices.

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { TrainHeroicClient } from './trainheroic.js';
import { HttpError } from './http.js';
import { loadConfig, loadDotEnv } from './config.js';
import { loggedWorkouts, resolveTitles } from './sync.js';
import { mappingFile, editsFile } from './store.js';
import { suggest } from './matcher.js';
import { today } from './time.js';
import { loadCatalog, toStrongRows, serializeStrongCsv, catalogResolver } from './strong.js';

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SESSION_COOKIE = 'thhs_session';
const ACCESS_COOKIE = 'thhs_access';
const MAX_BODY = 512 * 1024;
const WORKOUT_CACHE_MS = 30 * 60 * 1000;

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function validTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}

const BAD_LOGIN = "TrainHeroic didn't accept that email and password. Use the same ones you use to sign in to the TrainHeroic app.";

/** Plain-language versions of the errors a person is likely to hit. */
function friendlyError(err) {
  if (err instanceof ApiError) return err.message;
  const status = err instanceof HttpError ? err.status : null;
  if (status === 429) return 'TrainHeroic asked us to slow down. Wait a minute and try again.';
  if (status && status >= 500) return 'TrainHeroic is having trouble right now. Try again in a few minutes.';
  if (status === 401 || status === 403) return 'TrainHeroic signed us out. Sign in again and retry.';
  return `Something went wrong: ${err.message}`;
}

/** One TrainHeroic set for the sample card, e.g. [{value:'5',unit:'reps'},{value:'225',unit:'lb'}]. */
function setCells(set, units) {
  return [set.p1, set.p2].map((v, i) => (v === null || units[i] === null ? null : { value: v, unit: units[i] })).filter(Boolean);
}

const NAME_MAX = 120;

/** Workouts with the person's edits applied: pattern renames by TrainHeroic title, then per-workout date/name. */
export function applyEdits(workouts, edits) {
  const names = edits?.names ?? {};
  const per = edits?.workouts ?? {};
  return workouts.map((w) => {
    const e = per[String(w.id)] ?? {};
    return { ...w, date: e.date ?? w.date, title: e.name ?? names[w.title] ?? w.title };
  });
}

export function createApp({
  fetchImpl = globalThis.fetch,
  dataRoot = resolve('./data/web'),
  accessCode = '',
  idleTtlMs = 2 * 3600 * 1000,
  secureCookies = true,
  trustProxy = false,
  earliest = '2014-01-01',
  catalog = loadCatalog(),
  contactName = 'the person who shared this page', // shown in "open it with the link from …"
  env = process.env,
  log = console.log,
} = {}) {
  const sessions = new Map();
  const busyAccounts = new Set();
  const loginAttempts = new Map(); // ip -> [timestamps]
  const accessHash = accessCode ? sha(`access:${accessCode}`) : null;
  const baseCfg = loadConfig({ ...env, DATA_DIR: dataRoot });
  const catalogById = new Map(catalog.map((t) => [String(t.id), t]));
  const catalogForClient = catalog.map((t) => ({ id: String(t.id), title: t.title, type: t.type, tags: t.tags ?? '' }));

  const contactHtml = String(contactName).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const page = (file) => readFileSync(join(WEB_DIR, file), 'utf8').replaceAll('{{CONTACT}}', contactHtml);

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) if (now - s.lastSeen > idleTtlMs && s.job?.status !== 'running') sessions.delete(id);
    for (const [ip, ts] of loginAttempts) if (ts.every((t) => now - t > 15 * 60 * 1000)) loginAttempts.delete(ip);
  }, 60 * 1000);
  sweep.unref();

  const cookie = (name, value, maxAge) =>
    `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookies ? '; Secure' : ''}`;

  function send(res, status, body, headers = {}) {
    const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'cache-control': 'no-store',
      ...(isJson ? { 'content-type': 'application/json; charset=utf-8' } : {}),
      ...headers,
    });
    res.end(isJson ? JSON.stringify(body) : body);
  }

  async function readJson(req) {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new ApiError(415, 'Expected JSON.');
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) throw new ApiError(413, 'Request too large.');
      chunks.push(c);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      throw new ApiError(400, 'Bad JSON.');
    }
  }

  function clientIp(req) {
    // Behind nginx: X-Real-IP if set, else the last X-Forwarded-For hop (the one nginx appended; earlier ones are client-supplied).
    if (trustProxy) return String(req.headers['x-real-ip'] ?? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)).trim() || 'unknown';
    return req.socket.remoteAddress ?? 'unknown';
  }

  function rateLimitLogin(ip) {
    const now = Date.now();
    const recent = (loginAttempts.get(ip) ?? []).filter((t) => now - t < 15 * 60 * 1000);
    if (recent.length >= 10) throw new ApiError(429, 'Too many sign-in attempts. Wait 15 minutes and try again.');
    recent.push(now);
    loginAttempts.set(ip, recent);
  }

  function publicJob(job) {
    if (!job) return null;
    const { id, kind, status, done, total, message, result, error } = job;
    return { id, kind, status, done, total, message, result, error };
  }

  function startJob(sess, kind, fn) {
    if (sess.job?.status === 'running') throw new ApiError(409, 'Still working on the last step. Wait for it to finish.');
    if (busyAccounts.has(sess.dataDir)) throw new ApiError(409, 'This account is busy in another tab. Wait for it to finish.');
    const job = { id: randomBytes(6).toString('hex'), kind, status: 'running', done: 0, total: null, message: '', result: null, error: null };
    sess.job = job;
    busyAccounts.add(sess.dataDir);
    fn(job)
      .then((result) => {
        job.result = result;
        job.status = 'done';
      })
      .catch((err) => {
        job.status = 'error';
        job.error = friendlyError(err);
        log(`job ${kind} failed for ${sess.key.slice(0, 8)}: ${err.message}`);
      })
      .finally(() => busyAccounts.delete(sess.dataDir));
    return publicJob(job);
  }

  function windowFrom(sess, body) {
    const until = DATE.test(body.until ?? '') ? body.until : today(sess.tz);
    let since = DATE.test(body.since ?? '') ? body.since : earliest;
    if (since > until) since = until;
    return { since, until };
  }

  /** Parsed TrainHeroic sessions in the window, cached for the browser session. */
  async function workoutsFor(sess, { since, until }, job) {
    const c = sess.workoutCache;
    if (c && c.since === since && c.until === until && Date.now() - c.at < WORKOUT_CACHE_MS) return c.list;
    job.message = 'Reading your TrainHeroic history';
    const list = await loggedWorkouts(sess.th, since, until, ({ done, total, through }) => {
      job.done = done;
      job.total = total;
      job.message = `Reading your TrainHeroic history (up to ${through.slice(0, 7)})`;
    });
    sess.workoutCache = { since, until, list, at: Date.now() };
    return list;
  }

  // ---- handlers -------------------------------------------------------------------------------

  async function login(req, res) {
    rateLimitLogin(clientIp(req));
    const body = await readJson(req);
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email || !password) throw new ApiError(400, 'Fill in your TrainHeroic email and password.');
    if (email.length > 254 || password.length > 1024) throw new ApiError(400, 'That email or password is too long.');

    const th = new TrainHeroicClient({ email, password, fetchImpl });
    let auth;
    try {
      auth = await th.login();
    } catch (err) {
      const status = err instanceof HttpError ? err.status : null;
      if ((status && status >= 400 && status < 500) || /session_id/.test(err.message)) throw new ApiError(401, BAD_LOGIN);
      throw new ApiError(502, `Couldn't reach TrainHeroic. ${friendlyError(err)}`);
    }
    const me = await th.whoami().catch(() => null);
    const metric = await th.usesMetric().catch(() => null);

    const thUserId = auth?.id ?? me?.id ?? sha(email.toLowerCase());
    const key = sha(`th:${thUserId}`).slice(0, 32);
    const id = randomBytes(24).toString('base64url');
    const detectedUnit = metric === null ? null : metric ? 'kg' : 'lb';
    const sess = {
      id,
      key,
      th,
      dataDir: join(dataRoot, key),
      tz: validTz(body.tz) ?? baseCfg.tz,
      thName: me?.first_name ? `${me.first_name}${me.last_name ? ` ${me.last_name}` : ''}` : email,
      detectedUnit,
      weightUnit: detectedUnit,
      job: null,
      export: null,
      lastSeen: Date.now(),
    };
    sessions.set(id, sess);
    log(`login ok for account ${key.slice(0, 8)}`);
    send(res, 200, sessionInfo(sess), { 'set-cookie': cookie(SESSION_COOKIE, id, Math.floor(idleTtlMs / 1000)) });
  }

  function sessionInfo(sess) {
    return { loggedIn: true, thName: sess.thName, detectedUnit: sess.detectedUnit, weightUnit: sess.weightUnit, earliest, job: publicJob(sess.job) };
  }

  function scan(sess, body) {
    const win = windowFrom(sess, body);
    return startJob(sess, 'scan', async (job) => {
      const workouts = await workoutsFor(sess, win, job);
      job.message = 'Matching exercises';
      const mf = mappingFile(sess.dataDir);
      const mapping = mf.load();
      for (const [title, e] of Object.entries(mapping)) if (e.hevy_id && !catalogById.has(String(e.hevy_id))) delete mapping[title];
      const { unitsByTitle } = resolveTitles(workouts, mapping, catalog, baseCfg);
      mf.save(mapping);

      const usage = new Map();
      for (const w of workouts) {
        for (const title of new Set(w.exercises.map((e) => e.title))) {
          const u = usage.get(title) ?? { sessions: 0, last: null };
          u.sessions += 1;
          if (!u.last || w.date > u.last) u.last = w.date;
          usage.set(title, u);
        }
      }
      const exercises = [...unitsByTitle.entries()]
        .map(([title, units]) => {
          const e = mapping[title] ?? {};
          let choice = null; // null = needs a decision
          if (e.skip) choice = { kind: 'skip' };
          else if (e.hevy_id && catalogById.has(String(e.hevy_id))) choice = { kind: 'match', id: String(e.hevy_id), source: e.source ?? 'manual' };
          return {
            title,
            units: units.filter(Boolean),
            sessions: usage.get(title)?.sessions ?? 0,
            last: usage.get(title)?.last ?? null,
            choice,
            suggestions: suggest(title, catalog, 5).map((s) => ({ id: String(s.id), score: s.score })),
          };
        })
        .sort((a, b) => b.sessions - a.sessions || a.title.localeCompare(b.title));

      const dates = workouts.map((w) => w.date).sort();
      const list = [...workouts]
        .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id)
        .map((w) => ({
          id: w.id,
          date: w.date,
          title: w.title,
          durationMin: w.durationMin,
          exercises: w.exercises.map((e) => e.title),
          sets: w.exercises.reduce((n, e) => n + e.sets.length, 0),
        }));
      // Diagnostics without personal data: which field durations came from, else the names of time-like fields.
      const sources = [...new Set(workouts.map((w) => w.durationSource).filter(Boolean))];
      const withDuration = workouts.filter((w) => w.durationMin).length;
      log(
        `scan for ${sess.key.slice(0, 8)}: ${workouts.length} workouts, ${withDuration} with a duration` +
          (sources.length ? ` (from ${sources.join(', ')})` : `; time-like fields seen: ${[...new Set(workouts.flatMap((w) => w.timeKeys))].join(', ') || 'none'}`),
      );
      return {
        ...win,
        sessions: workouts.length,
        first: dates[0] ?? null,
        last: dates.at(-1) ?? null,
        exercises,
        templates: catalogForClient,
        workouts: list,
        edits: editsFile(sess.dataDir).load(),
      };
    });
  }

  async function saveMapping(sess, body) {
    const choices = body.choices;
    if (!choices || typeof choices !== 'object' || Array.isArray(choices)) throw new ApiError(400, 'Missing choices.');
    const titles = Object.keys(choices);
    if (titles.length > 2000) throw new ApiError(400, 'Too many exercises.');
    const mf = mappingFile(sess.dataDir);
    const mapping = mf.load();
    for (const title of titles) {
      const c = choices[title];
      if (title.length > 300 || !c || typeof c !== 'object') throw new ApiError(400, 'Bad choice.');
      const prev = mapping[title] ?? {};
      if (c.kind === 'skip') mapping[title] = { skip: true };
      else if (c.kind === 'match' && typeof c.id === 'string' && catalogById.has(c.id)) {
        if (String(prev.hevy_id) === c.id) continue; // keep "auto" provenance and score
        mapping[title] = { hevy_id: c.id, hevy_title: catalogById.get(c.id).title, source: 'manual' };
      } else throw new ApiError(400, `Pick a Hevy exercise for "${title}", or leave it out.`);
    }
    mf.save(mapping);
    sess.export = null;
    return { saved: titles.length };
  }

  /** Save date/name changes. Only values that differ from TrainHeroic's are kept. */
  async function saveEdits(sess, body) {
    const names = body.names ?? {};
    const workouts = body.workouts ?? {};
    if (typeof names !== 'object' || Array.isArray(names) || typeof workouts !== 'object' || Array.isArray(workouts)) throw new ApiError(400, 'Bad edits.');
    if (Object.keys(names).length > 5000 || Object.keys(workouts).length > 20000) throw new ApiError(400, 'Too many edits.');
    const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) : '');
    const out = { names: {}, workouts: {} };
    for (const [from, to] of Object.entries(names)) {
      const name = clean(to);
      if (from.length <= 300 && name && name !== from) out.names[from] = name;
    }
    for (const [id, e] of Object.entries(workouts)) {
      if (!/^\d{1,12}$/.test(id) || !e || typeof e !== 'object') throw new ApiError(400, 'Bad workout edit.');
      const entry = {};
      if (e.date !== undefined && e.date !== null && e.date !== '') {
        if (!DATE.test(e.date) || Number.isNaN(Date.parse(e.date)) || e.date < '2000-01-01' || e.date > '2100-01-01') throw new ApiError(400, `"${e.date}" isn't a valid date.`);
        entry.date = e.date;
      }
      const name = clean(e.name);
      if (name) entry.name = name;
      if (Object.keys(entry).length) out.workouts[id] = entry;
    }
    editsFile(sess.dataDir).save(out);
    sess.export = null;
    return { names: Object.keys(out.names).length, workouts: Object.keys(out.workouts).length };
  }

  /** Build the CSV (kept in the session for download) plus a summary and a sample workout to check. */
  function build(sess, body) {
    const win = windowFrom(sess, body);
    if (['lb', 'kg'].includes(body.weightUnit)) sess.weightUnit = body.weightUnit;
    const startTime = typeof body.startTime === 'string' && /^\d{1,2}:\d{2}$/.test(body.startTime) ? body.startTime : baseCfg.startTime;
    return startJob(sess, 'build', async (job) => {
      const workouts = applyEdits(await workoutsFor(sess, win, job), editsFile(sess.dataDir).load());
      job.message = 'Building your file';
      job.done = 0;
      job.total = null;
      const mapping = mappingFile(sess.dataDir).load();
      const resolveEx = catalogResolver(mapping, catalog);
      const weightUnit = sess.weightUnit ?? 'lb';
      // No workout description and no auto-added exercise notes: only the person's own exercise notes go to Hevy.
      const { rows, stats } = toStrongRows(workouts, resolveEx, {
        weightUnit,
        startTime,
        durationMinutes: baseCfg.durationMinutes,
        workoutNotes: false,
        exerciseAnnotations: false,
      });
      const csv = serializeStrongCsv(rows);
      const filename = `trainheroic-for-hevy-${today(sess.tz)}.csv`;
      sess.export = { csv, filename };
      log(`built csv for ${sess.key.slice(0, 8)}: ${stats.workouts} workouts, ${stats.sets} sets`);

      const included = new Set(rows.map((r) => r.Date.slice(0, 10)));
      const dates = [...included].sort();
      const newest = [...workouts]
        .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id)
        .find((w) => w.exercises.some((ex) => resolveEx(ex)));
      const sample = newest && {
        date: newest.date,
        title: newest.title,
        exercises: newest.exercises.map((ex) => {
          const t = resolveEx(ex);
          return { thTitle: ex.title, hevyTitle: t?.title ?? null, sets: ex.sets.map((s) => setCells(s, ex.units)) };
        }),
      };
      return {
        ...win,
        weightUnit,
        detectedUnit: sess.detectedUnit,
        workouts: stats.workouts,
        sets: stats.sets,
        first: dates[0] ?? null,
        last: dates.at(-1) ?? null,
        leftOut: [...stats.skippedExercises.entries()].map(([title, sets]) => ({ title, sets })).sort((a, b) => b.sets - a.sets),
        emptyWorkouts: stats.emptyWorkouts.length,
        filename,
        bytes: Buffer.byteLength(csv),
        sample,
      };
    });
  }

  // ---- routing --------------------------------------------------------------------------------

  async function route(req, res) {
    const url = new URL(req.url, 'http://local');
    const cookies = parseCookies(req.headers.cookie);
    const hasAccess = !accessHash || cookies[ACCESS_COOKIE] === accessHash;

    if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });

    if (req.method === 'GET' && STATIC[url.pathname]) {
      if (url.pathname === '/' && accessHash && url.searchParams.get('k') === accessCode) {
        return send(res, 302, '', { location: '/', 'set-cookie': cookie(ACCESS_COOKIE, accessHash, 180 * 86400) });
      }
      if (!hasAccess && url.pathname === '/') return send(res, 403, page('locked.html'), { 'content-type': 'text/html; charset=utf-8' });
      const [file, type] = STATIC[url.pathname];
      const body = file.endsWith('.html') ? page(file) : readFileSync(join(WEB_DIR, file));
      return send(res, 200, body, { 'content-type': type, 'cache-control': 'no-cache' });
    }

    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found.' });
    if (!hasAccess) return send(res, 403, { error: `This page needs the link from ${contactName}.` });

    if (req.method === 'POST' && url.pathname === '/api/login') return login(req, res);

    const sess = sessions.get(cookies[SESSION_COOKIE]);
    if (req.method === 'GET' && url.pathname === '/api/session') {
      if (!sess) return send(res, 200, { loggedIn: false, earliest });
      sess.lastSeen = Date.now();
      return send(res, 200, sessionInfo(sess));
    }
    if (!sess) return send(res, 401, { error: 'You were signed out. Sign in again to continue.', signedOut: true });
    sess.lastSeen = Date.now();

    if (req.method === 'POST' && url.pathname === '/api/logout') {
      sessions.delete(sess.id);
      return send(res, 200, { ok: true }, { 'set-cookie': cookie(SESSION_COOKIE, '', 0) });
    }
    if (req.method === 'GET' && url.pathname === '/api/job') return send(res, 200, { job: publicJob(sess.job) });
    if (req.method === 'POST' && url.pathname === '/api/scan') return send(res, 202, { job: scan(sess, await readJson(req)) });
    if (req.method === 'POST' && url.pathname === '/api/mapping') return send(res, 200, await saveMapping(sess, await readJson(req)));
    if (req.method === 'POST' && url.pathname === '/api/edits') return send(res, 200, await saveEdits(sess, await readJson(req)));
    if (req.method === 'POST' && url.pathname === '/api/build') return send(res, 202, { job: build(sess, await readJson(req)) });
    if (req.method === 'GET' && url.pathname === '/api/export.csv') {
      if (!sess.export) return send(res, 404, { error: 'Build the file first.' });
      return send(res, 200, sess.export.csv, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${sess.export.filename}"`,
      });
    }
    return send(res, 404, { error: 'Not found.' });
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err) => {
      if (err instanceof ApiError) return send(res, err.status, { error: err.message });
      log(`error on ${req.method} ${req.url?.split('?')[0]}: ${err.message}`);
      return send(res, 500, { error: 'Something went wrong on our end. Try again.' });
    });
  });
  server.on('close', () => clearInterval(sweep));
  return server;
}

// Run directly: node src/web.js
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadDotEnv(resolve(process.env.ENV_FILE || '.env'));
  const port = Number(process.env.WEB_PORT || process.env.PORT || 3020);
  const host = process.env.WEB_HOST || '127.0.0.1';
  const server = createApp({
    dataRoot: resolve(process.env.WEB_DATA_DIR || './data/web'),
    accessCode: process.env.WEB_ACCESS_CODE || '',
    secureCookies: !/^(0|false|no)$/i.test(process.env.WEB_SECURE_COOKIES || 'true'),
    trustProxy: /^(1|true|yes)$/i.test(process.env.WEB_TRUST_PROXY || ''),
    ...(process.env.WEB_CONTACT_NAME ? { contactName: process.env.WEB_CONTACT_NAME } : {}),
  });
  server.listen(port, host, () => console.log(`th-hevy-sync web on http://${host}:${port}`));
}
