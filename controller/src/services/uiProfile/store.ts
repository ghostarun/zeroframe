import fs from 'node:fs';
import path from 'node:path';
import type { GameId } from '../../types.js';
import { isUiProfile, type UiProfile, type UiProfileSample } from './schema.js';

/**
 * v8.8.0 UI Profile store.
 *   <stateDir>/ui-profiles/<game>.json            active profile
 *   <stateDir>/ui-profiles/<game>.candidate.json  untrusted freshly trained profile (not yet promoted)
 *   <stateDir>/ui-profiles/<game>.samples.json    labelled training samples
 *   <stateDir>/ui-profiles/<game>.rev-<n>.json    up to 5 prior active revisions, used for rollback
 * Every write is tmp-file + fsync + rename so a crash never leaves a half-written profile.
 */

export const UI_PROFILE_MAX_BACKUPS = 5;
export const UI_PROFILE_MAX_SAMPLES = 4000;

const GAME_ID_RE = /^[a-z0-9_]+$/;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function atomicWriteFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
        sleepSync(25 * (attempt + 1)); // Windows: target briefly locked by AV/indexer
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw err;
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export class UiProfileStore {
  readonly dir: string;

  constructor(stateDir: string) {
    this.dir = path.join(stateDir, 'ui-profiles');
  }

  private file(game: GameId, suffix: string): string {
    if (!GAME_ID_RE.test(game)) throw new Error(`invalid game id: ${game}`);
    return path.join(this.dir, `${game}${suffix}`);
  }

  profilePath(game: GameId): string {
    return this.file(game, '.json');
  }
  samplesPath(game: GameId): string {
    return this.file(game, '.samples.json');
  }
  candidatePath(game: GameId): string {
    return this.file(game, '.candidate.json');
  }
  revisionPath(game: GameId, revision: number): string {
    return this.file(game, `.rev-${revision}.json`);
  }

  /** The active profile, or null when none / corrupt. */
  load(game: GameId): UiProfile | null {
    const v = readJson(this.profilePath(game));
    return isUiProfile(v) ? v : null;
  }

  loadCandidate(game: GameId): UiProfile | null {
    const v = readJson(this.candidatePath(game));
    return isUiProfile(v) ? v : null;
  }

  /** Revision numbers of backups on disk, newest first. */
  listRevisions(game: GameId): number[] {
    if (!fs.existsSync(this.dir)) return [];
    const re = new RegExp(`^${game}\\.rev-(\\d+)\\.json$`);
    const revs: number[] = [];
    for (const name of fs.readdirSync(this.dir)) {
      const m = re.exec(name);
      if (m) revs.push(Number(m[1]));
    }
    return revs.sort((a, b) => b - a);
  }

  /**
   * Saves a profile. `active` profiles replace the current one (which is first backed up as rev-<n>);
   * `candidate` profiles are parked beside it and never touch the active file until `promote`.
   * The stored revision is always strictly greater than the current active revision.
   */
  save(profile: UiProfile): UiProfile {
    const game = profile.game;
    if (profile.status === 'candidate') {
      atomicWriteFile(this.candidatePath(game), JSON.stringify(profile, null, 2));
      return profile;
    }
    const current = this.load(game);
    const next: UiProfile = { ...profile, status: 'active' };
    if (current) {
      if (next.revision <= current.revision) next.revision = current.revision + 1;
      atomicWriteFile(this.revisionPath(game, current.revision), JSON.stringify(current, null, 2));
    }
    atomicWriteFile(this.profilePath(game), JSON.stringify(next, null, 2));
    this.pruneBackups(game);
    return next;
  }

  /** Makes the parked candidate the active profile. Returns it, or null when there is no candidate. */
  promote(game: GameId): UiProfile | null {
    const candidate = this.loadCandidate(game);
    if (!candidate) return null;
    const saved = this.save({ ...candidate, status: 'active' });
    fs.rmSync(this.candidatePath(game), { force: true });
    return saved;
  }

  /**
   * One-click rollback: restores the newest valid backup revision as the active profile and discards the
   * profile it replaces. Returns the restored profile, or null when no backup exists.
   */
  rollback(game: GameId): UiProfile | null {
    for (const rev of this.listRevisions(game)) {
      const file = this.revisionPath(game, rev);
      const v = readJson(file);
      if (!isUiProfile(v)) {
        fs.rmSync(file, { force: true }); // corrupt backup is useless
        continue;
      }
      const restored: UiProfile = { ...v, status: 'active' };
      atomicWriteFile(this.profilePath(game), JSON.stringify(restored, null, 2));
      fs.rmSync(file, { force: true });
      return restored;
    }
    return null;
  }

  /** Back to the built-in rules. The profile is kept as a backup, so `rollback` can bring it back. */
  deactivate(game: GameId): UiProfile | null {
    const current = this.load(game);
    if (current) {
      atomicWriteFile(this.revisionPath(game, current.revision), JSON.stringify(current, null, 2));
    }
    fs.rmSync(this.profilePath(game), { force: true });
    this.pruneBackups(game);
    return current;
  }

  private pruneBackups(game: GameId): void {
    for (const rev of this.listRevisions(game).slice(UI_PROFILE_MAX_BACKUPS)) {
      fs.rmSync(this.revisionPath(game, rev), { force: true });
    }
  }

  loadSamples(game: GameId): UiProfileSample[] {
    const v = readJson(this.samplesPath(game));
    return Array.isArray(v) ? (v as UiProfileSample[]) : [];
  }

  saveSamples(game: GameId, samples: UiProfileSample[]): void {
    atomicWriteFile(this.samplesPath(game), JSON.stringify(samples.slice(-UI_PROFILE_MAX_SAMPLES)));
  }

  /** Appends samples (replacing any with the same id) and keeps the newest UI_PROFILE_MAX_SAMPLES. */
  appendSamples(game: GameId, added: UiProfileSample[]): UiProfileSample[] {
    const merged = new Map<string, UiProfileSample>();
    for (const s of this.loadSamples(game)) merged.set(s.id, s);
    for (const s of added) {
      merged.delete(s.id);
      merged.set(s.id, s);
    }
    const all = [...merged.values()].slice(-UI_PROFILE_MAX_SAMPLES);
    this.saveSamples(game, all);
    return all;
  }

  /** Deletes one labelled sample. False when there is no sample with this id. */
  deleteSample(game: GameId, id: string): boolean {
    const all = this.loadSamples(game);
    const left = all.filter((s) => s?.id !== id);
    if (left.length === all.length) return false;
    this.saveSamples(game, left);
    return true;
  }
}
