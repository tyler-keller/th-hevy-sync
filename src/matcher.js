// Match free-text TrainHeroic exercise names to Hevy exercise templates.
// Hevy titles look like "Squat (Barbell)"; TrainHeroic titles look like "Barbell Back Squat".

const PHRASES = [
  [/\bdb\b/g, 'dumbbell'],
  [/\bdbs\b/g, 'dumbbell'],
  [/\bbb\b/g, 'barbell'],
  [/\bkb\b/g, 'kettlebell'],
  [/\bkbs\b/g, 'kettlebell'],
  [/\brdls?\b/g, 'romanian deadlift'],
  [/\bsldl\b/g, 'stiff leg deadlift'],
  [/\bohp\b/g, 'overhead press'],
  [/\bghr\b/g, 'glute ham raise'],
  [/\bpull ?ups?\b/g, 'pull up'],
  [/\bchin ?ups?\b/g, 'chin up'],
  [/\bpush ?ups?\b/g, 'push up'],
  [/\bsit ?ups?\b/g, 'sit up'],
  [/\bstep ?ups?\b/g, 'step up'],
  [/\bpull ?downs?\b/g, 'pulldown'],
  [/\bpush ?downs?\b/g, 'pushdown'],
  [/\bbent ?over\b/g, 'bent over'],
  [/\bback squat\b/g, 'squat'],
  [/\btrap ?bar\b/g, 'trap bar'],
  [/\bhex ?bar\b/g, 'trap bar'],
  [/\bez ?bar\b/g, 'ez bar'],
  [/\bsmith\b/g, 'smith machine'],
  [/\bsmith machine machine\b/g, 'smith machine'],
  [/\bbands?\b/g, 'band'],
  [/\bbw\b/g, 'bodyweight'],
  [/\bbody ?weight\b/g, 'bodyweight'],
  [/\bweighted\b/g, 'weighted'],
];

// Equipment phrases, longest first. Values are Hevy's equipment wording (as used in titles).
const EQUIPMENT = [
  ['smith machine', 'smith machine'],
  ['trap bar', 'trap bar'],
  ['ez bar', 'ez bar'],
  ['resistance band', 'band'],
  ['band', 'band'],
  ['barbell', 'barbell'],
  ['dumbbell', 'dumbbell'],
  ['kettlebell', 'kettlebell'],
  ['cable', 'cable'],
  ['machine', 'machine'],
  ['landmine', 'landmine'],
  ['bodyweight', 'bodyweight'],
  ['weighted', 'weighted'],
  ['assisted', 'assisted'],
];

export function normalize(s) {
  let t = ` ${String(s).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9()]+/g, ' ')} `;
  for (const [re, rep] of PHRASES) t = t.replace(re, rep);
  return t.replace(/\s+/g, ' ').trim();
}

function singular(tok) {
  if (tok.length > 3 && tok.endsWith('s') && !tok.endsWith('ss')) return tok.slice(0, -1);
  return tok;
}

/** Split a title into { base tokens, equipment set }. Parenthesised text counts as equipment. */
export function parseTitle(title) {
  let t = normalize(title);
  const equip = new Set();
  t = t.replace(/\(([^)]*)\)/g, (_, inner) => {
    for (const [phrase, label] of EQUIPMENT) if (inner.includes(phrase)) equip.add(label);
    return ` ${inner.replace(new RegExp(EQUIPMENT.map(([p]) => `\\b${p}\\b`).join('|'), 'g'), ' ')} `;
  });
  for (const [phrase, label] of EQUIPMENT) {
    const re = new RegExp(`\\b${phrase}\\b`, 'g');
    if (re.test(t)) {
      equip.add(label);
      t = t.replace(re, ' ');
    }
  }
  if (equip.has('smith machine')) equip.delete('machine');
  const tokens = t
    .replace(/[()]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(singular);
  return { tokens, equip };
}

function dice(a, b) {
  if (a.length === 0 && b.length === 0) return 1;
  const sb = new Map();
  for (const x of b) sb.set(x, (sb.get(x) ?? 0) + 1);
  let hit = 0;
  for (const x of a) {
    const n = sb.get(x) ?? 0;
    if (n > 0) {
      hit += 1;
      sb.set(x, n - 1);
    }
  }
  return (2 * hit) / (a.length + b.length);
}

function bigrams(s) {
  const out = [];
  for (let i = 0; i < s.length - 1; i += 1) out.push(s.slice(i, i + 2));
  return out;
}

/** Similarity in [0, 1]. */
export function score(thTitle, hevyTitle) {
  if (normalize(thTitle) === normalize(hevyTitle)) return 1;
  const a = parseTitle(thTitle);
  const b = parseTitle(hevyTitle);
  const tokenSim = dice(a.tokens, b.tokens);
  const charSim = dice(bigrams(a.tokens.join('')), bigrams(b.tokens.join('')));
  let equipSim;
  if (a.equip.size === 0 && b.equip.size === 0) equipSim = 1;
  else if (a.equip.size === 0) equipSim = b.equip.has('barbell') || b.equip.has('bodyweight') ? 0.6 : 0.4;
  else if (b.equip.size === 0) equipSim = 0.5;
  else equipSim = [...a.equip].some((e) => b.equip.has(e)) ? 1 : 0;
  return Math.round((tokenSim * 0.6 + charSim * 0.2 + equipSim * 0.2) * 1000) / 1000;
}

/** Top-n Hevy templates for a TrainHeroic title, best first. */
export function suggest(thTitle, templates, n = 3) {
  return templates
    .map((t) => ({ id: t.id, title: t.title, type: t.type, score: score(thTitle, t.title), custom: !!t.is_custom }))
    .sort((x, y) => y.score - x.score || Number(y.custom) - Number(x.custom) || x.title.length - y.title.length)
    .slice(0, n);
}

/** Hevy equipment_category for a new custom template, guessed from the title. */
export function guessEquipmentCategory(title) {
  const { equip } = parseTitle(title);
  if (equip.has('barbell') || equip.has('trap bar') || equip.has('ez bar') || equip.has('landmine')) return 'barbell';
  if (equip.has('dumbbell')) return 'dumbbell';
  if (equip.has('kettlebell')) return 'kettlebell';
  if (equip.has('machine') || equip.has('smith machine') || equip.has('cable')) return 'machine';
  if (equip.has('band')) return 'resistance_band';
  if (equip.has('bodyweight')) return 'none';
  return 'other';
}
