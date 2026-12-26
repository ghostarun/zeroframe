// FPS Optimization AI Diagnostic Pack: real PC specs + saved FPS metrics + detected FPS-gain opportunities,
// rendered into a ready-to-paste prompt for ChatGPT / Claude / Gemini.
// The PowerShell spec probe is a single short query, cached, and NEVER spawned while a game is active.
import { execFile } from 'node:child_process';
import os from 'node:os';

export type OpportunitySeverity = 'high' | 'medium' | 'low';

export interface FpsOpportunity {
  area: string;
  severity: OpportunitySeverity;
  finding: string;
  exploitIdea: string;
}

export interface PcSpecs {
  cpuModel: string | null;
  cpuCores: number | null;
  cpuThreads: number | null;
  totalRamGb: number | null;
  osName: string | null;
  osRelease: string | null;
  windowsBuild: string | null;
  windowsDisplayVersion: string | null;
  gpuName: string | null;
  gpuVramGb: number | null;
  gpuDriverVersion: string | null;
  displayRefreshHz: number | null;
  /** e.g. "2560x1440" from the primary GPU's current mode. */
  displayResolution: string | null;
  powerPlan: string | null;
  hagsEnabled: boolean | null;
  gameModeEnabled: boolean | null;
  /** 'probed' | 'cached' | 'deferred_game_active' | 'unavailable' */
  probeState: 'probed' | 'cached' | 'deferred_game_active' | 'unavailable';
  probeError: string | null;
}

export interface FpsSessionLike {
  id: string;
  game: string;
  source: string;
  recOnAvgFps: number;
  recOffAvgFps: number | null;
  low1PctFps: number;
  deltaPct: number | null;
  obsRenderLagPct: number;
  sampleCount: number;
  durationSec: number;
  createdAt: string;
}

export interface SessionRef {
  id: string;
  avgFps: number;
  low1PctFps: number;
  createdAt: string;
  source: string;
}

export interface GameFpsMetrics {
  game: string;
  sessionCount: number;
  avgFps: number;
  avgLow1PctFps: number;
  lowToAvgRatio: number;
  /** Sessions whose 1% low fell below 60% of their average — i.e. sessions with noticeable frame-time spikes. */
  frameTimeSpikeSessions: number;
  /** Mean FPS drop while recording vs. not recording, when an A/B sample exists. */
  avgRecordingDeltaPct: number | null;
  avgObsRenderLagPct: number;
  totalSampledSec: number;
  bestSession: SessionRef | null;
  worstSession: SessionRef | null;
}

export interface FpsAiPack {
  schema: 'zeroframe.fps-ai-pack/v1';
  generatedAt: string;
  specs: PcSpecs;
  metrics: {
    totalSessions: number;
    games: GameFpsMetrics[];
    definitions: Record<string, string>;
  };
  opportunities: FpsOpportunity[];
}

export interface SpecProbeResult {
  gpuName?: string | null;
  gpuVramBytes?: number | null;
  gpuDriverVersion?: string | null;
  refreshHz?: number | null;
  resW?: number | null;
  resH?: number | null;
  powerPlan?: string | null;
  hwSchMode?: number | null;
  autoGameModeEnabled?: number | null;
  currentBuild?: string | null;
  ubr?: number | null;
  displayVersion?: string | null;
  productName?: string | null;
}

export interface FpsAiDiagnosticsHooks {
  platform?: string;
  /** Returns stdout of the probe script. Tests inject a fake; default spawns one short PowerShell process. */
  runSpecProbe?: () => Promise<string>;
  osInfo?: () => {
    cpus: Array<{ model: string }>;
    totalmem: number;
    type: string;
    release: string;
    physicalCores?: number | null;
  };
  isGameActive?: () => boolean;
  listFpsSessions: () => FpsSessionLike[];
  now?: () => Date;
  cacheTtlMs?: number;
}

const SPEC_PROBE_SCRIPT = [
  '$ErrorActionPreference="SilentlyContinue"',
  '$o=[ordered]@{}',
  '$g=Get-CimInstance Win32_VideoController | Where-Object { $_.Name -notmatch "Basic|Virtual|Remote|Parsec|Meta" } | Sort-Object AdapterRAM -Descending | Select-Object -First 1',
  'if(-not $g){$g=Get-CimInstance Win32_VideoController | Select-Object -First 1}',
  '$o.gpuName=$g.Name;$o.gpuDriverVersion=$g.DriverVersion;$o.refreshHz=$g.CurrentRefreshRate;$o.gpuVramBytes=$g.AdapterRAM;$o.resW=$g.CurrentHorizontalResolution;$o.resH=$g.CurrentVerticalResolution',
  '$cls=Get-ChildItem "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}" | Where-Object { $_.PSChildName -match "^\\d{4}$" }',
  'foreach($k in $cls){$p=Get-ItemProperty $k.PSPath;if($p.DriverDesc -eq $g.Name -and $p."HardwareInformation.qwMemorySize"){$o.gpuVramBytes=[int64]$p."HardwareInformation.qwMemorySize";break}}',
  '$pp=(powercfg /getactivescheme) -join " ";if($pp -match "\\((.+)\\)"){$o.powerPlan=$Matches[1]}else{$o.powerPlan=$pp}',
  '$o.hwSchMode=(Get-ItemProperty "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers").HwSchMode',
  '$o.autoGameModeEnabled=(Get-ItemProperty "HKCU:\\Software\\Microsoft\\GameBar").AutoGameModeEnabled',
  '$cv=Get-ItemProperty "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"',
  '$o.currentBuild=$cv.CurrentBuild;$o.ubr=$cv.UBR;$o.displayVersion=$cv.DisplayVersion;$o.productName=$cv.ProductName',
  '$o | ConvertTo-Json -Compress',
].join(';');

function defaultRunSpecProbe(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SPEC_PROBE_SCRIPT],
      { windowsHide: true, timeout: 12_000, maxBuffer: 512 * 1024 },
      (err, stdout) => {
        if (err && !stdout) {
          reject(err);
          return;
        }
        resolve(String(stdout ?? ''));
      },
    );
  });
}

function round(n: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function numOrNull(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

export function parseSpecProbe(stdout: string): SpecProbeResult {
  const text = stdout.trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('spec probe returned no JSON');
  const raw = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  return {
    gpuName: strOrNull(raw.gpuName),
    gpuVramBytes: numOrNull(raw.gpuVramBytes),
    gpuDriverVersion: strOrNull(raw.gpuDriverVersion),
    refreshHz: numOrNull(raw.refreshHz),
    resW: numOrNull(raw.resW),
    resH: numOrNull(raw.resH),
    powerPlan: strOrNull(raw.powerPlan),
    hwSchMode: numOrNull(raw.hwSchMode),
    autoGameModeEnabled: numOrNull(raw.autoGameModeEnabled),
    currentBuild: strOrNull(raw.currentBuild) ?? (numOrNull(raw.currentBuild) !== null ? String(raw.currentBuild) : null),
    ubr: numOrNull(raw.ubr),
    displayVersion: strOrNull(raw.displayVersion),
    productName: strOrNull(raw.productName),
  };
}

export function summarizeFpsSessions(sessions: FpsSessionLike[]): GameFpsMetrics[] {
  const byGame = new Map<string, FpsSessionLike[]>();
  for (const s of sessions) {
    if (!Number.isFinite(s.recOnAvgFps) || s.recOnAvgFps <= 0) continue;
    const list = byGame.get(s.game) ?? [];
    list.push(s);
    byGame.set(s.game, list);
  }
  const toRef = (s: FpsSessionLike): SessionRef => ({
    id: s.id,
    avgFps: s.recOnAvgFps,
    low1PctFps: s.low1PctFps,
    createdAt: s.createdAt,
    source: s.source,
  });
  const out: GameFpsMetrics[] = [];
  for (const [game, list] of byGame) {
    const avgFps = list.reduce((a, s) => a + s.recOnAvgFps, 0) / list.length;
    const avgLow = list.reduce((a, s) => a + s.low1PctFps, 0) / list.length;
    // A session stores (recording - not recording) / not recording: negative when recording costs FPS. Here a loss is positive.
    const deltas = list.map((s) => s.deltaPct).filter((d): d is number => d !== null && Number.isFinite(d)).map((d) => -d);
    const sorted = [...list].sort((a, b) => a.recOnAvgFps - b.recOnAvgFps);
    out.push({
      game,
      sessionCount: list.length,
      avgFps: round(avgFps),
      avgLow1PctFps: round(avgLow),
      lowToAvgRatio: round(avgFps > 0 ? avgLow / avgFps : 0, 3),
      frameTimeSpikeSessions: list.filter((s) => s.recOnAvgFps > 0 && s.low1PctFps / s.recOnAvgFps < 0.6).length,
      avgRecordingDeltaPct: deltas.length ? round(deltas.reduce((a, d) => a + d, 0) / deltas.length, 2) : null,
      avgObsRenderLagPct: round(list.reduce((a, s) => a + (s.obsRenderLagPct || 0), 0) / list.length, 3),
      totalSampledSec: round(list.reduce((a, s) => a + (s.durationSec || 0), 0)),
      bestSession: toRef(sorted[sorted.length - 1]),
      worstSession: toRef(sorted[0]),
    });
  }
  return out.sort((a, b) => b.sessionCount - a.sessionCount || a.game.localeCompare(b.game));
}

export function detectFpsOpportunities(specs: PcSpecs, games: GameFpsMetrics[]): FpsOpportunity[] {
  const ops: FpsOpportunity[] = [];

  if (specs.powerPlan && !/high performance|ultimate performance|bitsum|gaming/i.test(specs.powerPlan)) {
    ops.push({
      area: 'Windows power plan',
      severity: 'medium',
      finding: `Active power plan is "${specs.powerPlan}", not High/Ultimate Performance.`,
      exploitIdea:
        'Switch to High Performance (or Ultimate Performance via `powercfg -duplicatescheme e9a42b02-d5df-448d-aa00-03f14749eb61`) and set minimum processor state to 100% while gaming; re-measure 1% lows.',
    });
  }

  for (const g of games) {
    if (g.lowToAvgRatio > 0 && g.lowToAvgRatio < 0.65) {
      ops.push({
        area: `1% lows / frame pacing (${g.game})`,
        severity: g.lowToAvgRatio < 0.5 ? 'high' : 'medium',
        finding: `1% low is only ${Math.round(g.lowToAvgRatio * 100)}% of average FPS (${g.avgLow1PctFps} vs ${g.avgFps}); ${g.frameTimeSpikeSessions}/${g.sessionCount} sessions showed frame-time spikes.`,
        exploitIdea:
          'Likely CPU/RAM-latency or thermal limited: enable XMP/EXPO, check CPU temps/clock throttling under load, close background overlays, cap FPS just below the limit (or use Reflex/Anti-Lag), and consider a CPU curve-optimizer/undervolt for sustained boost.',
      });
    }
    if (g.avgRecordingDeltaPct !== null && g.avgRecordingDeltaPct > 6) {
      ops.push({
        area: `Recording overhead (${g.game})`,
        severity: g.avgRecordingDeltaPct > 12 ? 'high' : 'medium',
        finding: `Recording costs ~${g.avgRecordingDeltaPct}% FPS on average.`,
        exploitIdea:
          'A/B test OBS Game Capture (hook) vs Windows Graphics Capture (WGC); use the GPU hardware encoder (NVENC/AMF/QSV) with a lighter preset, record at native resolution without scaling, and keep OBS on "Above Normal" priority only if lag appears.',
      });
    } else if (g.avgObsRenderLagPct > 1) {
      ops.push({
        area: `OBS render lag (${g.game})`,
        severity: 'medium',
        finding: `OBS reported ~${g.avgObsRenderLagPct}% frames missed due to rendering lag.`,
        exploitIdea:
          'GPU is saturated: cap game FPS a few frames under the limit to leave GPU headroom for the compositor/encoder, or test WGC vs capture hook.',
      });
    }
    if (specs.displayRefreshHz && specs.displayRefreshHz > 0 && g.avgFps < specs.displayRefreshHz * 0.9) {
      ops.push({
        area: `GPU headroom vs refresh rate (${g.game})`,
        severity: g.avgFps < specs.displayRefreshHz * 0.7 ? 'high' : 'medium',
        finding: `Average ${g.avgFps} FPS is below the ${specs.displayRefreshHz} Hz display refresh.`,
        exploitIdea:
          'Lower the heaviest settings (shadows, volumetrics, reflections), enable DLSS/FSR/XeSS, and test a safe GPU undervolt + memory overclock (MSI Afterburner curve) to raise sustained clocks without extra heat.',
      });
    }
  }

  if (specs.hagsEnabled !== null) {
    ops.push({
      area: 'Hardware-accelerated GPU scheduling (HAGS)',
      severity: 'low',
      finding: `HAGS is currently ${specs.hagsEnabled ? 'ON' : 'OFF'}.`,
      exploitIdea: `Test with HAGS ${specs.hagsEnabled ? 'OFF' : 'ON'} (Settings → Display → Graphics → Default graphics settings, reboot required) and compare 1% lows across 2–3 identical sessions; keep whichever is better (required ON for DLSS Frame Generation).`,
    });
  }

  if (specs.gameModeEnabled === false) {
    ops.push({
      area: 'Windows Game Mode',
      severity: 'low',
      finding: 'Windows Game Mode is OFF.',
      exploitIdea: 'Turn Game Mode ON so Windows deprioritizes background work and Windows Update while a game is focused.',
    });
  }

  if (specs.totalRamGb !== null && specs.totalRamGb < 15) {
    ops.push({
      area: 'System memory',
      severity: 'medium',
      finding: `Only ${specs.totalRamGb} GB RAM detected.`,
      exploitIdea: 'Upgrade to 16–32 GB dual-channel and enable XMP/EXPO; close browsers/launchers while gaming.',
    });
  }

  if (specs.gpuName && !ops.some((o) => o.area.startsWith('GPU headroom'))) {
    ops.push({
      area: 'GPU undervolt / overclock headroom',
      severity: 'low',
      finding: `${specs.gpuName}${specs.gpuDriverVersion ? ` on driver ${specs.gpuDriverVersion}` : ''} — no frequency/voltage tuning data recorded yet.`,
      exploitIdea:
        'Try a conservative undervolt (same clock at lower voltage) for cooler, steadier boost, then a small memory overclock; stability-test each step and roll back on any artifact or crash.',
    });
  }

  if (games.length === 0) {
    ops.push({
      area: 'Baseline data',
      severity: 'low',
      finding: 'No saved FPS sessions yet.',
      exploitIdea: 'Record 2–3 FPS Guard samples per game (recording ON and OFF) so changes can be measured against a baseline.',
    });
  }

  const rank: Record<OpportunitySeverity, number> = { high: 0, medium: 1, low: 2 };
  return ops.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

export class FpsAiDiagnosticsService {
  private cache: { at: number; probe: SpecProbeResult } | null = null;
  private inflight: Promise<SpecProbeResult> | null = null;
  private readonly ttlMs: number;

  constructor(private readonly hooks: FpsAiDiagnosticsHooks) {
    this.ttlMs = hooks.cacheTtlMs ?? 10 * 60_000;
  }

  private now(): Date {
    return this.hooks.now ? this.hooks.now() : new Date();
  }

  private baseSpecs(): PcSpecs {
    const info = this.hooks.osInfo
      ? this.hooks.osInfo()
      : { cpus: os.cpus(), totalmem: os.totalmem(), type: os.type(), release: os.release(), physicalCores: null };
    const threads = info.cpus.length || null;
    return {
      cpuModel: info.cpus[0]?.model?.trim() || null,
      cpuCores: info.physicalCores ?? null,
      cpuThreads: threads,
      totalRamGb: info.totalmem > 0 ? round(info.totalmem / 1024 ** 3, 1) : null,
      osName: info.type || null,
      osRelease: info.release || null,
      windowsBuild: null,
      windowsDisplayVersion: null,
      gpuName: null,
      gpuVramGb: null,
      gpuDriverVersion: null,
      displayRefreshHz: null,
      displayResolution: null,
      powerPlan: null,
      hagsEnabled: null,
      gameModeEnabled: null,
      probeState: 'unavailable',
      probeError: null,
    };
  }

  private async probe(force: boolean): Promise<{ probe: SpecProbeResult | null; state: PcSpecs['probeState']; error: string | null }> {
    const platform = this.hooks.platform ?? process.platform;
    const fresh = this.cache && this.now().getTime() - this.cache.at < this.ttlMs;
    if (this.cache && fresh && !force) return { probe: this.cache.probe, state: 'cached', error: null };
    if (this.hooks.isGameActive?.()) {
      // Never spawn PowerShell while the user is in a game; serve stale cache if we have one.
      return this.cache
        ? { probe: this.cache.probe, state: 'cached', error: null }
        : { probe: null, state: 'deferred_game_active', error: 'Spec probe deferred while a game is running.' };
    }
    if (platform !== 'win32' && !this.hooks.runSpecProbe) {
      return { probe: null, state: 'unavailable', error: `Spec probe requires Windows (platform '${platform}').` };
    }
    try {
      if (!this.inflight) {
        const run = this.hooks.runSpecProbe ?? defaultRunSpecProbe;
        this.inflight = run().then(parseSpecProbe);
      }
      const probe = await this.inflight;
      this.cache = { at: this.now().getTime(), probe };
      return { probe, state: 'probed', error: null };
    } catch (err) {
      return { probe: this.cache?.probe ?? null, state: this.cache ? 'cached' : 'unavailable', error: err instanceof Error ? err.message : String(err) };
    } finally {
      this.inflight = null;
    }
  }

  async collectSpecs(opts: { refresh?: boolean } = {}): Promise<PcSpecs> {
    const specs = this.baseSpecs();
    const { probe, state, error } = await this.probe(Boolean(opts.refresh));
    specs.probeState = state;
    specs.probeError = error;
    if (probe) {
      specs.gpuName = probe.gpuName ?? null;
      specs.gpuVramGb = probe.gpuVramBytes && probe.gpuVramBytes > 0 ? round(probe.gpuVramBytes / 1024 ** 3, 1) : null;
      specs.gpuDriverVersion = probe.gpuDriverVersion ?? null;
      specs.displayRefreshHz = probe.refreshHz && probe.refreshHz > 1 ? probe.refreshHz : null;
      specs.displayResolution = probe.resW && probe.resH && probe.resW > 0 && probe.resH > 0 ? `${probe.resW}x${probe.resH}` : null;
      specs.powerPlan = probe.powerPlan ?? null;
      specs.hagsEnabled = probe.hwSchMode === 2 ? true : probe.hwSchMode === 1 ? false : null;
      // GameBar AutoGameModeEnabled absent => Windows default (ON)
      specs.gameModeEnabled =
        probe.autoGameModeEnabled === 0 ? false : probe.autoGameModeEnabled === 1 || probe.autoGameModeEnabled == null ? true : null;
      if (probe.currentBuild) specs.windowsBuild = probe.ubr != null ? `${probe.currentBuild}.${probe.ubr}` : probe.currentBuild;
      specs.windowsDisplayVersion = probe.displayVersion ?? null;
      if (probe.productName) specs.osName = probe.productName;
    }
    return specs;
  }

  async buildPack(opts: { refresh?: boolean } = {}): Promise<FpsAiPack> {
    const specs = await this.collectSpecs(opts);
    let sessions: FpsSessionLike[] = [];
    try {
      sessions = this.hooks.listFpsSessions();
    } catch {
      sessions = [];
    }
    const games = summarizeFpsSessions(sessions);
    return {
      schema: 'zeroframe.fps-ai-pack/v1',
      generatedAt: this.now().toISOString(),
      specs,
      metrics: {
        totalSessions: games.reduce((a, g) => a + g.sessionCount, 0),
        games,
        definitions: {
          avgFps: 'Mean of per-session average FPS (recording ON).',
          avgLow1PctFps: 'Mean of per-session 1% low FPS.',
          lowToAvgRatio: '1% low ÷ average FPS; below ~0.65 indicates stutter / frame-time spikes.',
          frameTimeSpikeSessions: 'Sessions whose 1% low fell below 60% of that session’s average FPS.',
          avgRecordingDeltaPct: 'Average FPS loss with recording ON vs OFF (only sessions with an A/B sample).',
        },
      },
      opportunities: detectFpsOpportunities(specs, games),
    };
  }
}

export function fpsAiPackFilename(pack: FpsAiPack, ext: 'md' | 'json'): string {
  const stamp = pack.generatedAt.replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  return `zeroframe-fps-ai-pack-${stamp}.${ext}`;
}

const show = (v: unknown, suffix = ''): string => (v === null || v === undefined || v === '' ? 'unknown' : `${v}${suffix}`);

export function buildFpsAiPromptMarkdown(pack: FpsAiPack): string {
  const s = pack.specs;
  const lines: string[] = [];
  lines.push('# FPS Optimization Request — ZeroFrame Diagnostic Pack');
  lines.push('');
  lines.push(
    'You are an expert PC performance tuner. Using ONLY the real hardware data and measured FPS metrics below, give me a safe, step-by-step plan to raise my average FPS and especially my 1% lows. Ask before assuming anything listed as "unknown".',
  );
  lines.push('');
  lines.push(`_Generated ${pack.generatedAt} by ZeroFrame (schema ${pack.schema})._`);
  lines.push('');
  lines.push('## 1. My PC specs');
  lines.push('');
  lines.push('| Component | Value |');
  lines.push('| --- | --- |');
  lines.push(`| CPU | ${show(s.cpuModel)} (${show(s.cpuCores)} cores / ${show(s.cpuThreads)} threads) |`);
  lines.push(`| RAM | ${show(s.totalRamGb, ' GB')} |`);
  lines.push(`| GPU | ${show(s.gpuName)} (${show(s.gpuVramGb, ' GB VRAM')}) |`);
  lines.push(`| GPU driver | ${show(s.gpuDriverVersion)} |`);
  lines.push(`| OS | ${show(s.osName)} ${s.windowsDisplayVersion ?? ''} build ${show(s.windowsBuild ?? s.osRelease)} |`);
  lines.push(`| Display refresh | ${show(s.displayRefreshHz, ' Hz')} |`);
  lines.push(`| Display resolution | ${show(s.displayResolution)} |`);
  lines.push(`| Power plan | ${show(s.powerPlan)} |`);
  lines.push(`| HAGS | ${s.hagsEnabled === null ? 'unknown' : s.hagsEnabled ? 'ON' : 'OFF'} |`);
  lines.push(`| Game Mode | ${s.gameModeEnabled === null ? 'unknown' : s.gameModeEnabled ? 'ON' : 'OFF'} |`);
  lines.push('');
  lines.push('## 2. My saved FPS metrics');
  lines.push('');
  if (pack.metrics.games.length === 0) {
    lines.push('No FPS sessions recorded yet — tell me what baseline measurements to take first.');
  } else {
    lines.push('| Game | Sessions | Avg FPS | Avg 1% low | 1%-low/avg | Spike sessions | Rec. FPS cost | Best (avg/1%) | Worst (avg/1%) |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const g of pack.metrics.games) {
      lines.push(
        `| ${g.game} | ${g.sessionCount} | ${g.avgFps} | ${g.avgLow1PctFps} | ${g.lowToAvgRatio} | ${g.frameTimeSpikeSessions} | ${g.avgRecordingDeltaPct === null ? 'n/a' : `${g.avgRecordingDeltaPct}%`} | ${g.bestSession ? `${g.bestSession.avgFps}/${g.bestSession.low1PctFps}` : 'n/a'} | ${g.worstSession ? `${g.worstSession.avgFps}/${g.worstSession.low1PctFps}` : 'n/a'} |`,
      );
    }
    lines.push('');
    lines.push('Definitions:');
    for (const [k, v] of Object.entries(pack.metrics.definitions)) lines.push(`- \`${k}\`: ${v}`);
  }
  lines.push('');
  lines.push('## 3. Detected FPS-gain opportunities');
  lines.push('');
  if (pack.opportunities.length === 0) {
    lines.push('None detected automatically.');
  } else {
    pack.opportunities.forEach((o, i) => {
      lines.push(`${i + 1}. **[${o.severity.toUpperCase()}] ${o.area}** — ${o.finding}`);
      lines.push(`   - Idea: ${o.exploitIdea}`);
    });
  }
  lines.push('');
  lines.push('## 4. What I want back');
  lines.push('');
  lines.push('Return a prioritized plan (biggest expected gain first) with these sections:');
  lines.push('1. **Windows** — power plan, Game Mode, HAGS, background apps, overlays, Windows settings for my exact build.');
  lines.push('2. **GPU driver & control panel** — driver version advice and per-setting values for my GPU.');
  lines.push('3. **BIOS / XMP-EXPO / RAM** — exact BIOS options to check for my CPU platform, with what to look for.');
  lines.push('4. **CPU & GPU undervolt / overclock** — conservative starting values, step sizes, the tool to use, and how to stability-test each step.');
  lines.push('5. **Per-game settings** — for each game above, the in-game settings to change and the FPS cap / latency settings to use.');
  lines.push('6. **Recording** — how to cut the recording FPS cost (capture method, encoder, preset).');
  lines.push('');
  lines.push('Rules for your answer:');
  lines.push('- Safety first: never suggest voltages above stock, flag anything that can void warranty, and give a rollback step for every change.');
  lines.push('- Change ONE thing at a time and tell me exactly what to re-measure (avg FPS and 1% low) after each step.');
  lines.push('- Give an expected gain range per step, and say "not applicable" instead of guessing when my data does not support a step.');
  lines.push('- Use numbered, copy-pasteable steps (menu paths, commands, values).');
  lines.push('');
  return lines.join('\n');
}
