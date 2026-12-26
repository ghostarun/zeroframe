/** Settings, Alerts: match found, the warning for being away, phone and Discord, sounds while you play. */
import { useState, type ReactNode } from 'react';
import { api } from '../../api';
import type { ZeroFrameSettings } from '../../types';
import { Btn, Row, Seg, Select, SwitchRow } from '../ui';
import { Cols, errorText, Panel, S, State, Sw } from './parts';
import type { GroupProps, Patch } from './types';

type FeedbackStyle = 'voice' | 'chimes' | 'off';
const LINKS = {
  iphone: 'https://apps.apple.com/app/ntfy/id1625396347',
  android: 'https://play.google.com/store/apps/details?id=io.heckel.ntfy',
  webhook: 'https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks',
  userId: 'https://support.discord.com/hc/en-us/articles/206346498-Where-can-I-find-my-User-Server-Message-ID',
};

type Test = { testing: string | null; test: (opts: Parameters<NonNullable<GroupProps['onTestQueueAlert']>>[0]) => Promise<void> };
type Part = GroupProps & Test & { settings: ZeroFrameSettings };

/** One way an alert reaches you. While it is not set up it says so and has no switch, so it never looks like it is on. */
function Channel(p: { id: string; name: string; ready: boolean; on: boolean; master: boolean; muted: boolean; onToggle: (on: boolean) => void }) {
  return (
    <S id={p.id}>
      <Row label={p.name} hint={p.ready && p.on && !p.master ? 'Waits until “Tell me when a match is found” is on' : p.ready && p.on && p.muted ? 'Muted for now' : undefined}>
        <span className="dim">{p.ready ? 'Set up' : 'Not set up'}</span>
        {p.ready && <Sw label={p.name} on={p.on} onChange={p.onToggle} />}
      </Row>
    </S>
  );
}

function Phone(p: Part) {
  const s = p.settings;
  const ready = Boolean(s.queueAlertNtfyUrlSet);
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [made, setMade] = useState<{ topic: string; url: string } | null>(null);
  const [change, setChange] = useState(false);
  const make = async () => {
    if (ready && !(await p.askConfirm({ title: 'Make a new address?', message: 'Your phone gets no more alerts until you type the new address into the ntfy app.', confirmLabel: 'Make a new address' }))) return;
    const created = await p.onGenerateNtfyTopic?.();
    if (created) setMade(created);
  };
  const save = async () => {
    const patch: Patch = {};
    if (url.trim()) patch.queueAlertNtfyUrl = url.trim();
    if (token.trim()) patch.queueAlertNtfyToken = token.trim();
    await p.onUpdateAlertSettings?.(patch);
    setUrl('');
    setToken('');
  };
  const clear = async () => {
    if (!(await p.askConfirm({ title: 'Remove the phone address?', message: 'ZeroFrame forgets the address, and no alert reaches your phone any more.', confirmLabel: 'Remove', danger: true }))) return;
    setMade(null);
    await p.onUpdateAlertSettings?.({ queueAlertNtfyUrl: '', queueAlertNtfyToken: '' });
  };
  const open = !ready || change || made;
  return (
    <Panel title="On your phone" right={ready && <Btn size="sm" aria-expanded={Boolean(open)} onClick={() => { setChange(!open); setMade(null); }}>{open ? 'Done' : 'Change'}</Btn>}>
      <Channel id="phone" name="Phone alerts" ready={ready} on={s.queueAlertNtfyEnabled ?? true} master={Boolean(s.queueAlertsEnabled)} muted={Boolean(p.alertsMuted)} onToggle={(on) => void p.onToggleAlertChannels?.({ ntfyEnabled: on })} />
      {!ready && !made && (
        <Steps links={<><Btn size="sm" onClick={() => p.onOpenExternalUrl?.(LINKS.iphone)}>iPhone app</Btn><Btn size="sm" onClick={() => p.onOpenExternalUrl?.(LINKS.android)}>Android app</Btn></>}>
          <li>Install the free app <b>ntfy</b> on your phone. It needs no account.</li>
          <li>Press <b>Make my private address</b> here.</li>
          <li>In the app tap <b>+</b> and type that address in. Then send a test.</li>
        </Steps>
      )}
      {made && (
        <S id="phonemade">
          <Row label={<span style={{ userSelect: 'text' }}>Your private address: <b>{made.topic}</b></span>} hint="In the ntfy app tap + and type it in">
            <Btn size="sm" onClick={() => void navigator.clipboard?.writeText(made.topic).then(() => p.onToast?.('Copied.', 'mint'), () => p.onToast?.('It could not be copied. Type it in by hand.', 'accent'))}>Copy</Btn>
          </Row>
        </S>
      )}
      {open && (
        <div className="row wrap" style={{ padding: '.5rem 0 .2rem' }}>
          <input type="password" autoComplete="off" className="se-field" aria-label="ntfy address" placeholder={ready ? 'Saved. Paste a new address' : 'Or paste your own ntfy address'} value={url} onChange={(e) => setUrl(e.target.value)} />
          <input type="password" autoComplete="off" className="se-field" aria-label="ntfy access token" placeholder={s.queueAlertNtfyTokenSet ? 'Access token saved' : 'Access token (own server only)'} title="Only for your own ntfy server" value={token} onChange={(e) => setToken(e.target.value)} />
        </div>
      )}
      <div className="row wrap" style={{ padding: '.45rem 0' }}>
        {open && p.onGenerateNtfyTopic && <Btn size="sm" kind={ready ? undefined : 'primary'} onClick={() => void make()}>{ready ? 'Make a new address' : 'Make my private address'}</Btn>}
        {open && <Btn size="sm" disabled={!url.trim() && !token.trim()} onClick={() => void save()}>Save</Btn>}
        <Btn size="sm" disabled={p.testing !== null || (!ready && !url.trim())} onClick={() => void p.test({ channel: 'ntfy', ...(url.trim() ? { ntfyUrl: url.trim() } : {}), ...(token.trim() ? { ntfyToken: token.trim() } : {}) })}>{p.testing === 'ntfy' ? 'Sending…' : 'Send a test'}</Btn>
        {open && ready && <Btn size="sm" onClick={() => void clear()}>Remove</Btn>}
      </div>
    </Panel>
  );
}

const Steps = ({ children, links }: { children: ReactNode; links: ReactNode }) => (
  <div style={{ padding: '.5rem 0 .3rem' }}>
    <ol className="dim" style={{ paddingLeft: '1.2rem' }}>{children}</ol>
    <div className="row wrap" style={{ paddingTop: '.6rem' }}>{links}</div>
  </div>
);

function Discord(p: Part) {
  const s = p.settings;
  const ready = Boolean(s.queueAlertDiscordWebhookSet);
  const [link, setLink] = useState('');
  const [who, setWho] = useState('');
  const [change, setChange] = useState(false);
  const open = !ready || change;
  const clear = async () => {
    if (!(await p.askConfirm({ title: 'Remove the Discord link?', message: 'ZeroFrame forgets the link, and nothing is sent to Discord any more.', confirmLabel: 'Remove', danger: true }))) return;
    await p.onUpdateAlertSettings?.({ queueAlertDiscordWebhookUrl: '' });
  };
  return (
    <Panel title="In Discord" right={ready && <Btn size="sm" aria-expanded={open} onClick={() => setChange(!change)}>{change ? 'Done' : 'Change'}</Btn>}>
      <Channel id="discord" name="Discord alerts" ready={ready} on={s.queueAlertDiscordEnabled ?? true} master={Boolean(s.queueAlertsEnabled)} muted={Boolean(p.alertsMuted)} onToggle={(on) => void p.onToggleAlertChannels?.({ discordEnabled: on })} />
      {!ready && (
        <Steps links={<><Btn size="sm" onClick={() => p.onOpenExternalUrl?.(LINKS.webhook)}>Help from Discord</Btn><Btn size="sm" onClick={() => p.onOpenExternalUrl?.(LINKS.userId)}>Find my user ID</Btn></>}>
          <li>In your own server right-click a channel, then <b>Edit Channel, Integrations, Webhooks, New Webhook, Copy Webhook URL</b>.</li>
          <li>Paste the link here, press Save and send a test.</li>
          <li>To be pinged, paste your Discord user ID too.</li>
        </Steps>
      )}
      {open && (
        <>
          <div className="row" style={{ padding: '.5rem 0 .2rem' }}>
            <input type="password" autoComplete="off" className="se-field" aria-label="Webhook link from Discord" placeholder={ready ? 'Saved. Paste a new link to replace it.' : 'Webhook link from Discord'} value={link} onChange={(e) => setLink(e.target.value)} />
            <Btn size="sm" kind={link.trim() ? 'primary' : undefined} disabled={!link.trim()} onClick={() => void Promise.resolve(p.onUpdateAlertSettings?.({ queueAlertDiscordWebhookUrl: link.trim() })).then(() => setLink(''))}>Save</Btn>
          </div>
          <div className="row" style={{ padding: '.3rem 0 .2rem' }}>
            <input type="text" className="se-field" aria-label="Discord user to ping" placeholder={s.queueAlertDiscordMention ? `Pings ${s.queueAlertDiscordMention}. Paste a new ID.` : 'Your Discord user ID (optional)'} value={who} onChange={(e) => setWho(e.target.value)} />
            <Btn size="sm" disabled={!who.trim()} onClick={() => void Promise.resolve(p.onUpdateAlertSettings?.({ queueAlertDiscordMention: who.trim() })).then(() => setWho(''))}>Save</Btn>
          </div>
        </>
      )}
      <div className="row wrap" style={{ padding: '.45rem 0' }}>
        <Btn size="sm" disabled={p.testing !== null || (!ready && !link.trim())} onClick={() => void p.test({ channel: 'discord', ...(link.trim() ? { discordWebhookUrl: link.trim() } : {}) })}>{p.testing === 'discord' ? 'Sending…' : 'Send a test'}</Btn>
        {open && ready && <Btn size="sm" onClick={() => void clear()}>Remove</Btn>}
      </div>
    </Panel>
  );
}

function MatchFound(p: Part) {
  const s = p.settings;
  const [busy, setBusy] = useState(false);
  const save = (patch: Patch) => void p.onUpdateAlertSettings?.(patch);
  const anyReady = Boolean(s.queueAlertNtfyUrlSet || s.queueAlertDiscordWebhookSet);
  const chime = s.queueAlertLocalChime ?? true;
  const away = s.queueAlertInactivityEnabled ?? true;
  const seconds = String(s.queueAlertInactivityDefaultSec ?? 45);
  const mute = async (on: boolean) => {
    setBusy(true);
    try {
      const res = await api.updateAlertChannels({ muteSession: on });
      p.onSettings(res.settings);
      p.onAlertsMuted?.(Boolean(res.alertChannels.sessionMuted));
      p.onToast?.(res.alertChannels.sessionMuted ? 'Muted for this session. The alerts are back when ZeroFrame restarts, or after 12 hours.' : 'The alerts are back.', 'mint');
    } catch (err) {
      p.onToast?.(errorText(err, 'The alerts could not be muted.'), 'accent');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title="When a match is found" right={<span className="dim">Overwatch 2 and VALORANT</span>}>
      <S id="found"><SwitchRow label="Tell me when a match is found" hint="ZeroFrame only looks at the screen for this" on={Boolean(s.queueAlertsEnabled)} onChange={(on) => save({ queueAlertsEnabled: on })} /></S>
      <S id="chime">
        <Row label="Play a sound on this PC" hint="Even when the game is muted">
          <Btn size="sm" disabled={p.testing !== null} onClick={() => void p.test({ channel: 'local' })}>Play it</Btn>
          <Sw label="Play a sound on this PC" on={chime} onChange={(on) => save({ queueAlertLocalChime: on })} />
        </Row>
      </S>
      <S id="front"><SwitchRow label="Bring the game to the front" on={Boolean(s.queueAlertAutoFocus)} onChange={(on) => save({ queueAlertAutoFocus: on })} /></S>
      <S id="away">
        <Row label="Warn me before Overwatch 2 removes me for being away" hint="Urgent, to your phone and Discord. The time counts when the countdown cannot be read.">
          <Select label="Seconds left when the countdown cannot be read" value={seconds} disabled={!away} options={[...new Set(['10', '30', '45', seconds])].map((v) => [v, `${v} s`] as const)} onChange={(v) => save({ queueAlertInactivityDefaultSec: Number(v) })} />
          <Sw label="Overwatch 2 inactivity warning" on={away} onChange={(on) => save({ queueAlertInactivityEnabled: on })} />
        </Row>
      </S>
      <S id="result"><SwitchRow label="Send the result to Discord after a match" hint={s.queueAlertDiscordWebhookSet ? undefined : 'Needs the Discord link'} on={Boolean(s.queueAlertDiscordMatchSummary)} onChange={(on) => save({ queueAlertDiscordMatchSummary: on })} /></S>
      <S id="mute"><SwitchRow label="Mute phone and Discord for now" hint={anyReady ? 'Until ZeroFrame restarts, or for 12 hours' : 'Neither is set up yet'} on={anyReady && Boolean(p.alertsMuted)} disabled={busy || !anyReady} onChange={(on) => void mute(on)} /></S>
    </Panel>
  );
}

function WhilePlaying(p: Part) {
  const s = p.settings as ZeroFrameSettings & { captureFeedbackStyle?: FeedbackStyle };
  const raw = s.captureFeedbackStyle;
  const style: FeedbackStyle = raw === 'voice' || raw === 'chimes' || raw === 'off' ? raw : (s.captureFeedbackChimes ?? true) ? 'voice' : 'off';
  const listen = async () => {
    try {
      const res = await fetch('/api/alerts/test-capture-chime', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ style: 'rec_start' }) });
      if (!res.ok) throw new Error('');
    } catch {
      p.onToast?.('The sound could not be played.', 'accent');
    }
  };
  const HINT: Record<FeedbackStyle, string> = {
    voice: 'A Windows voice says when a recording starts and ends. Other events keep a quiet sound.',
    chimes: 'Short tones when a recording starts or ends and when a clip is saved',
    off: 'No voice and no sounds',
  };
  return (
    <Panel title="While you play">
      <S id="feedback">
        <Row tall label="How ZeroFrame tells you what it does" hint={HINT[style]}>
          <Seg label="How ZeroFrame tells you what it does" value={style} options={[['voice', 'Voice'], ['chimes', 'Sounds'], ['off', 'Off']] as const} onChange={(v) => void p.onUpdateAlertSettings?.({ captureFeedbackStyle: v, captureFeedbackChimes: v !== 'off' } as Patch)} />
          <Btn size="sm" title="Plays the message for the start of a recording" onClick={() => void listen()}>Listen</Btn>
        </Row>
      </S>
      <S id="toasts"><SwitchRow label="Small messages from Windows" hint="When a recording starts or stops or a clip is saved. They do not take you out of the game." on={s.captureFeedbackToasts ?? true} onChange={(on) => void p.onUpdateAlertSettings?.({ captureFeedbackToasts: on })} /></S>
    </Panel>
  );
}

export function AlertsGroup(p: GroupProps) {
  const [testing, setTesting] = useState<string | null>(null);
  if (!p.settings) return <section className="panel sec"><State tone="">{p.engineLost ? 'ZeroFrame does not answer right now.' : 'Loading…'}</State></section>;
  const test: Test['test'] = async (opts) => {
    setTesting(opts.channel);
    try {
      await p.onTestQueueAlert?.(opts);
    } finally {
      setTesting(null);
    }
  };
  const part: Part = { ...p, settings: p.settings, testing, test };
  return (
    <Cols
      panels={[
        [1, 1, <MatchFound key="found" {...part} />],
        [1, 1, <WhilePlaying key="play" {...part} />],
        [2, 2, <Phone key="phone" {...part} />],
        [2, 3, <Discord key="discord" {...part} />],
        [2, 3, <p key="note" className="dim" style={{ padding: '0 1.2rem' }}>Your private links stay on this PC. They are left out of support files.</p>],
      ]}
    />
  );
}