/** Settings, Recording: when, what, how big, and the recorder behind it (OBS). */
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { LivePreviewPanel } from '../../components/LivePreviewPanel';
import { GAME_THEMES } from '../../games/gameThemes';
import type { CaptureMode, FpsOptimizerReport, GameId } from '../../types';
import { CAPTURE_MODE_NAMES } from '../../utils/captureModes';
import { encoderName } from '../../utils/encoderNames';
import { gameName } from '../lib';
import { Btn, Check, GameLogo, Pop, Row, Seg, Select, SwitchRow } from '../ui';
import { Cols, Panel, S, State } from './parts';
import type { GroupProps, Patch } from './types';

type Quality = GroupProps['qualityPreset'];

const MODE_HELP: Record<CaptureMode, string> = {
  full_match: 'Every match becomes its own recording. It starts and stops by itself.',
  session_continuous: 'One recording from game start to game exit, menus and queue included. Use it when your game language is not supported.',
  competitive_replay: 'Whole matches are not recorded. The clip key saves the last moments.',
};
const MODES: CaptureMode[] = ['full_match', 'session_continuous', 'competitive_replay'];

const SKIP_PHASES: Array<{ key: 'skipMenus' | 'skipQueue' | 'skipPractice'; label: string; hint: string }> = [
  { key: 'skipMenus', label: 'Menus and lobby', hint: 'Main menu, hero select lobby, screens after a match' },
  { key: 'skipQueue', label: 'Queue', hint: 'While the game looks for a match' },
  { key: 'skipPractice', label: 'Practice and The Range', hint: 'Practice Range, The Range, training and bots' },
];

const RESOLUTIONS: ReadonlyArray<readonly [value: string, label: string]> = [
  ['3840x2160', '3840 × 2160 (4K)'],
  ['5120x1440', '5120 × 1440 (32:9)'],
  ['3440x1440', '3440 × 1440 (21:9)'],
  ['2560x1440', '2560 × 1440'],
  ['2560x1080', '2560 × 1080 (21:9)'],
  ['1920x1080', '1920 × 1080'],
  ['1280x720', '1280 × 720'],
];

const QUALITY: ReadonlyArray<readonly [Quality, string, string]> = [
  ['ultra_light_0fps', 'Ultra-Light', 'Fastest encoder, always 60 fps, no OBS preview. Meant for saved clips. Choosing it stops a running recording.'],
  ['compact', 'Compact', 'Smallest files. Used from the next recording on.'],
  ['balanced', 'Balanced', 'Good picture, normal files. Used from the next recording on.'],
  ['high', 'High', 'Best picture, files about twice as big. Used from the next recording on.'],
];

/** Mirrors controller/src/capture/recordingSize.ts (1080p60 anchors scaled by pixels^0.9 × fps^0.75). */
const SIZE_BASE_KBPS = { compact: 4000, balanced: 6500, high: 12000, ultra_light_0fps: 8000 } as const;
export function estimateRecordingSize(width: number, height: number, fps: number, preset: Quality): { mbPerMin: number; gbPerHour: number } {
  const kbps = Math.min(
    150000,
    Math.round((SIZE_BASE_KBPS[preset] * Math.pow(Math.max(1, width * height) / (1920 * 1080), 0.9) * Math.pow(Math.max(1, fps) / 60, 0.75)) / 100) * 100,
  );
  const mbPerMin = ((kbps / 1000) * 60) / 8;
  return { mbPerMin, gbPerHour: (mbPerMin * 60) / 1000 };
}

/** The encoder set in the ZeroFrame profile in OBS, as the PC check read it; null when unknown. */
function encoderInUse(optimizer: FpsOptimizerReport | null | undefined): string | null {
  return encoderName(optimizer?.items.find((i) => i.id === 'obs_gpu_encoder')?.currentValue.split(' · ')[0] ?? '');
}

const GAMES = [
  { id: 'overwatch2', process: 'overwatch', how: 'OBS records the picture directly from the game.' },
  { id: 'valorant', process: 'valorant-win64-shipping', how: 'Windows hands the picture of the game window to OBS. Nothing touches the game itself.' },
  { id: 'the_finals', process: 'discovery', how: 'Windows hands the picture of the game window to OBS. Nothing touches the game itself.' },
] as const;

function useRecordingFormat(p: GroupProps) {
  const [format, setFormat] = useState<'mkv' | 'mp4'>(p.settings?.recordingFormat ?? 'mkv');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let gone = false;
    api.getRecordingFormat().then((r) => !gone && setFormat(r.format)).catch(() => {});
    return () => {
      gone = true;
    };
  }, []);
  const change = async (next: 'mkv' | 'mp4') => {
    if (next === format || busy) return;
    const before = format;
    setFormat(next);
    setBusy(true);
    try {
      const r = await api.setRecordingFormat(next);
      const label = next === 'mkv' ? 'MKV' : 'MP4';
      p.onToast?.(r.appliedToObs ? `New recordings are saved as ${label}.` : `Saved: ${label}. ${r.note ?? 'OBS gets it when it is connected.'}`, 'mint');
    } catch (err) {
      setFormat(before);
      p.onToast?.(err instanceof Error ? err.message : 'The file type could not be changed.', 'accent');
    } finally {
      setBusy(false);
    }
  };
  return { format, busy, change };
}

function WhenToRecord(p: GroupProps) {
  const { settings } = p;
  const mode: CaptureMode = settings?.mode ?? p.status?.backend?.mode ?? 'full_match';
  const md = p.matchDetector ?? p.status?.matchDetector ?? null;
  const live = Boolean(md?.enabled);
  const watch = Boolean(settings?.gameWatcherEnabled ?? true);
  const failSafe = settings?.failSafeRecording ?? true;
  const autoTrim = settings?.autoTrimMatches ?? true;
  const preMatch = settings?.includePreMatch ?? true;
  const skipDm = settings?.skipDeathmatch ?? false;
  const save = (patch: Patch, message: string) => void p.onUpdateCaptureRules?.(patch, message);
  const off = !settings;
  return (
    <Panel title="When to record">
      <S id="mode">
        <Row tall label="What to record" hint={MODE_HELP[mode]}>
          <Seg label="What to record" value={mode} options={MODES.map((m) => [m, CAPTURE_MODE_NAMES[m]] as const)} onChange={p.onModeChange} />
        </Row>
      </S>
      <S id="watch">
        <SwitchRow label="Notice when a game starts" hint={watch ? 'Gets the recording ready as soon as a supported game opens' : 'Off: no game is noticed, so no match is recorded by itself'} on={watch} disabled={off} onChange={p.onToggleGameWatcher} />
      </S>
      <S id="live">
        <SwitchRow label="Record live matches only" hint="Sees on the screen when a match starts and ends, and records only that" on={live} disabled={!md} onChange={p.onToggleMatchDetector} />
      </S>
      <S id="skip">
        <Row tall label="Leave out" hint={live ? 'VALORANT Team Deathmatch is always recorded.' : 'Switch on “Record live matches only” to use these.'}>
          <span className="row wrap se-checks">
            {SKIP_PHASES.map((s) => {
              const skipped = settings?.[s.key] ?? true;
              return (
                <Check key={s.key} on={skipped} title={s.hint} disabled={!live || off} onChange={(on) => save({ [s.key]: on } as Patch, on ? `${s.label} will now be left out` : `${s.label} will now be recorded`)}>
                  {s.label}
                </Check>
              );
            })}
            <Check on={skipDm} title="VALORANT only" disabled={!live || off} onChange={(on) => save({ skipDeathmatch: on }, on ? 'Deathmatch will now be left out' : 'Deathmatch will now be recorded')}>VALORANT Deathmatch</Check>
          </span>
        </Row>
      </S>
      <S id="premap">
        <SwitchRow label="Record map vote and hero bans" on={preMatch} disabled={!live || off} onChange={(on) => save({ includePreMatch: on }, on ? 'The map vote and hero bans are recorded too' : 'Recording now starts with the match itself')} />
      </S>
      <S id="trim">
        <SwitchRow label="Cut menus off finished matches" hint="The uncut video stays in Kept originals, under Storage" on={autoTrim} disabled={off} onChange={(on) => save({ autoTrimMatches: on }, on ? 'Menus are cut off finished matches' : 'Matches are kept uncut')} />
      </S>
      <S id="failsafe">
        <SwitchRow label="Record anyway when detection fails" hint="Then the whole session is recorded, and ZeroFrame tells you why" on={failSafe} disabled={off} onChange={(on) => save({ failSafeRecording: on }, on ? 'Safety recording is on' : 'Safety recording is off')} />
      </S>
    </Panel>
  );
}

function Games(p: GroupProps) {
  const backend = p.status?.backend;
  const active: GameId = backend?.game ?? 'overwatch2';
  const recording = Boolean(backend?.recordingActive);
  const process = p.status?.gameWatcher?.activeProcess ?? null;
  const watch = Boolean(p.settings?.gameWatcherEnabled ?? true);
  return (
    <Panel title="Your games and apps" right={<span className="dim">{p.engineLost ? '' : process ? `Running now: ${process.replace(/\.exe$/i, '')}` : watch ? 'No game running' : 'Games are not noticed'}</span>}>
      <S id="games">
        {GAMES.map((g) => {
          const on = g.id === active;
          const runs = Boolean(process?.toLowerCase().includes(g.process));
          return (
            <div className="st" key={g.id}>
              <span className="row"><GameLogo game={g.id} name={gameName(g.id)} /><span title={g.how}>{gameName(g.id)}<small>{GAME_THEMES[g.id].captureBadge}{runs ? ', running now' : ''}</small></span></span>
              <Btn
                size="sm"
                disabled={recording || on}
                title={recording ? 'A recording is running. Stop it before you change the scene.' : on ? `OBS already uses the ${gameName(g.id)} scene.` : `Switch OBS to the ${gameName(g.id)} scene now. ZeroFrame also does this by itself when the game starts.`}
                onClick={() => p.onSwitchGameProfile(g.id)}
              >
                {on ? 'Scene in use' : 'Use this scene'}
              </Btn>
            </div>
          );
        })}
      </S>
      <S id="anyapp">
        <Row
          label="Any other app or screen"
          hint={backend?.captureMethod === 'desktop_duplication' ? <span className="ac">The whole screen is being recorded. ZeroFrame does not switch between games until it stops.</span> : 'You choose what is recorded, and you start and stop it'}
        >
          <Btn size="sm" onClick={() => p.onAnyApp?.()}>Choose</Btn>
        </Row>
      </S>
    </Panel>
  );
}

function Video(p: GroupProps) {
  const { outputWidth: w, outputHeight: h, fps } = p.videoSettings;
  const now = `${w}x${h}`;
  const est = estimateRecordingSize(w, h, fps, p.qualityPreset);
  const encoder = encoderInUse(p.optimizer);
  const format = useRecordingFormat(p);
  const heavy = w >= 3840 && fps >= 120;
  return (
    <Panel title="Video" right={encoder && <span className="dim" title="Read from the ZeroFrame profile in OBS at the last PC check.">Records with {encoder}</span>}>
      <S id="size">
        <Row label="Picture size and frame rate" hint={heavy ? '4K at 120 fps or more is heavy work for the graphics card and the drive' : undefined}>
          <Select
            label="Picture size"
            value={now}
            // Only the size changes: the quality stays what it is.
            onChange={(v) => { const [nw, nh] = v.split('x').map(Number); p.onVideoChange(nw!, nh!, fps); }}
            options={[...(RESOLUTIONS.some(([v]) => v === now) ? [] : [[now, now.replace('x', ' × ')] as const]), ...RESOLUTIONS]}
          />
          <Select label="Pictures per second" value={String(fps)} onChange={(v) => p.onVideoChange(w, h, Number(v))} options={[...new Set([144, 120, 90, 60, 30, fps])].sort((a, b) => b - a).map((f) => [String(f), `${f} fps`] as const)} />
        </Row>
      </S>
      <S id="quality">
        <Row tall label="Quality" hint={QUALITY.find(([q]) => q === p.qualityPreset)?.[2]}>
          <Seg label="Quality" value={p.qualityPreset} options={QUALITY.map(([q, t, hint]) => [q, <span key={q} title={hint}>{t}</span>] as const)} onChange={(q) => p.onVideoChange(w, h, q === 'ultra_light_0fps' ? 60 : fps, q)} />
          <span data-testid="approx-file-size" className="dim">About {est.mbPerMin.toFixed(0)} MB a minute, {est.gbPerHour.toFixed(1)} GB an hour</span>
        </Row>
      </S>
      <S id="format">
        <Row label="File type" hint={format.format === 'mkv' ? 'MKV survives a crash or a power cut' : 'MP4 plays and uploads almost anywhere right away'}>
          <Seg label="File type" value={format.format} disabled={format.busy} options={[['mkv', 'MKV'], ['mp4', 'MP4']] as const} onChange={(v) => void format.change(v)} />
        </Row>
      </S>
    </Panel>
  );
}

/** One line with its state for the list behind "Details". */
const Fact = ({ name, ok, text }: { name: string; ok: boolean | null; text: string }) => (
  <><dt><i className={`led ${ok === null ? '' : ok ? 'ok' : 'bad'}`} />{name}</dt><dd>{text}</dd></>
);

function ObsPassword(p: GroupProps & { busy: string | null; run: (key: string, work: () => Promise<void> | void) => void }) {
  const [draft, setDraft] = useState('');
  const connect = () => p.run('connect', async () => {
    if (draft.trim()) {
      await p.onSaveObsPassword?.(draft.trim());
      setDraft('');
    }
    await p.onReconnectObs();
  });
  return (
    <>
      <p className="dim">In OBS open <b>Tools, WebSocket Server Settings</b>, tick <b>Enable WebSocket server</b> and press <b>OK</b>. ZeroFrame reads the password by itself.</p>
      <div className="row" style={{ padding: '.4rem 0' }}>
        <input type="password" className="se-field" aria-label="OBS password" autoComplete="off" placeholder={p.settings?.obsWsPasswordSet ? 'Password saved' : 'Password from OBS (only if needed)'} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && connect()} />
        <Btn size="sm" kind="primary" disabled={p.busy !== null} onClick={connect}>{p.busy === 'connect' ? 'Connecting…' : 'Connect'}</Btn>
      </div>
    </>
  );
}

function Recorder(p: GroupProps) {
  const [busy, setBusy] = useState<string | null>(null);
  const run = (key: string, work: () => Promise<void> | void) => {
    setBusy(key);
    void Promise.resolve(work()).finally(() => setBusy(null));
  };
  const pf = p.preflight ?? null;
  const backend = p.status?.backend;
  const connected = !p.engineLost && Boolean(backend?.connected ?? pf?.obsWebsocket.connected);
  const installed = Boolean(pf?.obsInstalled);
  const running = Boolean(pf?.obsProcessRunning || pf?.obsWebsocket.connected || connected);
  const scenes = Boolean(pf?.obsScenes.allInstalled);
  const headline = p.status?.headline ?? null;
  const problem = headline?.tone === 'problem';
  // Never "ready" while the recorder names a problem.
  const ready = p.engineLost
    ? 'ZeroFrame does not answer right now.'
    : ((problem ? headline.text : null) ?? (!pf ? 'Checking your setup…' : pf.readinessProblem ?? (pf.overallReady ? 'All set. Start your game and play.' : 'The setup is not finished yet.')));
  const allOk = !p.engineLost && Boolean(pf?.overallReady) && !problem;
  const method = backend?.connected ? (backend.captureMethod === 'wgc' ? 'Records the game window' : backend.captureMethod === 'desktop_duplication' ? 'Records the whole screen' : 'Records the game') : null;
  const plan = p.optimizer?.obsEncoderPlan;
  return (
    <Panel
      title="Recorder"
      right={
        <Pop
          label="Recorder details"
          width="31rem"
          className="se-pop"
          button={(open, toggle) => <Btn size="sm" aria-expanded={open} onClick={toggle}>Details</Btn>}
        >
          {() => (
            <>
              <dl className="se-facts">
                <Fact name="OBS" ok={connected} text={connected ? 'Connected' : p.setup?.obsLastError || pf?.obsWebsocket.lastError || 'Not connected'} />
                <Fact name="Video tools" ok={pf ? pf.ffmpeg.installed : p.setup ? Boolean(p.setup.ffmpegPath) : null} text={!pf && !p.setup ? 'Not checked' : (pf ? pf.ffmpeg.installed : p.setup?.ffmpegPath) ? 'Ready' : 'Missing'} />
                <Fact name="Reads the game screen" ok={pf?.windowsOcr.checked ? pf.windowsOcr.available : null} text={!pf?.windowsOcr.checked ? 'Not checked' : pf.windowsOcr.available ? 'Ready' : `Not working. ${pf.windowsOcr.fallbackNote}`} />
                <Fact name="VALORANT scene" ok={p.setup ? Boolean(p.setup.valorantSceneInstalled) : null} text={!p.setup ? 'Not checked' : p.setup.valorantSceneInstalled ? 'Installed' : 'Missing. Set up the scenes for your games again.'} />
                <Fact name="Your screen" ok={null} text={pf?.displayCheck.primaryResolution || 'Not known'} />
              </dl>
              {plan && <p className="dim">{plan.known ? <><b>{plan.gpuName}</b> records with {plan.encoderLabel}.</> : 'Your graphics card is checked when you set up the scenes.'}</p>}
              <div className="row wrap" style={{ paddingTop: '.4rem' }}>
                <Btn size="sm" icon="loop" onClick={() => p.onRefreshPreflight?.()}>Check again</Btn>
                <Btn size="sm" disabled={busy !== null} onClick={() => run('connect', p.onReconnectObs)}>Connect again</Btn>
              </div>
            </>
          )}
        </Pop>
      }
    >
      <S id="obs">
        <Row label={<State tone={p.engineLost || problem ? 'bad' : allOk ? 'ok' : pf ? 'on' : ''}>{ready}</State>} hint={connected ? (method ?? 'OBS is connected') : pf ? (running ? 'OBS is open, but not connected yet' : installed ? 'OBS is installed, but not open' : 'OBS Studio was not found on this PC') : undefined}>
          {pf && !installed && !running && <Btn size="sm" onClick={() => p.onOpenExternalUrl?.('https://obsproject.com/download')} icon="out">obsproject.com</Btn>}
          {pf && !installed && !running && p.onInstallObs && <Btn size="sm" kind="primary" disabled={busy !== null} onClick={() => run('install', p.onInstallObs!)}>{busy === 'install' ? 'Starting…' : 'Install OBS'}</Btn>}
          {installed && !running && p.onLaunchObs && <Btn size="sm" kind="primary" disabled={busy !== null} onClick={() => run('launch', p.onLaunchObs!)}>{busy === 'launch' ? 'Starting…' : 'Start OBS'}</Btn>}
          {connected && <Btn size="sm" disabled={busy !== null} onClick={() => run('connect', p.onReconnectObs)}>{busy === 'connect' ? 'Connecting…' : 'Connect again'}</Btn>}
        </Row>
      </S>
      {!connected && !p.engineLost && pf && <S id="obspass"><ObsPassword {...p} busy={busy} run={run} /></S>}
      <S id="autoobs">
        <SwitchRow label="Start OBS with ZeroFrame" on={Boolean(p.settings?.autoStartObs)} disabled={!p.settings || !p.onToggleAutoStartObs || busy !== null} onChange={(on) => run('auto', () => p.onToggleAutoStartObs?.(on))} />
      </S>
      <S id="scenes">
        <Row label="Scenes for your games" hint={pf ? (scenes ? 'Installed in OBS' : 'Not set up yet') : 'Not checked'}>
          <Btn size="sm" kind={pf && !scenes && connected ? 'primary' : undefined} disabled={busy !== null} title="Puts the ZeroFrame profile and the scenes for Overwatch 2, VALORANT and THE FINALS into OBS" onClick={() => run('scenes', p.onInstallObsProfile)}>{busy === 'scenes' ? 'Setting up…' : scenes ? 'Set up again' : 'Set up OBS'}</Btn>
        </Row>
      </S>
    </Panel>
  );
}

export function RecordingGroup(p: GroupProps) {
  const md = p.matchDetector ?? p.status?.matchDetector ?? null;
  return (
    <Cols
      panels={[
        [1, 1, <WhenToRecord key="when" {...p} />],
        [2, 2, <Video key="video" {...p} />],
        [2, 2, <Recorder key="obs" {...p} />],
        [2, 3, <LivePreviewPanel key="live" status={p.status} matchDetector={md} engineLost={p.engineLost} clipKey={p.channel === 'canary' ? '' : (p.settings?.hotkeyClip ?? 'F8')} onReveal={p.onReveal} />],
        [1, 1, <Games key="games" {...p} />],
      ]}
    />
  );
}
