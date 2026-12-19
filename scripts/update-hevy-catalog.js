#!/usr/bin/env node
// Refresh src/hevy-catalog.json: Hevy's built-in exercise list, read from the hevy.com web bundle.
//
// Without Hevy Pro there is no API for the exercise list, but hevy.com ships the whole built-in catalog
// inside its Next.js _app bundle (as the hevy-unofficial project noted). This script downloads that bundle
// and pulls out the exercise objects by parsing JSON text. It never evaluates Hevy's code.
//
//   node scripts/update-hevy-catalog.js            # fetch from hevy.com
//   node scripts/update-hevy-catalog.js app.js     # or parse a bundle you saved

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'hevy-catalog.json');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

async function fetchBundle() {
  const page = await fetch('https://hevy.com/login', { headers: { 'user-agent': UA } });
  const html = await page.text();
  const m = html.match(/\/_next\/static\/chunks\/pages\/_app-[A-Za-z0-9_-]+\.js/);
  if (!m) throw new Error('could not find the _app bundle on hevy.com/login');
  const res = await fetch(`https://hevy.com${m[0]}`, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`bundle download failed: HTTP ${res.status}`);
  return { source: m[0], text: await res.text() };
}

/** Each `{"id":"XXXXXXXX","title":...}` object, found by brace matching outside of strings. */
export function extractExercises(text) {
  const out = new Map();
  const re = /\{"id":"[0-9A-Za-z]{8}","title":"/g;
  let m;
  while ((m = re.exec(text))) {
    let depth = 0;
    let inStr = false;
    let end = -1;
    for (let i = m.index; i < text.length && i < m.index + 20000; i += 1) {
      const c = text[i];
      if (inStr) {
        if (c === '\\') i += 1;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') depth += 1;
      else if (c === '}' && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) continue;
    // Pull only the fields we need. Whole objects are JS, not JSON (multilingual instruction text uses JS-only escapes).
    const span = text.slice(m.index, end + 1);
    const str = (key) => {
      const f = span.match(new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`));
      if (!f) return null;
      try {
        return JSON.parse(`"${f[1].replace(/\\(x([0-9a-fA-F]{2})|[\s\S])/g, (all, _x, hex) => (hex ? `\\u00${hex}` : all))}"`);
      } catch {
        return null;
      }
    };
    const id = str('id');
    const title = str('title');
    const type = str('exercise_type');
    if (!id || !title || !type) continue;
    const priority = span.match(/"priority":(-?\d+)/);
    const tags = str('manual_tag');
    out.set(id, {
      id,
      title,
      type,
      equipment: str('equipment_category'),
      muscle: str('muscle_group'),
      tags: tags && tags.trim() ? tags.trim() : null,
      priority: priority ? Number(priority[1]) : null,
      ...(/"(is_)?archived":(!0|true)/.test(span) ? { archived: true } : {}),
    });
    re.lastIndex = end;
  }
  return [...out.values()].sort((a, b) => a.title.localeCompare(b.title));
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const file = process.argv[2];
  const { source, text } = file ? { source: file, text: readFileSync(file, 'utf8') } : await fetchBundle();
  const exercises = extractExercises(text);
  if (exercises.length < 200) throw new Error(`only found ${exercises.length} exercises; the bundle format may have changed`);
  const titles = new Set();
  for (const e of exercises) {
    if (titles.has(e.title)) console.warn(`duplicate title: ${e.title}`);
    titles.add(e.title);
  }
  // Record only the public bundle name, never a local path.
  const label = file ? `saved hevy.com bundle ${basename(file)}` : `https://hevy.com${source}`;
  writeFileSync(OUT, `${JSON.stringify({ source: label, fetched: new Date().toISOString().slice(0, 10), exercises }, null, 0).replace(/\},\{/g, '},\n{')}\n`);
  console.log(`wrote ${exercises.length} exercises to ${OUT}`);
}
