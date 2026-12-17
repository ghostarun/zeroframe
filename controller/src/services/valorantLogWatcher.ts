/**
 * Zero-FPS VALORANT metadata source (v8.1.0).
 *
 * Reads `%LOCALAPPDATA%\VALORANT\Saved\Logs\ShooterGame.log` strictly read-only via `fs.stat` + `fs.open`
 * byte-offset reads. No process/memory hooks, no injection, no GPU work, no screen capture — Vanguard-safe.
 * Lines are parsed by the pure `parseValorantLogLine` into map / mode / lifecycle events.
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type ValorantLogEventKind =
  | 'map_loaded'
  | 'match_started'
  | 'match_ended'
  | 'map_detected'
  | 'mode_detected';

export interface ValorantLogEvent {
  kind: ValorantLogEventKind;
  /** Display map name (e.g. `Bind`), resolved from Riot codenames (e.g. `Duality`). */
  mapName: string | null;
  /** Raw Riot internal codename / path segment that produced `mapName`, if any. */
  mapCodename: string | null;
  /** Display game mode (e.g. `Competitive`, `Spike Rush`). */
  gameMode: string | null;
  line: string;
}

/** Riot internal map codenames (and display names) → display map name. Keys are lowercase. */
export const VALORANT_MAP_CODENAMES: Readonly<Record<string, string>> = Object.freeze({
  // Internal codenames
  duality: 'Bind',
  triad: 'Haven',
  bonsai: 'Split',
  port: 'Icebox',
  foxtrot: 'Breeze',
  canyon: 'Fracture',
  pitt: 'Pearl',
  jam: 'Lotus',
  juliett: 'Sunset',
  infinity: 'Abyss',
  rook: 'Corrode',
  ascent: 'Ascent',
  range: 'The Range',
  poveglia: 'The Range',
  // Display names
  bind: 'Bind',
  haven: 'Haven',
  split: 'Split',
  icebox: 'Icebox',
  breeze: 'Breeze',
  fracture: 'Fracture',
  pearl: 'Pearl',
  lotus: 'Lotus',
  sunset: 'Sunset',
  abyss: 'Abyss',
  corrode: 'Corrode',
  'the range': 'The Range',
});

/** Display names that are distinctive enough to match standalone inside a map-context line. */
const DISPLAY_MAP_NAMES = ['Ascent', 'Bind', 'Haven', 'Split', 'Icebox', 'Breeze', 'Fracture', 'Pearl', 'Lotus', 'Sunset', 'Abyss', 'Corrode'];

/** Queue / game-mode tokens → display mode. Order matters: Team Deathmatch before Deathmatch. */
const MODE_PATTERNS: Array<{ re: RegExp; mode: string }> = [
  { re: /\b(?:team[\s_-]*deathmatch|hurm)\b/i, mode: 'Team Deathmatch' },
  { re: /\b(?:spike[\s_-]*rush|quick[\s_-]*bomb)(?:GameMode)?\b/i, mode: 'Spike Rush' },
  { re: /\bswift[\s_-]*play\b/i, mode: 'Swiftplay' },
  { re: /\bpremier\b/i, mode: 'Premier' },
  { re: /\bcompetitive\b/i, mode: 'Competitive' },
  { re: /\bunrated\b/i, mode: 'Unrated' },
  { re: /\bdeathmatch(?:GameMode)?\b/i, mode: 'Deathmatch' },
];

const MAP_PATH_RE = /\/Game\/Maps\/([A-Za-z0-9_]+)(?:\/([A-Za-z0-9_]+))?/;
const MAP_KEY_RE = /\bMap(?:Name|Id|Url|Path)?\s*[:=]\s*["']?([^\s"',)]+)/i;
const MAP_CONTEXT_RE = /\b(?:LoadMap|Map|Travel|Browse)\b/i;
const MODE_CONTEXT_RE = /\b(?:queue(?:Id)?|game[\s_-]*mode|mode|GameModes?|playlist)\b/i;

const MATCH_START_RE =
  /\b(?:Match\s*Start(?:ed)?|MatchStart|Gameflow\s+state\s+changed.*\bInGame\b|Entering\s+(?:state\s+)?InProgress|Pregame\s*->\s*InGame|BeginPlay\s+.*ShooterGameState)\b/i;
const MATCH_END_RE =
  /\b(?:Match\s*End(?:ed)?|MatchEnd(?:ed)?|EndOfGame|Game\s*Ended|Gameflow\s+state\s+changed.*\b(?:PostGame|EndOfMatch)\b|Entering\s+(?:state\s+)?WaitingPostMatch)\b/i;
const MAP_LOAD_RE = /\b(?:LoadMap|Map\s*loaded|LoadMapComplete|Finished\s+loading\s+map|Browse:)/i;

/**
 * Real Riot lines (verified in ShooterGame.log, Dec 2026 client):
 *   `LogGameFlowStateManager: [PlatformTime: …] Transitioning from TransitionToInGame to InGame`   → match start
 *   `LogGameFlowStateManager: [PlatformTime: …] Transitioning from InGame to TransitionToMainMenu` → match end
 *   `LogMapLoadModel: Update: [Map Name: Juliett | Changed: TRUE] …`                              → map loaded
 * Each transition also logs `Current state …` / `Broadcasting state changed …` lines; only `Transitioning` is used
 * so every match yields exactly one start and one end event.
 */
const FLOW_START_RE = /\bLogGameFlowStateManager\b.*\bTransitioning\s+from\s+\w+\s+to\s+InGame\b/;
const FLOW_END_RE = /\bLogGameFlowStateManager\b.*\bTransitioning\s+from\s+InGame\s+to\s+\w+/;
const MAP_LOAD_MODEL_RE = /\[Map\s+Name:\s*([A-Za-z0-9_]+)\s*\|\s*Changed:\s*(TRUE|FALSE)\]/i;
/** UE asset paths (e.g. `/Game/UI/InGame/HUD/Ceremonies/EndOfGame.EndOfGame_C`) must never trigger lifecycle events. */
const ASSET_PATH_RE = /\/Game\/[^\s"'()]*/g;

function resolveMapToken(token: string): { mapName: string; codename: string } | null {
  const key = token.trim().toLowerCase();
  const hit = VALORANT_MAP_CODENAMES[key];
  return hit ? { mapName: hit, codename: token } : null;
}

function detectMap(line: string): { mapName: string; codename: string } | null {
  // 0. Real `LogMapLoadModel: Update: [Map Name: <Codename> | Changed: …]`
  const modelMatch = MAP_LOAD_MODEL_RE.exec(line);
  if (modelMatch) return resolveMapToken(modelMatch[1]!);
  // 1. Riot asset path `/Game/Maps/<Codename>/<Codename>` (`/Game/Maps/Poveglia/Range` → The Range)
  const pathMatch = MAP_PATH_RE.exec(line);
  if (pathMatch) {
    const leaf = pathMatch[2] ? resolveMapToken(pathMatch[2]) : null;
    const folder = resolveMapToken(pathMatch[1]!);
    if (leaf) return leaf;
    if (folder) return folder;
  }
  // 2. `MapName=Duality`, `Map: Ascent`, `MapId="/Game/Maps/..."` style key/value pairs
  const keyMatch = MAP_KEY_RE.exec(line);
  if (keyMatch) {
    const segs = keyMatch[1]!.split(/[/.\\]/).filter(Boolean);
    for (let i = segs.length - 1; i >= 0; i -= 1) {
      const hit = resolveMapToken(segs[i]!);
      if (hit) return hit;
    }
  }
  // 3. Display names, only on lines that are clearly about a map (avoid "split", "port" false positives)
  if (MAP_CONTEXT_RE.test(line)) {
    for (const name of DISPLAY_MAP_NAMES) {
      if (new RegExp(`\\b${name}\\b`).test(line)) return { mapName: name, codename: name };
    }
    if (/\bThe\s+Range\b/i.test(line)) return { mapName: 'The Range', codename: 'Range' };
  }
  return null;
}

function detectMode(line: string): string | null {
  const hasContext = MODE_CONTEXT_RE.test(line);
  for (const { re, mode } of MODE_PATTERNS) {
    if (!re.test(line)) continue;
    // Distinctive game-mode asset names are always trusted; bare words need a queue/mode context
    if (hasContext || /GameMode|QuickBomb|HURM|Swiftplay|SpikeRush/i.test(line)) return mode;
  }
  return null;
}

/** Pure parser for a single `ShooterGame.log` line. Returns null when the line carries no metadata. */
export function parseValorantLogLine(line: string): ValorantLogEvent | null {
  if (typeof line !== 'string') return null;
  const text = line.replace(/[\r\n]+$/, '');
  if (!text.trim()) return null;

  const map = detectMap(text);
  const gameMode = detectMode(text);
  const mapName = map?.mapName ?? null;
  const mapCodename = map?.codename ?? null;

  const lifecycleText = text.replace(ASSET_PATH_RE, ' ');
  const modelMatch = MAP_LOAD_MODEL_RE.exec(text);

  let kind: ValorantLogEventKind | null = null;
  if (FLOW_END_RE.test(text)) kind = 'match_ended';
  else if (FLOW_START_RE.test(text)) kind = 'match_started';
  else if (modelMatch) {
    if (!map) return null; // menus / agent select (MainMenuV2, CharacterSelectPersistentLevel, Init)
    kind = modelMatch[2]!.toUpperCase() === 'TRUE' ? 'map_loaded' : 'map_detected';
  } else if (/\bLogGameFlowStateManager\b/.test(text)) return null; // other flow chatter (menus, pregame)
  else if (MATCH_END_RE.test(lifecycleText)) kind = 'match_ended';
  else if (MATCH_START_RE.test(lifecycleText)) kind = 'match_started';
  else if (map && MAP_LOAD_RE.test(text)) kind = 'map_loaded';
  else if (map) kind = 'map_detected';
  else if (gameMode) kind = 'mode_detected';

  if (!kind) return null;
  return { kind, mapName, mapCodename, gameMode, line: text };
}

export function getDefaultValorantLogPath(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'VALORANT', 'Saved', 'Logs', 'ShooterGame.log');
}

export interface ValorantLogWatcherOptions {
  /** Injectable log path (tests). Defaults to `%LOCALAPPDATA%\VALORANT\Saved\Logs\ShooterGame.log`. */
  logPath?: string;
  /** Poll interval in ms (default 2000). */
  pollIntervalMs?: number;
  /** Skip existing content on first poll (default true) so a stale log from a previous session is ignored. */
  startAtEnd?: boolean;
  /** Max bytes read per poll (default 1 MiB) so a huge backlog can never spike CPU. */
  maxReadBytes?: number;
}

export interface ValorantLogState {
  mapName: string | null;
  mapCodename: string | null;
  gameMode: string | null;
  inMatch: boolean;
  lastEventAt: string | null;
  lastMatchStartedAt: string | null;
  lastMatchEndedAt: string | null;
}

/**
 * Lightweight read-only tailer. Emits `event` (ValorantLogEvent) per parsed line and `error` on I/O failures
 * other than a missing file (missing file = game not installed/running; silently idle).
 */
export class ValorantLogWatcher extends EventEmitter {
  readonly logPath: string;
  private readonly pollIntervalMs: number;
  private readonly startAtEnd: boolean;
  private readonly maxReadBytes: number;
  private offset: number | null = null;
  private partial = '';
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private state: ValorantLogState = {
    mapName: null,
    mapCodename: null,
    gameMode: null,
    inMatch: false,
    lastEventAt: null,
    lastMatchStartedAt: null,
    lastMatchEndedAt: null,
  };

  constructor(opts: ValorantLogWatcherOptions = {}) {
    super();
    this.logPath = opts.logPath ?? getDefaultValorantLogPath();
    this.pollIntervalMs = Math.max(250, opts.pollIntervalMs ?? 2000);
    this.startAtEnd = opts.startAtEnd ?? true;
    this.maxReadBytes = Math.max(4096, opts.maxReadBytes ?? 1024 * 1024);
  }

  getState(): ValorantLogState {
    return { ...this.state };
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.poll().catch(() => {});
    }, this.pollIntervalMs);
    this.timer.unref?.();
    void this.poll().catch(() => {});
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Reads any newly appended bytes and returns the parsed events (also emitted as `event`). */
  async poll(): Promise<ValorantLogEvent[]> {
    if (this.polling) return [];
    this.polling = true;
    try {
      let size: number;
      try {
        size = (await fs.promises.stat(this.logPath)).size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.emit('error', err);
        return [];
      }

      if (this.offset === null) {
        this.offset = this.startAtEnd ? size : 0;
        this.partial = '';
      } else if (size < this.offset) {
        // Log was truncated/rotated (VALORANT rewrites ShooterGame.log on every launch)
        this.offset = 0;
        this.partial = '';
      }
      if (size === this.offset) return [];

      const toRead = Math.min(this.maxReadBytes, size - this.offset);
      const buf = Buffer.alloc(toRead);
      const fh = await fs.promises.open(this.logPath, 'r');
      let bytesRead = 0;
      try {
        bytesRead = (await fh.read(buf, 0, toRead, this.offset)).bytesRead;
      } finally {
        await fh.close();
      }
      this.offset += bytesRead;

      const chunk = this.partial + buf.subarray(0, bytesRead).toString('utf8');
      const lines = chunk.split(/\r?\n/);
      this.partial = lines.pop() ?? '';

      const events: ValorantLogEvent[] = [];
      for (const line of lines) {
        const ev = parseValorantLogLine(line);
        if (!ev) continue;
        this.applyEvent(ev);
        events.push(ev);
        this.emit('event', ev);
      }
      return events;
    } finally {
      this.polling = false;
    }
  }

  private applyEvent(ev: ValorantLogEvent): void {
    const now = new Date().toISOString();
    this.state.lastEventAt = now;
    if (ev.mapName) {
      this.state.mapName = ev.mapName;
      this.state.mapCodename = ev.mapCodename;
    }
    if (ev.gameMode) this.state.gameMode = ev.gameMode;
    if (ev.kind === 'match_started') {
      this.state.inMatch = true;
      this.state.lastMatchStartedAt = now;
    } else if (ev.kind === 'match_ended') {
      this.state.inMatch = false;
      this.state.lastMatchEndedAt = now;
    }
  }
}
