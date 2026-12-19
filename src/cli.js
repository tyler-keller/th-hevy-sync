#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { loadDotEnv, loadConfig, requireCreds } from './config.js';
import { TrainHeroicClient } from './trainheroic.js';
import { HevyClient } from './hevy.js';
import { runSync, buildMapping } from './sync.js';

const HELP = `th-hevy-sync: copy logged TrainHeroic sessions into Hevy

usage: th-hevy-sync <command> [options]

commands:
  check                 verify both logins and print the detected weight unit
  map                   match TrainHeroic exercise names to Hevy exercises and write
                        data/mapping.json for review
  sync                  create/update Hevy workouts

options:
  --since YYYY-MM-DD    start of the TrainHeroic date window
  --until YYYY-MM-DD    end of the window (default: today)
  --dry-run             show what sync would do, write nothing
  --create-missing      create Hevy custom exercises for unmatched names
  --allow-partial       sync sessions even if some exercises are unmapped (they are left out)
  --env FILE            path to a .env file (default: ./.env)
`;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      since: { type: 'string' },
      until: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'create-missing': { type: 'boolean', default: false },
      'allow-partial': { type: 'boolean', default: false },
      env: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const cmd = positionals[0];
  if (values.help || !cmd || cmd === 'help') {
    process.stdout.write(HELP);
    return;
  }
  for (const k of ['since', 'until']) if (values[k] && !DATE.test(values[k])) throw new Error(`--${k} must be YYYY-MM-DD`);

  loadDotEnv(resolve(values.env || '.env'));
  const cfg = loadConfig();
  requireCreds(cfg);
  const th = new TrainHeroicClient({ email: cfg.thEmail, password: cfg.thPassword });
  const hevy = new HevyClient({ apiKey: cfg.hevyApiKey });

  if (cmd === 'check') {
    const me = await th.whoami();
    console.log(`TrainHeroic: logged in as user ${me?.id ?? '?'}${me?.first_name ? ` (${me.first_name})` : ''}`);
    const metric = await th.usesMetric().catch(() => null);
    console.log(`TrainHeroic weight unit: ${metric === null ? 'unknown (assumes lb unless TH_WEIGHT_UNIT is set)' : metric ? 'kg' : 'lb'}`);
    const info = await hevy.userInfo();
    const u = info?.data ?? info;
    console.log(`Hevy: API key works${u?.name ? ` (${u.name})` : ''}`);
    return;
  }

  if (cmd === 'map') {
    const r = await buildMapping({ th, hevy, cfg, since: values.since, until: values.until });
    console.log(`${r.workouts} logged sessions, ${r.titles} distinct exercises, ${r.pending.length} need review`);
    for (const title of Object.keys(r.mapping).sort()) {
      const e = r.mapping[title];
      if (e.skip) console.log(`  skip   ${title}`);
      else if (e.hevy_id) console.log(`  ok     ${title}  ->  ${e.hevy_title ?? e.hevy_id} [${e.source}${e.score ? ` ${e.score}` : ''}]`);
      else console.log(`  REVIEW ${title}  ?  ${e.suggestions.map((s) => `${s.title} (${s.score})`).join(' | ')}`);
    }
    console.log(`\nedit ${r.path}: set hevy_id (copy one from suggestions) or "skip": true for each REVIEW entry.`);
    return;
  }

  if (cmd === 'sync') {
    const s = await runSync({
      th,
      hevy,
      cfg,
      since: values.since,
      until: values.until,
      dryRun: values['dry-run'],
      createMissing: values['create-missing'],
      allowPartial: values['allow-partial'],
    });
    console.log(
      `${s.dryRun ? '[dry-run] ' : ''}created ${s.created}, updated ${s.updated}, unchanged ${s.unchanged}, blocked ${s.blocked.length}, errors ${s.errors.length}`,
    );
    if (s.pending.length) console.log(`unmapped exercises (run "map" and edit data/mapping.json, or use --create-missing): ${s.pending.join(', ')}`);
    for (const b of s.blocked) console.log(`  blocked ${b.workout}: ${b.reason ?? `unmapped ${b.unmapped.join(', ')}`}`);
    if (s.errors.length) process.exitCode = 1;
    return;
  }

  throw new Error(`unknown command "${cmd}" (try --help)`);
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exit(1);
});
