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
  | 'match_reconnecting'
  | 'match_resumed'
  | 'map_detected'
  | 'mode_detected'
  | 'agent_detected';

export interface ValorantLogEvent {
  kind: ValorantLogEventKind;
  /** Display map name (e.g. `Bind`), resolved from Riot codenames (e.g. `Duality`). */
  mapName: string | null;
  /** Raw Riot internal codename / path segment that produced `mapName`, if any. */
  mapCodename: string | null;
  /** Display game mode (e.g. `Competitive`, `Spike Rush`). */
  gameMode: string | null;
  /** Display agent name (e.g. `Waylay`), resolved from Riot codenames (e.g. `Terra`). */
  agentName: string | null;
  /** Raw Riot internal agent codename from local-player controller log lines, if any. */
  agentCodename: string | null;
  line: string;
  /** True for the synthetic match_started emitted by tail reconstruction when the watcher starts mid-match. */
  catchUp?: boolean;
  /** v9.0.0: synthetic match_ended because VALORANT was restarted (new log file) while a match was open. */
  logRotated?: boolean;
}

/** Riot internal agent codenames → display agent name. Keys are lowercase. */
export const VALORANT_AGENT_CODENAMES: Readonly<Record<string, string>> = Object.freeze({
  clay: 'Raze',
  pandemic: 'Viper',
  wraith: 'Omen',
  hunter: 'Sova',
  thorne: 'Sage',
  phoenix: 'Phoenix',
  wushu: 'Jett',
  gumshoe: 'Cypher',
  sarge: 'Brimstone',
  breach: 'Breach',
  vampire: 'Reyna',
  killjoy: 'Killjoy',
  guide: 'Skye',
  stealth: 'Yoru',
  rift: 'Astra',
  grenadier: 'KAY/O',
  deadeye: 'Chamber',
  sprinter: 'Neon',
  bountyhunter: 'Fade',
  mage: 'Harbor',
  aggrobot: 'Gekko',
  cable: 'Deadlock',
  sequoia: 'Iso',
  smonk: 'Clove',
  nox: 'Vyse',
  cashew: 'Tejo',
  terra: 'Waylay',
  pine: 'Veto',
  paprika: 'Hush',
});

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
  plummet: 'Plummet',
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

/** Menu / boot / lobby map tokens that are never a playable map (must not become mapName). */
const NON_MAP_TOKENS = new Set([
  'menu',
  'mainmenu',
  'mainmenuv2',
  'init',
  'boot',
  'startup',
  'characterselect',
  'characterselectpersistentlevel',
  'transition',
  'transitionmap',
  'persistentlevel',
  'entry',
  'empty',
]);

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
/** Leaving a match, or its loading screen when the match was cancelled before the first round. */
const FLOW_END_RE =
  /\bLogGameFlowStateManager\b.*\bTransitioning\s+from\s+(?:InGame|TransitionToInGame)\s+to\s+(?!(?:TransitionTo)?InGame\b)(\w+)/;
/**
 * v8.7.0: `InGame → TransitionToInGame` is a network timeout / reconnect (the client re-enters the SAME match and
 * logs `TransitionToInGame → InGame` shortly after). It must never end the match / stop recording.
 */
const FLOW_RECONNECT_RE =
  /\bLogGameFlowStateManager\b.*\bTransitioning\s+from\s+InGame\s+to\s+TransitionToInGame\b/;
/** Any `Transitioning from X to Y` — used by tail reconstruction to learn the latest flow state. */
const FLOW_ANY_RE = /\bLogGameFlowStateManager\b.*\bTransitioning\s+from\s+\w+\s+to\s+(\w+)/;
const MAP_LOAD_MODEL_RE = /\[Map\s+Name:\s*([A-Za-z0-9_]+)\s*\|\s*Changed:\s*(TRUE|FALSE)\]/i;
const AGENT_RESET_MAP_RE = /\b(?:MainMenuV2|CharacterSelect(?:PersistentLevel)?)\b/i;
/**
 * Verified Riot local-player controller lines (never teammate asset paths `/Game/Characters/...`).
 */
const AGENT_CURRENT_CHAR_RE =
  /\bLog(?:Shooter|Base)PlayerController\b.*\bCurrent character:\s*Default__([A-Za-z0-9_]+)_PC_C\b/;
const AGENT_POSSESSION_RE =
  /\bLogPlayerController\b.*\bAcknowledgePossession\('([A-Za-z0-9_]+)_PC_C_\d+'\)/;
/** UE asset paths (e.g. `/Game/UI/InGame/HUD/Ceremonies/EndOfGame.EndOfGame_C`) must never trigger lifecycle events. */
const ASSET_PATH_RE = /\/Game\/[^\s"'()]*/g;

function detectAgent(line: string): { agentName: string | null; agentCodename: string } | null {
  const m = AGENT_CURRENT_CHAR_RE.exec(line) ?? AGENT_POSSESSION_RE.exec(line);
  if (!m) return null;
  const codename = m[1]!;
  const key = codename.toLowerCase();
  if (!key || key === 'none' || key === 'defaultpawn') return null;
  return { agentName: VALORANT_AGENT_CODENAMES[key] ?? null, agentCodename: codename };
}

function isAgentResetLine(line: string): boolean {
  const modelMatch = MAP_LOAD_MODEL_RE.exec(line);
  if (modelMatch && AGENT_RESET_MAP_RE.test(modelMatch[1]!)) return true;
  return MAP_LOAD_RE.test(line) && AGENT_RESET_MAP_RE.test(line);
}

function resolveMapToken(token: string): { mapName: string; codename: string } | null {
  const key = token.trim().toLowerCase();
  const hit = VALORANT_MAP_CODENAMES[key];
  return hit ? { mapName: hit, codename: token } : null;
}

/**
 * v8.7.0: a codename that is a real (playable) map token but unknown to `VALORANT_MAP_CODENAMES` — i.e. a brand-new
 * Riot map. It is returned verbatim as `mapName` so a new season map is never dropped (and never inherits the previous
 * map, e.g. `The Range`). Menu / boot / agent-select tokens are never maps.
 */
function resolveMapTokenOrRaw(token: string): { mapName: string; codename: string } | null {
  const known = resolveMapToken(token);
  if (known) return known;
  const raw = token.trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(raw)) return null;
  if (NON_MAP_TOKENS.has(raw.toLowerCase())) return null;
  return { mapName: raw, codename: raw };
}

function detectMap(line: string): { mapName: string; codename: string } | null {
  // 0. Real `LogMapLoadModel: Update: [Map Name: <Codename> | Changed: …]`
  const modelMatch = MAP_LOAD_MODEL_RE.exec(line);
  if (modelMatch) return resolveMapTokenOrRaw(modelMatch[1]!);
  // 1. Riot asset path `/Game/Maps/<Codename>/<Codename>` (`/Game/Maps/Poveglia/Range` → The Range)
  const pathMatch = MAP_PATH_RE.exec(line);
  if (pathMatch) {
    const leaf = pathMatch[2] ? resolveMapToken(pathMatch[2]) : null;
    const folder = resolveMapToken(pathMatch[1]!);
    if (leaf) return leaf;
    if (folder) return folder;
    // Unknown folder: only an actual map-load line (LoadMap / Browse:) may introduce a new raw codename, never a
    // streaming/asset line that merely references `/Game/Maps/<SharedFolder>/…`.
    if (MAP_LOAD_RE.test(line)) {
      const raw = resolveMapTokenOrRaw(pathMatch[1]!);
      if (raw) return raw;
    }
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

/** What players write to each other. "Match ended?" in the chat must never stop a recording. */
const CHAT_LINE_RE = /\bLog\w*(?:Chat|Whisper)\w*:/i;

/** Pure parser for a single `ShooterGame.log` line. Returns null when the line carries no metadata. */
export function parseValorantLogLine(line: string): ValorantLogEvent | null {
  if (typeof line !== 'string') return null;
  const text = line.replace(/[\r\n]+$/, '');
  if (!text.trim() || CHAT_LINE_RE.test(text)) return null;

  const map = detectMap(text);
  const gameMode = detectMode(text);
  const agent = detectAgent(text);
  const mapName = map?.mapName ?? null;
  const mapCodename = map?.codename ?? null;
  const agentName = agent?.agentName ?? null;
  const agentCodename = agent?.agentCodename ?? null;

  const lifecycleText = text.replace(ASSET_PATH_RE, ' ');
  const modelMatch = MAP_LOAD_MODEL_RE.exec(text);

  let kind: ValorantLogEventKind | null = null;
  if (FLOW_RECONNECT_RE.test(text)) kind = 'match_reconnecting';
  else if (FLOW_END_RE.test(text)) kind = 'match_ended';
  else if (FLOW_START_RE.test(text)) kind = 'match_started';
  else if (modelMatch) {
    if (!map) return null; // menus / agent select (MainMenuV2, CharacterSelectPersistentLevel, Init)
    kind = modelMatch[2]!.toUpperCase() === 'TRUE' ? 'map_loaded' : 'map_detected';
  } else if (/\bLogGameFlowStateManager\b/.test(text)) return null; // other flow chatter (menus, pregame)
  else if (MATCH_END_RE.test(lifecycleText)) kind = 'match_ended';
  else if (MATCH_START_RE.test(lifecycleText)) kind = 'match_started';
  else if (agent) kind = 'agent_detected';
  else if (map && MAP_LOAD_RE.test(text)) kind = 'map_loaded';
  else if (map) kind = 'map_detected';
  else if (gameMode) kind = 'mode_detected';

  if (!kind) return null;
  return { kind, mapName, mapCodename, gameMode, agentName, agentCodename, line: text };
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
  /**
   * v8.7.0: when `start()` finds the log already `InGame` (ZeroFrame launched / switched to Full Match mid-match),
   * reconstruct map / mode / agent from the log tail and emit a catch-up `match_started` (default true).
   * Only applies with `startAtEnd` (a from-byte-0 read already sees everything).
   */
  emitCatchUpOnStart?: boolean;
  /** Initial tail window (bytes) for reconstruction (default 256 KiB); widened up to 16 MiB if no flow state is in it. */
  catchUpTailBytes?: number;
  /**
   * Catch-up is skipped when the log was last written longer ago than this (default 5 min): a live VALORANT client
   * writes continuously, so an old file is a stale previous session, not a match in progress.
   */
  catchUpMaxAgeMs?: number;
  /**
   * v8.7.0: `match_reconnecting` / `match_resumed` are emitted on the separate `flow` channel by default, because
   * legacy `ControllerContext.handleValorantLogEvent` treats every unknown `event` kind as `match_ended`. Set true
   * once the consumer understands them.
   */
  reconnectOnEventChannel?: boolean;
}

export interface ValorantLogState {
  mapName: string | null;
  mapCodename: string | null;
  gameMode: string | null;
  agentName: string | null;
  agentCodename: string | null;
  inMatch: boolean;
  /** v8.7.0: true between `InGame → TransitionToInGame` and the next `→ InGame` (same match, OBS must keep recording). */
  reconnecting: boolean;
  lastEventAt: string | null;
  lastMatchStartedAt: string | null;
  lastMatchEndedAt: string | null;
  /** v9.0.0: latest `LogGameFlowStateManager` state (`MainMenu`, `Pregame`, `InGame`, …), null until one is seen. */
  flow: string | null;
}

/** v9.0.0: can the log still be trusted as the match signal? Drives the fail-safe recording. */
export interface ValorantLogHealth {
  running: boolean;
  /** When this watcher was started (epoch ms). */
  startedAtMs: number | null;
  fileExists: boolean;
  /** Last time the file grew (epoch ms). */
  lastGrowthAtMs: number | null;
  /** True once a game-flow line was understood since the watcher started. */
  flowSeen: boolean;
  /** When the last game-flow line was read (epoch ms). */
  flowAtMs: number | null;
  lastError: string | null;
}

const CATCH_UP_DEFAULT_TAIL_BYTES = 256 * 1024;
const CATCH_UP_MAX_TAIL_BYTES = 16 * 1024 * 1024;

function emptyState(): ValorantLogState {
  return {
    mapName: null,
    mapCodename: null,
    gameMode: null,
    agentName: null,
    agentCodename: null,
    inMatch: false,
    reconnecting: false,
    lastEventAt: null,
    lastMatchStartedAt: null,
    lastMatchEndedAt: null,
    flow: null,
  };
}

function clearMatchContext(state: ValorantLogState): void {
  state.mapName = null;
  state.mapCodename = null;
  state.gameMode = null;
  state.agentName = null;
  state.agentCodename = null;
}

function applyEventToState(state: ValorantLogState, ev: ValorantLogEvent): void {
  const now = new Date().toISOString();
  state.lastEventAt = now;
  if (ev.mapName) {
    state.mapName = ev.mapName;
    state.mapCodename = ev.mapCodename;
  }
  if (ev.gameMode) state.gameMode = ev.gameMode;
  if (ev.kind === 'agent_detected' || ev.agentCodename) {
    state.agentName = ev.agentName;
    state.agentCodename = ev.agentCodename;
  }
  if (ev.kind === 'match_started') {
    state.inMatch = true;
    state.reconnecting = false;
    state.lastMatchStartedAt = now;
  } else if (ev.kind === 'match_reconnecting') {
    state.reconnecting = true;
  } else if (ev.kind === 'match_resumed') {
    state.inMatch = true;
    state.reconnecting = false;
  } else if (ev.kind === 'match_ended') {
    state.inMatch = false;
    state.reconnecting = false;
    state.lastMatchEndedAt = now;
    clearMatchContext(state);
  }
}

/**
 * Stateful single-line step shared by live polling and tail reconstruction. Mutates `state` and returns the event
 * (or null). Handles what the pure parser cannot:
 *  - a fresh `Changed: TRUE` map load (or a menu / agent-select load) drops all previous map / mode / agent state so a
 *    stale `The Range` (or previous match) never leaks into the next match — except while reconnecting, where the
 *    reload belongs to the SAME match;
 *  - `TransitionToInGame → InGame` right after `InGame → TransitionToInGame` is `match_resumed`, not a second start;
 *  - a reconnect that falls through to a menu state ends the match (the parser only ends on `InGame → X`);
 *  - `Match Ended` is logged about 6 s before the client leaves the match. VICTORY / DEFEAT and the MVP screen are
 *    shown in those seconds, so while the flow still says `InGame` only the flow line ends the match.
 */
function stepLine(state: ValorantLogState, line: string): ValorantLogEvent | null {
  const flowMatch = FLOW_ANY_RE.exec(line);
  if (flowMatch) state.flow = flowMatch[1]!;
  const modelMatch = MAP_LOAD_MODEL_RE.exec(line);
  if (modelMatch && modelMatch[2]!.toUpperCase() === 'TRUE') {
    const isMenu = NON_MAP_TOKENS.has(modelMatch[1]!.toLowerCase());
    if (isMenu || !state.reconnecting) clearMatchContext(state);
  } else if (isAgentResetLine(line) && !state.reconnecting) {
    state.agentName = null;
    state.agentCodename = null;
  }

  let ev = parseValorantLogLine(line);
  if (ev?.kind === 'match_ended' && state.flow === 'InGame') ev = null;
  if (ev?.kind === 'match_started' && state.reconnecting && state.inMatch) {
    ev = { ...ev, kind: 'match_resumed' };
  }
  if (!ev && state.reconnecting) {
    const flow = FLOW_ANY_RE.exec(line);
    if (flow && flow[1] !== 'InGame' && flow[1] !== 'TransitionToInGame') {
      ev = {
        kind: 'match_ended',
        mapName: null,
        mapCodename: null,
        gameMode: null,
        agentName: null,
        agentCodename: null,
        line: line.replace(/[\r\n]+$/, ''),
      };
    }
  }
  if (!ev) return null;
  if (ev.kind === 'match_ended') {
    // Carry the finished match's metadata on the event itself: state is cleared right after.
    ev = {
      ...ev,
      mapName: ev.mapName ?? state.mapName,
      mapCodename: ev.mapCodename ?? state.mapCodename,
      gameMode: ev.gameMode ?? state.gameMode,
      agentName: ev.agentName ?? state.agentName,
      agentCodename: ev.agentCodename ?? state.agentCodename,
    };
  }
  applyEventToState(state, ev);
  return ev;
}

/**
 * Lightweight read-only tailer. Emits `event` (ValorantLogEvent) per parsed line and `error` on I/O failures
 * other than a missing file (missing file = game not installed/running; silently idle).
 * `match_reconnecting` / `match_resumed` go to the `flow` channel unless `reconnectOnEventChannel` is set.
 */
export class ValorantLogWatcher extends EventEmitter {
  readonly logPath: string;
  private readonly pollIntervalMs: number;
  private readonly startAtEnd: boolean;
  private readonly maxReadBytes: number;
  private readonly emitCatchUpOnStart: boolean;
  private readonly catchUpTailBytes: number;
  private readonly catchUpMaxAgeMs: number;
  private readonly reconnectOnEventChannel: boolean;
  private offset: number | null = null;
  private partial = '';
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private catchUpPending = false;
  private initialPoll: Promise<unknown> = Promise.resolve();
  private state: ValorantLogState = emptyState();
  private fileId: string | null = null;
  private startedAtMs: number | null = null;
  private fileExists = false;
  private lastGrowthAtMs: number | null = null;
  private flowAtMs: number | null = null;
  private lastError: string | null = null;
  /** Bumped by stop(): a poll that was already reading the file must not write into the next run. */
  private runSeq = 0;

  constructor(opts: ValorantLogWatcherOptions = {}) {
    super();
    this.logPath = opts.logPath ?? getDefaultValorantLogPath();
    this.pollIntervalMs = Math.max(250, opts.pollIntervalMs ?? 2000);
    this.startAtEnd = opts.startAtEnd ?? true;
    this.maxReadBytes = Math.max(4096, opts.maxReadBytes ?? 1024 * 1024);
    this.emitCatchUpOnStart = opts.emitCatchUpOnStart ?? true;
    this.catchUpTailBytes = Math.max(4096, opts.catchUpTailBytes ?? CATCH_UP_DEFAULT_TAIL_BYTES);
    this.catchUpMaxAgeMs = Math.max(0, opts.catchUpMaxAgeMs ?? 5 * 60_000);
    this.reconnectOnEventChannel = opts.reconnectOnEventChannel ?? false;
  }

  getState(): ValorantLogState {
    return { ...this.state };
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  /** True from agent select until the match is over: nothing may take the capture away from VALORANT then. */
  isMatchOrPregame(): boolean {
    if (this.state.inMatch) return this.state.mapName !== 'The Range';
    return /^(?:TransitionTo)?(?:Pregame|InGame)$/i.test(this.state.flow ?? '');
  }

  getHealth(): ValorantLogHealth {
    return {
      running: this.timer !== null,
      startedAtMs: this.startedAtMs,
      fileExists: this.fileExists,
      lastGrowthAtMs: this.lastGrowthAtMs,
      flowSeen: this.state.flow !== null,
      flowAtMs: this.flowAtMs,
      lastError: this.lastError,
    };
  }

  /** Resolves once the poll kicked off by `start()` (including catch-up reconstruction) has finished. */
  async waitForInitialPoll(): Promise<void> {
    await this.initialPoll;
  }

  start(): void {
    if (this.timer) {
      // Already running (e.g. mode switched to Full Match mid-game): re-sync from the tail unless a match is tracked.
      if (this.emitCatchUpOnStart && this.startAtEnd && !this.state.inMatch) {
        this.catchUpPending = true;
        this.initialPoll = this.poll().catch(() => []);
      }
      return;
    }
    this.catchUpPending = this.emitCatchUpOnStart && this.startAtEnd && this.offset === null;
    this.startedAtMs = Date.now();
    this.timer = setInterval(() => {
      void this.poll().catch(() => {});
    }, this.pollIntervalMs);
    this.timer.unref?.();
    this.initialPoll = this.poll().catch(() => []);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // v9.0.0: forget everything. VALORANT rewrites the log at every launch, so an offset and an "in match" flag kept
    // from the last session made the next one start reading in the middle of nowhere, or never start a match again.
    this.runSeq += 1;
    this.offset = null;
    this.partial = '';
    this.fileId = null;
    this.startedAtMs = null;
    this.fileExists = false;
    this.lastGrowthAtMs = null;
    this.flowAtMs = null;
    this.lastError = null;
    this.catchUpPending = false;
    this.state = emptyState();
  }

  /** Reads any newly appended bytes and returns the parsed events (also emitted as `event` / `flow`). */
  async poll(): Promise<ValorantLogEvent[]> {
    if (this.polling) return [];
    this.polling = true;
    const run = this.runSeq;
    try {
      let size: number;
      let mtimeMs = Date.now();
      let fileId: string | null = null;
      try {
        // Exact file numbers: rounded ones make two files that were created one after the other look the same.
        const st = await fs.promises.stat(this.logPath, { bigint: true });
        size = Number(st.size);
        mtimeMs = Number(st.mtimeMs);
        fileId = st.ino ? String(st.ino) : null;
      } catch (err) {
        this.fileExists = false;
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.emit('error', err);
        }
        return [];
      }
      if (run !== this.runSeq) return [];
      this.fileExists = true;
      const replaced = this.fileId !== null && fileId !== null && fileId !== this.fileId;
      if (fileId !== null) this.fileId = fileId;

      if (this.catchUpPending) {
        this.catchUpPending = false;
        const fresh = Date.now() - mtimeMs <= this.catchUpMaxAgeMs;
        let caught: ValorantLogEvent[] = [];
        try {
          if (fresh) caught = await this.catchUpFromTail(size, run);
        } catch (err) {
          // Blocked for a moment: a match that runs right now must not be missed because of that.
          if (run !== this.runSeq) return [];
          this.catchUpPending = true;
          this.lastError = err instanceof Error ? err.message : String(err);
          this.emit('error', err);
          return [];
        }
        if (run !== this.runSeq) return [];
        this.lastError = null;
        if (fresh) this.lastGrowthAtMs = Date.now();
        this.offset = size;
        this.partial = fresh ? this.partial : '';
        return caught;
      }

      if (this.offset === null) {
        this.offset = this.startAtEnd ? size : 0;
        this.partial = '';
      } else if (size < this.offset || replaced) {
        // Log was truncated/rotated (VALORANT rewrites ShooterGame.log on every launch). The new file can already be
        // longer than our old position, so the file identity counts too, not only the size.
        this.offset = 0;
        this.partial = '';
        // A new log needs its time until the first state shows up, whatever the old one did.
        this.startedAtMs = Date.now();
        this.flowAtMs = null;
        const interrupted = this.state.inMatch ? this.closeInterruptedMatch() : null;
        this.state = emptyState();
        if (interrupted) {
          this.emitEvent(interrupted);
          return [interrupted, ...(await this.readAppended(size, run))];
        }
      }
      return await this.readAppended(size, run);
    } finally {
      this.polling = false;
    }
  }

  /** VALORANT was restarted in the middle of a match: that match can never log its own end any more. */
  private closeInterruptedMatch(): ValorantLogEvent {
    return {
      kind: 'match_ended',
      mapName: this.state.mapName,
      mapCodename: this.state.mapCodename,
      gameMode: this.state.gameMode,
      agentName: this.state.agentName,
      agentCodename: this.state.agentCodename,
      line: '[log rotated] VALORANT was restarted during the match',
      logRotated: true,
    };
  }

  private async readAppended(size: number, run: number): Promise<ValorantLogEvent[]> {
    const from = this.offset ?? 0;
    if (size === from) {
      this.lastError = null;
      return [];
    }
    this.lastGrowthAtMs = Date.now();

    const toRead = Math.min(this.maxReadBytes, size - from);
    const buf = Buffer.alloc(toRead);
    let bytesRead = 0;
    try {
      const fh = await fs.promises.open(this.logPath, 'r');
      try {
        bytesRead = (await fh.read(buf, 0, toRead, from)).bytesRead;
      } finally {
        await fh.close();
      }
    } catch (err) {
      // Blocked by an antivirus or permissions: the next poll retries, and getHealth() shows the log is unusable.
      if (run === this.runSeq) this.lastError = err instanceof Error ? err.message : String(err);
      this.emit('error', err);
      return [];
    }
    if (run !== this.runSeq) return [];
    this.lastError = null;
    this.offset = from + bytesRead;

    const chunk = this.partial + buf.subarray(0, bytesRead).toString('utf8');
    const lines = chunk.split(/\r?\n/);
    this.partial = lines.pop() ?? '';

    const events: ValorantLogEvent[] = [];
    for (const line of lines) {
      if (FLOW_ANY_RE.test(line)) this.flowAtMs = Date.now();
      const ev = stepLine(this.state, line);
      if (!ev) continue;
      events.push(ev);
      this.emitEvent(ev);
    }
    return events;
  }

  private emitEvent(ev: ValorantLogEvent): void {
    if (!this.reconnectOnEventChannel && (ev.kind === 'match_reconnecting' || ev.kind === 'match_resumed')) {
      this.emit('flow', ev);
      return;
    }
    this.emit('event', ev);
  }

  /** Reads `[start, size)` read-only and returns the complete lines + trailing partial line. */
  private async readTail(size: number, windowBytes: number): Promise<{ lines: string[]; partial: string; whole: boolean }> {
    const start = Math.max(0, size - windowBytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    const fh = await fs.promises.open(this.logPath, 'r');
    let bytesRead = 0;
    try {
      bytesRead = (await fh.read(buf, 0, len, start)).bytesRead;
    } finally {
      await fh.close();
    }
    const lines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
    const partial = lines.pop() ?? '';
    if (start > 0) lines.shift(); // first line is cut mid-way
    return { lines, partial, whole: start === 0 };
  }

  /**
   * v8.7.0: reconstruct the live state from the log tail so a mid-match launch / switch to Full Match still records.
   * Strictly read-only. Replays the tail through the same stateful stepper into a scratch state, widening the window
   * (256 KiB → 16 MiB) while no flow state — or, when InGame, no map — has been seen. Emits one catch-up
   * `match_started` when the reconstructed flow state is `InGame` on a non-Range map.
   */
  private async catchUpFromTail(size: number, run: number): Promise<ValorantLogEvent[]> {
    this.partial = '';
    if (size === 0) return [];
    let windowBytes = this.catchUpTailBytes;
    let scratch = emptyState();
    let lastInGameLine = '';
    for (;;) {
      const tail = await this.readTail(size, windowBytes);
      if (run !== this.runSeq) return [];
      scratch = emptyState();
      lastInGameLine = '';
      let sawFlow = false;
      for (const line of tail.lines) {
        if (FLOW_ANY_RE.test(line)) sawFlow = true;
        const ev = stepLine(scratch, line);
        if (ev?.kind === 'match_started' || ev?.kind === 'match_resumed') lastInGameLine = ev.line;
      }
      this.partial = tail.partial;
      const resolved = sawFlow && (!scratch.inMatch || scratch.mapName !== null);
      if (resolved || tail.whole || windowBytes >= CATCH_UP_MAX_TAIL_BYTES) break;
      windowBytes = Math.min(CATCH_UP_MAX_TAIL_BYTES, windowBytes * 4);
    }

    // Adopt whatever was reconstructed (lobby / agent-select context also carries into the next match_started).
    this.state = scratch;
    this.flowAtMs = scratch.flow === null ? null : Date.now();
    if (!scratch.inMatch) return [];

    const now = new Date().toISOString();
    this.state.lastMatchStartedAt = now;
    this.state.lastEventAt = now;
    // Practice range is not a match; an unknown map could be the Range, and a live InGame log always contains its map
    // load (the file is rewritten at launch), so an InGame tail without one is not trusted. State is still tracked and a
    // later map_loaded starts recording through the normal path.
    if (!scratch.mapName || scratch.mapName === 'The Range') return [];
    const ev: ValorantLogEvent = {
      kind: 'match_started',
      mapName: scratch.mapName,
      mapCodename: scratch.mapCodename,
      gameMode: scratch.gameMode,
      agentName: scratch.agentName,
      agentCodename: scratch.agentCodename,
      line: lastInGameLine ? `[catch-up] ${lastInGameLine}` : '[catch-up] InGame (reconstructed from log tail)',
      catchUp: true,
    };
    this.emitEvent(ev);
    return [ev];
  }
}