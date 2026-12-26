// Before you are in a squad: start one, join one, or see why the squad you belong to is away.
import { useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../../api';
import { parseHubUrl, parseInvite, squadApi } from '../../squadApi';
import type { SquadStatusDto } from '../../squadApi';
import { errorText } from './ui';
import type { RunFn } from './ui';

const NAME_KEY = 'zf.squad.name';

function savedName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

function keepName(name: string): void {
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch { /* only a convenience */ }
}

export function StartOrJoin({ status, busy, run, defaultName }: { status: SquadStatusDto; busy: string | null; run: RunFn; defaultName: string }) {
  const [name, setName] = useState(() => status.client.displayName || defaultName || savedName());
  const [hubName, setHubName] = useState('');
  const [invite, setInvite] = useState('');
  const [joinError, setJoinError] = useState<string | null>(null);
  const [ownAddress, setOwnAddress] = useState(false);
  const [token, setToken] = useState('');
  const [address, setAddress] = useState('');

  const parsed = parseInvite(invite);
  const nameOk = name.trim().length > 0;
  const ownOk = !ownAddress || (token.trim().length > 0 && parseHubUrl(address) !== null);

  const start = async () => {
    keepName(name.trim());
    const r = await run('host:start', () =>
      squadApi.startHost({
        tunnelMode: ownAddress ? 'named' : 'quick',
        displayName: name.trim(),
        hubName: hubName.trim() || undefined,
        namedToken: ownAddress ? token.trim() : undefined,
        namedPublicUrl: ownAddress ? (parseHubUrl(address) ?? undefined) : undefined,
      }),
    );
    if (r) setToken('');
  };

  const join = async () => {
    if (!parsed?.code) return;
    keepName(name.trim());
    setJoinError(null);
    const { hubUrl, code } = parsed;
    await run('client:join', async () => {
      try {
        return await squadApi.joinHub({ hubUrl, inviteCode: code, displayName: name.trim() });
      } catch (err) {
        setJoinError(errorText(err));
        return null;
      }
    });
  };

  const inviteHint = !invite.trim()
    ? null
    : !parsed
      ? 'This is not an invite. Paste everything your friend sent you.'
      : !parsed.code
        ? 'The code is missing. Ask your friend to press Invite and send you the new message.'
        : null;

  return (
    <div className="sq-start">
      <h2>Watch clips together with your friends</h2>
      <p>For friends who also have ZeroFrame. No account and no cost: the clips stay on the PC of whoever starts the squad.</p>
      <ol className="sq-how">
        <li><b>One of you starts the squad</b> and sends the others the invite.</li>
        <li><b>The others paste it</b> under “Join a friend”.</li>
        <li><b>Anyone shares a clip</b> and everyone can watch it. If you played the same match, you see the fight from every side.</li>
      </ol>
      <label className="sq-field" style={{ marginTop: 32, maxWidth: 340 }}>
        <span>Your name</span>
        <input className="sq-input" value={name} maxLength={32} placeholder="What your friends see" onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="sq-two">
        <form onSubmit={(e) => { e.preventDefault(); void start(); }}>
          <h3>Start a squad</h3>
          <p>Friends join you. It runs whenever ZeroFrame is open, until you stop it.</p>
          <div className="sq-stack">
            <label className="sq-field">
              <span>Squad name <em>(optional)</em></span>
              <input className="sq-input" value={hubName} maxLength={48} placeholder="Friday night squad" onChange={(e) => setHubName(e.target.value)} />
            </label>
            <button type="submit" className="sq-btn main big" data-wayfinder="squad-host-start" disabled={!nameOk || !ownOk || busy === 'host:start'}>
              {busy === 'host:start' ? 'Starting…' : 'Start the squad'}
            </button>
            {!nameOk ? <span className="sq-dim">Type in your name first.</span> : null}
            <details open={ownAddress} onToggle={(e) => setOwnAddress(e.currentTarget.open)}>
              <summary>Use my own web address, so the invite link never changes</summary>
              <label className="sq-field">
                <span>Cloudflare tunnel token</span>
                <input className="sq-input" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
              </label>
              <label className="sq-field">
                <span>Web address</span>
                <input className="sq-input" value={address} placeholder="https://squad.example.com" onChange={(e) => setAddress(e.target.value)} />
              </label>
              <p className="sq-dim" style={{ marginTop: 10 }}>
                This uses your own Cloudflare account, and its rules for large videos apply. The token is never saved, so you enter it again after a restart.
              </p>
            </details>
          </div>
        </form>
        <form onSubmit={(e) => { e.preventDefault(); void join(); }}>
          <h3>Join a friend</h3>
          <p>Paste the invite your friend sent you.</p>
          <div className="sq-stack">
            <label className="sq-field">
              <span>Invite</span>
              <input className="sq-input" value={invite} placeholder="Paste it here" aria-describedby="sq-join-hint" onChange={(e) => { setInvite(e.target.value); setJoinError(null); }} />
            </label>
            <span id="sq-join-hint" className="sq-dim" role="status" hidden={!inviteHint && !joinError}>
              {joinError ? <span className="sq-bad">{joinError}</span> : inviteHint}
            </span>
            <button type="submit" className={`sq-btn big${parsed?.code ? ' main' : ''}`} disabled={!parsed?.code || !nameOk || busy === 'client:join'}>
              {busy === 'client:join' ? 'Joining…' : 'Join'}
            </button>
            {parsed?.code && !nameOk ? <span className="sq-dim">Type in your name first.</span> : null}
          </div>
        </form>
      </div>
    </div>
  );
}

export function Starting({ status, stop, stopping }: { status: SquadStatusDto; stop: () => void; stopping: boolean }) {
  const { hubState, tunnel } = status.host;
  const failed = hubState === 'failed';
  const step = hubState !== 'ready' ? 0 : tunnel.state === 'installing' ? 1 : tunnel.state === 'probing' ? 3 : 2;
  const steps = ['Starting the squad on your PC', 'Getting the connection tool, only the first time', 'Making your private link', 'Checking that friends can reach it'];
  const problem = failed ? 'The squad could not start.' : tunnel.state === 'error' ? tunnel.lastError ?? 'The private link could not be made.' : null;
  return (
    <div className="sq-start">
      <h2>{problem ? 'That did not work' : 'Starting your squad'}</h2>
      <p>{problem ?? 'This takes up to a minute. You can keep using ZeroFrame.'}</p>
      {!problem ? (
        <ul className="sq-steps">
          {steps.map((s, i) => (
            <li key={s} className={i === step ? 'now' : undefined} aria-current={i === step ? 'step' : undefined}><i />{s}</li>
          ))}
        </ul>
      ) : null}
      <button type="button" className="sq-btn" style={{ marginTop: 24 }} disabled={stopping} onClick={stop}>
        {problem ? 'Back' : 'Cancel'}
      </button>
    </div>
  );
}

/** The squad of a friend that cannot be reached right now. */
export function Away({ status, busy, run, leave, startOwn }: { status: SquadStatusDto; busy: string | null; run: RunFn; leave: () => void; startOwn: () => void }) {
  const { state, hubName } = status.client;
  const [link, setLink] = useState('');
  const parsed = parseInvite(link);
  const name = hubName ?? 'Your squad';
  const text: Record<string, [string, ReactNode]> = {
    disconnected: [`You are not connected to ${hubName ?? 'your squad'}`, 'You can come back at any time, without a new invite.'],
    connecting: [`Connecting to ${hubName ?? 'your squad'}…`, 'This takes a few seconds.'],
    offline_retrying: [
      `${name} is not reachable`,
      'The clips are on your friend\u2019s PC, and it is off or ZeroFrame is closed there. This page comes back by itself. If your friend sent you a new link, paste it below.',
    ],
    revoked: ['You are no longer in this squad', 'Your friend removed you. Ask for a new invite if you want to come back.'],
  };
  const [title, body] = text[state] ?? text.disconnected!;

  const rebind = () => {
    if (!parsed) return;
    void run('client:rebind', () => squadApi.rebindHub(parsed.hubUrl), 'Connected again.').then((r) => { if (r) setLink(''); });
  };

  return (
    <div className="sq-start">
      <h2>{title}</h2>
      <p>{body}</p>
      <div className="sq-stack" style={{ marginTop: 28, maxWidth: 520 }}>
        {state === 'disconnected' ? (
          <button type="button" className="sq-btn main big" disabled={busy === 'client:reconnect'} onClick={() => void run('client:reconnect', () => api.reconnectSquadHub())}>
            {busy === 'client:reconnect' ? 'Connecting…' : 'Connect again'}
          </button>
        ) : null}
        {state === 'offline_retrying' || state === 'disconnected' ? (
          <form style={{ width: '100%' }} onSubmit={(e) => { e.preventDefault(); rebind(); }}>
            <label className="sq-field">
              <span>New link from your friend</span>
              <span className="sq-row" style={{ marginBottom: 0 }}>
                <input className="sq-input" value={link} placeholder="Paste it here" onChange={(e) => setLink(e.target.value)} />
                <button type="submit" className="sq-btn" disabled={!parsed || busy === 'client:rebind'}>{busy === 'client:rebind' ? 'Checking…' : 'Use it'}</button>
              </span>
            </label>
          </form>
        ) : null}
        <div className="sq-row">
          {state !== 'connecting' ? <button type="button" className="sq-btn quiet" onClick={startOwn}>Start or join another squad</button> : null}
          <button type="button" className="sq-btn quiet bad" disabled={busy === 'client:disconnect'} onClick={leave}>Leave this squad</button>
        </div>
      </div>
    </div>
  );
}
