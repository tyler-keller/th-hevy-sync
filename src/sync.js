// Sync engine: TrainHeroic (logged sessions) -> Hevy (workouts). One-way, idempotent.

import { parseWorkout } from './trainheroic.js';
import { toHevyWorkout, hashWorkout, exerciseTypeForUnits, MARKER_RE } from './convert.js';
import { suggest, guessEquipmentCategory } from './matcher.js';
import { stateFile, mappingFile } from './store.js';
import { addDays, isoDate, today } from './time.js';

/** Resolve the inclusive date window to read from TrainHeroic. */
export function syncWindow(state, cfg, { since, until } = {}) {
  const end = until || today(cfg.tz);
  let start = since;
  if (!start) {
    start = state.lastSyncedDate
      ? isoDate(addDays(state.lastSyncedDate, -cfg.lookbackDays))
      : isoDate(addDays(end, -cfg.firstSyncDays));
  }
  return { start, end };
}

async function weightUnitFor(th, cfg, log) {
  if (cfg.weightUnit !== 'auto') return cfg.weightUnit;
  try {
    const metric = await th.usesMetric();
    if (metric === null) {
      log('warn: could not read the TrainHeroic unit preference; assuming lb (set TH_WEIGHT_UNIT to override)');
      return 'lb';
    }
    return metric ? 'kg' : 'lb';
  } catch (err) {
    log(`warn: unit preference lookup failed (${err.message}); assuming lb`);
    return 'lb';
  }
}

/** Fetch and parse logged TrainHeroic workouts in the window (past and today only). */
export async function loggedWorkouts(th, start, end, onWindow) {
  const raw = await th.workoutsInRange(start, end, undefined, { onWindow });
  return raw
    .map(parseWorkout)
    .filter((w) => w.id !== null && w.date && w.date <= end && w.exercises.length > 0);
}

/**
 * Look up or auto-match every distinct exercise title. Mutates `mapping`.
 * Entry shapes: { hevy_id, hevy_title, source, score? } | { skip: true } |
 *               { create: true } (make a Hevy custom exercise on the next real sync) |
 *               { hevy_id: null, suggestions: [...] } (needs a human decision)
 */
export function resolveTitles(workouts, mapping, templates, cfg) {
  const unitsByTitle = new Map();
  for (const w of workouts) for (const ex of w.exercises) if (!unitsByTitle.has(ex.title)) unitsByTitle.set(ex.title, ex.units);
  const pending = [];
  for (const [title, units] of unitsByTitle) {
    const entry = mapping[title];
    if (entry?.skip || entry?.hevy_id || entry?.create) continue;
    const top = suggest(title, templates, 3);
    if (top[0] && top[0].score >= cfg.autoMatchThreshold) {
      mapping[title] = { hevy_id: top[0].id, hevy_title: top[0].title, source: 'auto', score: top[0].score };
    } else {
      mapping[title] = {
        hevy_id: null,
        th_units: units.filter(Boolean),
        suggestions: top.map((t) => ({ id: t.id, title: t.title, score: t.score })),
      };
      pending.push(title);
    }
  }
  return { pending, unitsByTitle };
}

/** Rebuild state from [th:ID] markers in existing Hevy workout descriptions. */
async function rebuildState(hevy, state, log) {
  let found = 0;
  for await (const w of hevy.iterateWorkouts()) {
    const m = MARKER_RE.exec(w.description ?? '');
    if (m && !state.workouts[m[1]]) {
      state.workouts[m[1]] = { hevyId: w.id, hash: null, date: w.start_time?.slice(0, 10) ?? null };
      found += 1;
    }
  }
  state.rebuilt = true;
  if (found) log(`rebuilt state: found ${found} previously synced workouts in Hevy`);
}

export async function buildMapping({ th, hevy, cfg, since, until, log = console.log }) {
  const mf = mappingFile(cfg.dataDir);
  const state = stateFile(cfg.dataDir).load();
  const mapping = mf.load();
  const { start, end } = syncWindow(state, cfg, { since, until });
  log(`reading TrainHeroic ${start} .. ${end}`);
  const workouts = await loggedWorkouts(th, start, end);
  const templates = await hevy.listExerciseTemplates();
  const { pending, unitsByTitle } = resolveTitles(workouts, mapping, templates, cfg);
  mf.save(mapping);
  return { workouts: workouts.length, titles: unitsByTitle.size, pending, mapping, path: mf.path };
}

export async function runSync({
  th,
  hevy,
  cfg,
  since,
  until,
  dryRun = false,
  createMissing = false,
  allowPartial = false,
  onlyIds = null, // Set of TrainHeroic session ids: sync just these (e.g. one trial workout)
  workouts: prefetched = null, // parsed sessions already read for this window, to skip re-reading TrainHeroic
  onProgress = () => {}, // ({ type: 'start', total }) then ({ type: 'item', th, workout, action, ... }) per session
  log = console.log,
}) {
  const sf = stateFile(cfg.dataDir);
  const mf = mappingFile(cfg.dataDir);
  const state = sf.load();
  const mapping = mf.load();

  if (!state.rebuilt && Object.keys(state.workouts).length === 0) {
    log('no local state: scanning Hevy for previously synced workouts');
    await rebuildState(hevy, state, log);
    if (!dryRun) sf.save(state);
  }

  const { start, end } = syncWindow(state, cfg, { since, until });
  const weightUnit = await weightUnitFor(th, cfg, log);
  log(`reading TrainHeroic ${start} .. ${end} (weights in ${weightUnit})`);
  let workouts = prefetched ?? (await loggedWorkouts(th, start, end));
  if (onlyIds) workouts = workouts.filter((w) => onlyIds.has(w.id));
  log(`found ${workouts.length} logged sessions`);

  let templates = await hevy.listExerciseTemplates();
  const { pending, unitsByTitle } = resolveTitles(workouts, mapping, templates, cfg);
  const toCreate = [...unitsByTitle.keys()].filter((t) => mapping[t]?.create && !mapping[t]?.hevy_id);
  if (createMissing) toCreate.push(...pending);

  if (toCreate.length && !dryRun) {
    for (const title of toCreate) {
      const units = unitsByTitle.get(title);
      const exerciseType = exerciseTypeForUnits(units);
      const id = await hevy.createExerciseTemplate({ title, exerciseType, equipment: guessEquipmentCategory(title) });
      log(`created Hevy custom exercise "${title}" (${exerciseType})`);
      mapping[title] = { hevy_id: id, hevy_title: title, source: 'created' };
    }
    // Re-read so the ids and types are the canonical ones Hevy reports.
    templates = await hevy.listExerciseTemplates();
    for (const title of toCreate) {
      const t = templates.find((x) => x.is_custom && x.title === title);
      if (t) mapping[title].hevy_id = t.id;
    }
    if (createMissing) pending.length = 0;
  }
  if (!dryRun) mf.save(mapping);

  const byId = new Map(templates.map((t) => [String(t.id), t]));
  const resolve = (ex) => {
    const e = mapping[ex.title];
    // In a dry run, exercises marked for creation stand in as the custom exercise they will become.
    if (dryRun && e?.create && !e.hevy_id) return { id: 'NEW', type: exerciseTypeForUnits(ex.units), title: ex.title };
    if (!e || e.skip || !e.hevy_id) return null;
    const t = byId.get(String(e.hevy_id));
    if (!t) return null;
    return { id: t.id, type: t.type, title: t.title };
  };

  const summary = { created: 0, updated: 0, unchanged: 0, blocked: [], errors: [], pending: [...pending], dryRun };
  const opts = { weightUnit, tz: cfg.tz, startTime: cfg.startTime, durationMinutes: cfg.durationMinutes, isPrivate: cfg.isPrivate };
  summary.weightUnit = weightUnit;
  onProgress({ type: 'start', total: workouts.length });

  for (const w of workouts) {
    const label = `${w.date} "${w.title}" (th:${w.id})`;
    const unmapped = w.exercises.filter((ex) => !mapping[ex.title]?.skip && !resolve(ex)).map((ex) => ex.title);
    if (unmapped.length && !allowPartial) {
      summary.blocked.push({ workout: label, unmapped });
      onProgress({ type: 'item', th: w, workout: null, action: 'blocked', unmapped });
      continue;
    }
    const { workout } = toHevyWorkout(w, resolve, opts);
    if (!workout) {
      summary.blocked.push({ workout: label, unmapped, reason: 'no exercises left after mapping' });
      onProgress({ type: 'item', th: w, workout: null, action: 'blocked', unmapped, reason: 'empty' });
      continue;
    }
    const hash = hashWorkout(workout);
    const prev = state.workouts[w.id];
    try {
      if (prev && prev.hash === hash) {
        summary.unchanged += 1;
        onProgress({ type: 'item', th: w, workout, action: 'unchanged' });
        continue;
      }
      if (dryRun) {
        log(`[dry-run] would ${prev ? 'update' : 'create'} ${label}: ${workout.exercises.length} exercises`);
        summary[prev ? 'updated' : 'created'] += 1;
        onProgress({ type: 'item', th: w, workout, action: prev ? 'update' : 'create' });
        continue;
      }
      if (prev) {
        await hevy.updateWorkout(prev.hevyId, workout);
        state.workouts[w.id] = { ...prev, hash, date: w.date };
        summary.updated += 1;
        log(`updated ${label}`);
      } else {
        const hevyId = await hevy.createWorkout(workout);
        state.workouts[w.id] = { hevyId, hash, date: w.date };
        summary.created += 1;
        log(`created ${label}`);
      }
      sf.save(state);
      onProgress({ type: 'item', th: w, workout, action: prev ? 'update' : 'create' });
    } catch (err) {
      summary.errors.push({ workout: label, error: err.message });
      log(`error on ${label}: ${err.message}`);
      onProgress({ type: 'item', th: w, workout, action: 'error', error: err.message });
    }
  }

  if (!dryRun && !onlyIds) {
    // Never move the window past a session that still needs syncing, so a later run retries it.
    const problemDates = [...summary.blocked, ...summary.errors].map((p) => p.workout.slice(0, 10)).sort();
    const next = problemDates.length ? problemDates[0] : end;
    if (!state.lastSyncedDate || next > state.lastSyncedDate || problemDates.length) state.lastSyncedDate = next;
    sf.save(state);
  }
  return summary;
}
