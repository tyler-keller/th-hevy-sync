'use strict';

// ---- tiny helpers ------------------------------------------------------------------------------

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) n.append(kid instanceof Node ? kid : String(kid));
  return n;
};
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const fmtDate = (d, opts = { month: 'short', day: 'numeric', year: 'numeric' }) =>
  d ? new Date(`${d}T12:00:00`).toLocaleDateString(undefined, opts) : '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = {
  session: null,
  range: {}, // { since, until } or {} for everything
  scan: null,
  templatesById: new Map(),
  choices: {}, // title -> { kind: 'match', id, source } | { kind: 'skip', source }
  build: null,
  weightUnit: null,
  rows: new Map(),
  edits: { names: {}, workouts: {} }, // names: TrainHeroic title -> new name; workouts: id -> { date?, name? }
};

// ---- API ---------------------------------------------------------------------------------------

class SignedOut extends Error {}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
  } catch {
    throw new Error("Couldn't reach the server. Check your internet connection and try again.");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.signedOut) throw new SignedOut(data.error);
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
  return data;
}

/** Poll the session's background job until it finishes, reporting progress to `onUpdate`. */
async function waitForJob(jobId, onUpdate) {
  for (;;) {
    const { job } = await api('GET', '/api/job');
    if (!job || job.id !== jobId) throw new Error('Lost track of the task. Reload the page and try again.');
    onUpdate(job);
    if (job.status === 'done') return job.result;
    if (job.status === 'error') throw new Error(job.error || 'Something went wrong.');
    await sleep(800);
  }
}

function showProgress(box, job) {
  box.hidden = false;
  const pct = job.total ? Math.min(100, Math.round((job.done / job.total) * 100)) : null;
  box.classList.toggle('indeterminate', pct === null);
  $('.bar i', box).style.width = pct === null ? '' : `${pct}%`;
  $('.msg', box).textContent = `${job.message || 'Working'}…`;
}

function flash(msg, kind = 'error') {
  const f = $('#flash');
  if (!msg) {
    f.hidden = true;
    return;
  }
  f.textContent = msg;
  f.className = `flash ${kind}`;
  f.hidden = false;
  f.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function handleError(err) {
  if (err instanceof SignedOut) {
    state.session = null;
    goto(1);
  }
  flash(err.message);
}

function busy(button, on, label) {
  if (on) {
    button.dataset.label ??= button.textContent;
    button.textContent = label ?? 'Working…';
  } else if (button.dataset.label) {
    button.textContent = button.dataset.label;
    delete button.dataset.label;
  }
  button.disabled = on;
}

// ---- navigation --------------------------------------------------------------------------------

function goto(step) {
  for (let i = 1; i <= 5; i += 1) $(`#step${i}`).hidden = i !== step;
  for (const li of document.querySelectorAll('#steps li')) {
    const n = Number(li.dataset.step);
    li.classList.toggle('current', n === step);
    li.classList.toggle('done', n < step);
  }
  flash(null);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-goto]');
  if (t) goto(Number(t.dataset.goto));
});

// ---- step 1: sign in ---------------------------------------------------------------------------

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const btn = $('#login-btn');
  const body = { email: form.email.value.trim(), password: form.password.value, tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
  if (!body.email || !body.password) {
    flash('Fill in your TrainHeroic email and password.');
    return;
  }
  busy(btn, true, 'Signing in…');
  try {
    const s = await api('POST', '/api/login', body);
    form.password.value = '';
    signedIn(s);
  } catch (err) {
    handleError(err);
  } finally {
    busy(btn, false);
  }
});

function signedIn(s) {
  state.session = s;
  state.weightUnit = s.weightUnit;
  $('#th-name').textContent = s.thName;
  goto(2);
}

async function signOut() {
  try {
    await api('POST', '/api/logout', {});
  } catch {
    /* already signed out */
  }
  state.session = null;
  state.scan = null;
  state.build = null;
  goto(1);
  flash('Signed out.', 'ok');
}
$('#logout').addEventListener('click', signOut);
$('#logout2').addEventListener('click', signOut);

// ---- step 2: find workouts ---------------------------------------------------------------------

for (const r of document.querySelectorAll('input[name=range]')) {
  r.addEventListener('change', () => {
    $('#dates').hidden = document.querySelector('input[name=range]:checked').value !== 'between';
  });
}

$('#scan-btn').addEventListener('click', async () => {
  const which = document.querySelector('input[name=range]:checked').value;
  const since = $('#since-date').value;
  const until = $('#until-date').value;
  if (which === 'between' && !since && !until) {
    flash('Pick at least one date, or choose “Everything”.');
    return;
  }
  if (which === 'between' && since && until && since > until) {
    flash('The “From” date needs to be before the “To” date.');
    return;
  }
  state.range = which === 'between' ? { since: since || undefined, until: until || undefined } : {};
  const btn = $('#scan-btn');
  busy(btn, true, 'Looking…');
  flash(null);
  const box = $('#scan-progress');
  try {
    const { job } = await api('POST', '/api/scan', state.range);
    const result = await waitForJob(job.id, (j) => showProgress(box, j));
    loadScan(result);
  } catch (err) {
    handleError(err);
  } finally {
    box.hidden = true;
    busy(btn, false);
  }
});

function defaultChoice(ex) {
  const top = ex.suggestions[0];
  if (top && top.score >= 0.75) return { kind: 'match', id: top.id, source: 'guess' };
  return { kind: 'skip', source: 'nomatch' };
}

function loadScan(result) {
  state.scan = result;
  state.templatesById = new Map(result.templates.map((t) => [t.id, t]));
  state.choices = {};
  state.edits = { names: { ...(result.edits?.names ?? {}) }, workouts: structuredClone(result.edits?.workouts ?? {}) };
  for (const ex of result.exercises) state.choices[ex.title] = ex.choice ?? defaultChoice(ex);
  if (result.sessions === 0) {
    flash(state.range.since || state.range.until ? "We didn't find any logged workouts between those dates." : "We didn't find any logged workouts in this TrainHeroic account.");
    return;
  }
  renderMapping();
  goto(3);
}

// ---- step 3: match exercises -------------------------------------------------------------------

const TYPE_WORDS = {
  weight_reps: 'weight & reps',
  reps_only: 'reps only',
  bodyweight_reps: 'bodyweight reps (+ added weight)',
  bodyweight_assisted_reps: 'assisted bodyweight reps',
  duration: 'time',
  weight_duration: 'weight & time',
  distance_duration: 'distance & time',
  short_distance_weight: 'distance & weight',
  floors_duration: 'floors & time',
  steps_duration: 'steps & time',
};
const TYPE_FIELDS = {
  weight_reps: ['weight', 'reps'],
  reps_only: ['reps'],
  bodyweight_reps: ['weight', 'reps'],
  bodyweight_assisted_reps: ['weight', 'reps'],
  duration: ['time'],
  weight_duration: ['weight', 'time'],
  distance_duration: ['distance', 'time'],
  short_distance_weight: ['distance', 'weight'],
};
const UNIT_FIELD = { lb: 'weight', reps: 'reps', sec: 'time', m: 'distance', yd: 'distance', mi: 'distance', ft: 'distance', in: 'distance' };

/** What a TrainHeroic exercise would lose if filed under a Hevy exercise of this type. */
function lostFields(units, type) {
  const keeps = TYPE_FIELDS[type];
  if (!keeps) return [];
  return [...new Set(units.map((u) => UNIT_FIELD[u]).filter((f) => f && !keeps.includes(f)))];
}

function choiceTag(ex) {
  const c = state.choices[ex.title];
  if (c.kind === 'skip') {
    return el(
      'span',
      { class: 'choice' },
      el('span', { class: 'tag skip' }, 'Left out'),
      c.source === 'nomatch' ? el('span', { class: 'tag guess' }, 'no close match, pick one?') : null,
    );
  }
  const t = state.templatesById.get(c.id);
  return el(
    'span',
    { class: 'choice' },
    el('span', { class: 'tag match' }, t ? t.title : 'Unknown exercise'),
    c.source === 'guess' ? el('span', { class: 'tag guess' }, 'best guess') : null,
  );
}

function optionButton(ex, label, sub, choice, warn) {
  return el(
    'li',
    {},
    el(
      'button',
      {
        type: 'button',
        class: 'option',
        // Keep focus in the search box on press. Otherwise the blur (or a phone keyboard closing) can shift the
        // page between press and release, and the tap lands on a different element.
        onmousedown: (e) => e.preventDefault(),
        onclick: () => {
          state.choices[ex.title] = choice;
          renderRow(ex);
        },
      },
      el('span', { class: 'opt-title' }, label),
      sub ? el('span', { class: 'opt-sub' }, sub) : null,
      warn ? el('span', { class: 'opt-warn' }, warn) : null,
    ),
  );
}

function templateOption(ex, t) {
  const lost = lostFields(ex.units, t.type);
  return optionButton(
    ex,
    t.title,
    TYPE_WORDS[t.type] ?? t.type,
    { kind: 'match', id: t.id, source: 'manual' },
    lost.length ? `⚠ wouldn't keep your ${lost.join(' or ')}` : null,
  );
}

/** Search Hevy exercises by title words, also matching Hevy's own search tags ("rower", "rdl", "db"). */
function searchTemplates(q) {
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = [];
  for (const t of state.scan.templates) {
    const title = t.title.toLowerCase();
    const hay = `${title} ${t.tags.toLowerCase()}`;
    if (!tokens.every((tok) => hay.includes(tok))) continue;
    const inTitle = tokens.filter((tok) => title.includes(tok)).length;
    hits.push({ t, rank: (title.startsWith(tokens[0]) ? 2 : 0) + inTitle });
  }
  return hits.sort((a, b) => b.rank - a.rank || a.t.title.localeCompare(b.t.title)).slice(0, 40).map((h) => h.t);
}

function renderPicker(ex, picker, q) {
  const list = $('.options', picker);
  list.replaceChildren();
  if (q.trim()) {
    const hits = searchTemplates(q);
    if (!hits.length) list.append(el('li', { class: 'empty' }, 'No Hevy exercise matches that. Try a different word.'));
    for (const t of hits) list.append(templateOption(ex, t));
  } else {
    list.append(el('li', { class: 'opt-heading' }, 'Closest Hevy exercises'));
    for (const s of ex.suggestions) {
      const t = state.templatesById.get(s.id);
      if (t) list.append(templateOption(ex, t));
    }
  }
  list.append(el('li', { class: 'opt-heading' }, 'Or'));
  list.append(optionButton(ex, 'Leave this exercise out', "it won't be in the file", { kind: 'skip', source: 'manual' }));
}

function renderRow(ex) {
  const li = state.rows.get(ex.title);
  const meta = `in ${plural(ex.sessions, 'workout')}${ex.last ? ` · last ${fmtDate(ex.last, { month: 'short', year: 'numeric' })}` : ''}`;
  const picker = el(
    'div',
    { class: 'picker', hidden: true },
    el('input', { type: 'search', placeholder: 'Search Hevy exercises…', 'aria-label': `Search Hevy exercises for ${ex.title}` }),
    el('ul', { class: 'options' }),
  );
  const search = $('input', picker);
  search.addEventListener('input', () => renderPicker(ex, picker, search.value));
  const change = el('button', { type: 'button', class: 'link change' }, 'Change');
  change.addEventListener('click', () => {
    const open = picker.hidden;
    picker.hidden = !open;
    change.textContent = open ? 'Close' : 'Change';
    if (open) {
      renderPicker(ex, picker, '');
      search.focus({ preventScroll: true });
    }
  });
  li.replaceChildren(
    el('div', { class: 'ex-top' }, el('span', { class: 'th-title' }, ex.title), el('span', { class: 'meta' }, meta)),
    el('div', { class: 'ex-choice' }, el('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'), choiceTag(ex), change),
    picker,
  );
}

function renderMapping() {
  const s = state.scan;
  $('#scan-summary').textContent =
    `We found ${plural(s.sessions, 'logged workout')}` +
    (s.first ? ` from ${fmtDate(s.first)} to ${fmtDate(s.last)}` : '') +
    `, using ${plural(s.exercises.length, 'different exercise')}.`;
  const review = s.exercises.filter((ex) => !ex.choice);
  const auto = s.exercises.filter((ex) => ex.choice);
  state.rows = new Map();
  const fill = (ul, list) => {
    ul.replaceChildren();
    for (const ex of list) {
      const li = el('li', { class: 'ex' });
      state.rows.set(ex.title, li);
      ul.append(li);
      renderRow(ex);
    }
  };
  fill($('#review-list'), review);
  fill($('#auto-list'), auto);
  $('#review-block').hidden = review.length === 0;
  $('#review-heading').textContent = `Please check ${review.length === 1 ? 'this one' : `these ${review.length}`}`;
  $('#auto-block').hidden = auto.length === 0;
  $('#auto-heading').textContent =
    review.length === 0
      ? `All ${plural(auto.length, 'exercise')} are matched. Tap to look them over.`
      : `${plural(auto.length, 'exercise')} matched automatically. Tap to look them over.`;
  $('#auto-block').open = review.length === 0 && auto.length <= 12;
}

$('#save-mapping').addEventListener('click', async () => {
  const btn = $('#save-mapping');
  busy(btn, true, 'Saving…');
  try {
    const choices = {};
    for (const [title, c] of Object.entries(state.choices)) choices[title] = c.kind === 'match' ? { kind: 'match', id: c.id } : { kind: 'skip' };
    await api('POST', '/api/mapping', { choices });
    for (const ex of state.scan.exercises) ex.choice = state.choices[ex.title];
    renderReview();
    goto(4);
  } catch (err) {
    handleError(err);
  } finally {
    busy(btn, false);
  }
});

// ---- step 4: review names and dates -------------------------------------------------------------

const groupName = (title) => state.edits.names[title] ?? title;
const effectiveName = (w) => state.edits.workouts[w.id]?.name ?? groupName(w.title);
const effectiveDate = (w) => state.edits.workouts[w.id]?.date ?? w.date;

function setWorkoutEdit(w, key, value) {
  const e = { ...(state.edits.workouts[w.id] ?? {}) };
  const unchanged = key === 'date' ? !value || value === w.date : !value.trim() || value.trim() === groupName(w.title);
  if (unchanged) delete e[key];
  else e[key] = key === 'name' ? value.trim() : value;
  if (Object.keys(e).length) state.edits.workouts[w.id] = e;
  else delete state.edits.workouts[w.id];
}

function renderWorkoutRow(w, li) {
  const edited = !!state.edits.workouts[w.id];
  li.classList.toggle('edited', edited);
  const date = el('input', { type: 'date', value: effectiveDate(w), 'aria-label': `Date for ${effectiveName(w)}` });
  const name = el('input', { type: 'text', value: effectiveName(w), maxlength: '120', 'aria-label': `Name for the workout scheduled ${fmtDate(w.date)}` });
  date.addEventListener('change', () => {
    setWorkoutEdit(w, 'date', date.value);
    renderWorkoutRow(w, li);
  });
  name.addEventListener('change', () => {
    setWorkoutEdit(w, 'name', name.value);
    renderWorkoutRow(w, li);
  });
  const ex = w.exercises.length > 3 ? `${w.exercises.slice(0, 3).join(', ')} +${w.exercises.length - 3} more` : w.exercises.join(', ');
  const meta = [
    `TrainHeroic: ${fmtDate(w.date, { weekday: 'short', month: 'short', day: 'numeric' })}${w.title !== effectiveName(w) ? `, “${w.title}”` : ''}`,
    w.durationMin ? `${w.durationMin} min` : null,
    ex,
  ].filter(Boolean);
  li.replaceChildren(
    el('div', { class: 'wk-fields' }, name, date),
    el(
      'p',
      { class: 'wk-meta' },
      meta.join(' · '),
      edited
        ? el(
            'button',
            {
              type: 'button',
              class: 'link undo',
              onclick: () => {
                delete state.edits.workouts[w.id];
                renderWorkoutRow(w, li);
              },
            },
            'Undo',
          )
        : null,
    ),
  );
}

function renderReview() {
  const workouts = state.scan.workouts;
  const rowsByTitle = new Map();

  // Pattern renames: every distinct TrainHeroic name, most used first.
  const counts = new Map();
  for (const w of workouts) counts.set(w.title, (counts.get(w.title) ?? 0) + 1);
  const groups = $('#name-groups');
  groups.replaceChildren(
    ...[...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([title, n]) => {
        const input = el('input', { type: 'text', value: groupName(title), maxlength: '120', 'aria-label': `New name for all “${title}” workouts` });
        input.addEventListener('change', () => {
          const v = input.value.replace(/\s+/g, ' ').trim();
          if (!v || v === title) delete state.edits.names[title];
          else state.edits.names[title] = v;
          input.value = groupName(title);
          for (const [w, li] of rowsByTitle.get(title) ?? []) if (!state.edits.workouts[w.id]?.name) renderWorkoutRow(w, li);
        });
        return el('li', {}, el('div', { class: 'group-label' }, el('b', {}, title), el('span', { class: 'meta' }, ` ${plural(n, 'workout')}`)), input);
      }),
  );

  // Each workout, grouped by scheduled month; the newest month starts open.
  const months = new Map();
  for (const w of workouts) {
    const key = w.date.slice(0, 7);
    if (!months.has(key)) months.set(key, []);
    months.get(key).push(w);
  }
  const box = $('#workout-months');
  box.replaceChildren();
  let first = true;
  for (const [key, list] of months) {
    const ul = el('ul', { class: 'wk-list' });
    for (const w of list) {
      const li = el('li', { class: 'wk' });
      renderWorkoutRow(w, li);
      ul.append(li);
      if (!rowsByTitle.has(w.title)) rowsByTitle.set(w.title, []);
      rowsByTitle.get(w.title).push([w, li]);
    }
    const label = new Date(`${key}-15T12:00:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    box.append(el('details', { class: 'month', ...(first ? { open: true } : {}) }, el('summary', {}, `${label} · ${plural(list.length, 'workout')}`), ul));
    first = false;
  }
}

$('#save-edits').addEventListener('click', async () => {
  const btn = $('#save-edits');
  busy(btn, true, 'Saving…');
  try {
    await api('POST', '/api/edits', state.edits);
    state.build = null;
    goto(5);
    await runBuild();
  } catch (err) {
    handleError(err);
  } finally {
    busy(btn, false);
  }
});

// ---- step 5: check, download, import -----------------------------------------------------------

async function runBuild() {
  if (!state.build) $('#preview').hidden = true;
  const dl = $('#download');
  dl.classList.add('pending');
  dl.setAttribute('aria-disabled', 'true');
  const box = $('#build-progress');
  try {
    const { job } = await api('POST', '/api/build', { ...state.range, weightUnit: state.weightUnit, startTime: $('#opt-time').value || '12:00' });
    const result = await waitForJob(job.id, (j) => showProgress(box, j));
    state.build = result;
    state.weightUnit = result.weightUnit;
    renderPreview();
  } catch (err) {
    handleError(err);
  } finally {
    box.hidden = true;
    dl.classList.remove('pending');
    dl.removeAttribute('aria-disabled');
  }
}

function cellText(c) {
  const v = c.value;
  switch (c.unit) {
    case 'lb':
      return `${v} ${state.weightUnit === 'kg' ? 'kg' : 'lb'}`;
    case 'reps':
      return `${v} ${v === '1' ? 'rep' : 'reps'}`;
    case 'sec':
      return /:/.test(v) ? v : `${v} sec`;
    case '%max':
      return `${v}%`;
    case 'rpe':
      return `RPE ${v}`;
    default:
      return `${v} ${c.unit}`;
  }
}

function renderSample(sample) {
  $('#sample').replaceChildren(
    el('p', { class: 'card-kicker' }, 'Your most recent workout, as it will look in Hevy'),
    el('h3', {}, sample.title),
    el('p', { class: 'card-date' }, fmtDate(sample.date, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })),
    el(
      'ol',
      { class: 'sample-ex' },
      sample.exercises.map((ex) =>
        el(
          'li',
          { class: ex.hevyTitle ? '' : 'left-out' },
          el(
            'div',
            { class: 'sample-title' },
            ex.hevyTitle ?? ex.thTitle,
            ex.hevyTitle && ex.hevyTitle !== ex.thTitle ? el('span', { class: 'was' }, ` (TrainHeroic: ${ex.thTitle})`) : null,
            ex.hevyTitle ? null : el('span', { class: 'was' }, ' (left out)'),
          ),
          el('ul', { class: 'sets' }, ex.sets.map((cells, i) => el('li', {}, `Set ${i + 1}: `, cells.map(cellText).join(' × ')))),
        ),
      ),
    ),
  );
}

function renderPreview() {
  const b = state.build;
  $('#preview-summary').textContent = b.workouts
    ? `Your file has ${plural(b.workouts, 'workout')} (${plural(b.sets, 'set')})${b.first ? ` from ${fmtDate(b.first)} to ${fmtDate(b.last)}` : ''}.`
    : 'There are no workouts to put in the file. Go back and match at least one exercise.';

  const note = $('#left-out-note');
  note.hidden = !b.leftOut.length;
  if (b.leftOut.length) {
    const names = b.leftOut.slice(0, 6).map((x) => x.title).join(', ');
    note.textContent =
      `Left out: ${names}${b.leftOut.length > 6 ? `, and ${b.leftOut.length - 6} more` : ''}. ` +
      (b.emptyWorkouts ? `${plural(b.emptyWorkouts, 'workout')} had only left-out exercises, so ${b.emptyWorkouts === 1 ? "it isn't" : "they aren't"} included. ` : '') +
      'Go back to change that.';
  }

  $('#sample-wrap').hidden = !b.sample;
  if (b.sample) renderSample(b.sample);
  for (const r of document.querySelectorAll('input[name=unit]')) r.checked = r.value === state.weightUnit;
  $('#unit-hint').textContent = b.detectedUnit
    ? `Your TrainHeroic settings say ${b.detectedUnit === 'kg' ? 'kilograms' : 'pounds'}, so we picked that. Only change it if the numbers look wrong.`
    : "We couldn't tell from your TrainHeroic settings, so pick whichever matches the numbers you logged.";

  const dl = $('#download');
  dl.hidden = !b.workouts;
  dl.setAttribute('download', b.filename);
  dl.href = `/api/export.csv?v=${Date.now()}`;
  $('#download-meta').textContent = b.workouts ? `${b.filename} · ${Math.max(1, Math.round(b.bytes / 1024))} KB` : '';
  $('#import-steps').hidden = !b.workouts;
  $('#preview').hidden = false;
}

// Weight unit and time of day change the file, so rebuild (fast: the TrainHeroic history is cached).
for (const r of document.querySelectorAll('input[name=unit]')) {
  r.addEventListener('change', () => {
    state.weightUnit = r.value;
    runBuild();
  });
}
$('#opt-time').addEventListener('change', () => runBuild());

// ---- start -------------------------------------------------------------------------------------

(async () => {
  try {
    const s = await api('GET', '/api/session');
    if (!s.loggedIn) return goto(1);
    signedIn(s);
  } catch (err) {
    goto(1);
    handleError(err);
  }
})();
