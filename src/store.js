import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export class JsonFile {
  constructor(dir, name, initial) {
    this.path = join(dir, name);
    this.dir = dir;
    this.initial = initial;
  }

  exists() {
    return existsSync(this.path);
  }

  load() {
    if (!this.exists()) return structuredClone(this.initial);
    return JSON.parse(readFileSync(this.path, 'utf8'));
  }

  save(value) {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

export const stateFile = (dir) => new JsonFile(dir, 'state.json', { workouts: {}, lastSyncedDate: null, rebuilt: false });
export const mappingFile = (dir) => new JsonFile(dir, 'mapping.json', {});
// Web page: per-workout date/name overrides, and renames applied to every workout with a given TrainHeroic title.
export const editsFile = (dir) => new JsonFile(dir, 'edits.json', { names: {}, workouts: {} });
