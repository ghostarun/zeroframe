/** Settings, Streaming: where the stream goes, and the streaming tools. While the tools are off, nothing of them runs. */
import { Suspense, useEffect, useState } from 'react';
import { api, fetchFromEngine } from '../../api';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { lazyPage } from '../../utils/lazyPage';
import { Btn, Pop, Row, Seg, SwitchRow } from '../ui';
import { Cols, errorText, Panel, S } from './parts';
import type { GroupProps, Patch } from './types';

const StreamTools = lazyPage(() => import('../../stream/StreamExtensionPanel'));

/** A text that is saved when you leave the field. */
function Saved(p: { label: string; value: string; placeholder?: string; width?: string; number?: boolean; disabled?: boolean; onSave: (value: string) => void }) {
  const [text, setText] = useState(p.value);
  useEffect(() => setText(p.value), [p.value]);
  return <input type={p.number ? 'number' : 'text'} aria-label={p.label} value={text} placeholder={p.placeholder} disabled={p.disabled} style={{ width: p.width ?? '14rem' }} onChange={(e) => setText(e.target.value)} onBlur={() => text.trim() !== p.value && p.onSave(text.trim())} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />;
}

export function StreamingGroup(p: GroupProps) {
  const { settings } = p;
  const on = Boolean(settings?.streamExtensionEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const srt = settings?.streamTarget === 'lan_srt';

  const save = async (patch: Patch, message: string) => {
    try {
      p.onSettings((await api.updateSettings(patch)).settings);
      p.onToast?.(message, 'mint');
    } catch (err) {
      p.onToast?.(`Not saved: ${errorText(err, 'ZeroFrame did not answer.')}`, 'accent');
    }
  };
  const toggle = async (enabled: boolean) => {
    if (!settings) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetchFromEngine('/api/stream/extension/toggle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) });
      if (res.ok) p.onSettings({ ...settings, streamExtensionEnabled: enabled });
      else setError(((await res.json().catch(() => ({}))) as { error?: string }).error || 'The setting could not be saved.');
    } catch (err) {
      setError(errorText(err, 'ZeroFrame does not answer right now.'));
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    setTesting(true);
    try {
      const res = await api.testStreamKitAlert();
      p.onToast?.(res.delivered ? 'StreamKit got the test alert.' : res.error || 'StreamKit did not answer.', res.delivered ? 'mint' : 'accent');
    } catch (err) {
      p.onToast?.(errorText(err, 'StreamKit did not answer.'), 'accent');
    } finally {
      setTesting(false);
    }
  };
  const kit = p.status?.streamKit;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <Cols
        panels={[
          [1, 1, (
            <Panel key="tools" title="Streaming tools">
              <S id="tools">
                <SwitchRow label="Overlay, score and phone remote" hint={on ? 'On' : 'A picture on top of your stream, a win and loss counter, and buttons on your phone. While it is off, nothing of it runs.'} on={on} disabled={busy || !settings} onChange={(v) => void toggle(v)} />
              </S>
              {error && <p className="se-err" role="alert">{error}</p>}
            </Panel>
          )],
          [2, 2, (
            <Panel
              key="target"
              title="Where the stream goes"
              right={(
                <Pop label="More for streaming" width="30rem" button={(open, t) => <Btn size="sm" aria-expanded={open} aria-haspopup="dialog" onClick={t}>More</Btn>}>
                  {() => (
                    <div className="se-pop">
                      <Row label="Address of the other PC" hint="Its name or IP address in your network">
                        <Saved label="Address of the other PC" value={settings?.lanSrtHost ?? ''} placeholder="192.168.1.20" width="11rem" disabled={!settings} onSave={(v) => void save({ lanSrtHost: v }, 'Address saved. “Go live and record” uses it after ZeroFrame restarts.')} />
                      </Row>
                      <Row label="Port" hint="1 to 65535">
                        <Saved number label="Port of the other PC" value={String(settings?.lanSrtPort ?? '')} width="7rem" disabled={!settings} onSave={(v) => {
                          const port = Number(v);
                          if (!Number.isInteger(port) || port < 1 || port > 65535) p.onToast?.('Not saved: the port is a whole number from 1 to 65535.', 'accent');
                          else void save({ lanSrtPort: port }, 'Port saved.');
                        }} />
                      </Row>
                      <SwitchRow label="Send events to StreamKit" hint="Saved clips and highlights, to the StreamKit program" on={Boolean(settings?.streamKitSyncEnabled)} disabled={!settings} onChange={(v) => void save({ streamKitSyncEnabled: v }, v ? 'StreamKit gets the events.' : 'StreamKit gets nothing any more.')} />
                      <Row label="StreamKit address" hint={kit?.lastError ? `Last try failed: ${kit.lastError}` : undefined}>
                        <Saved label="StreamKit address" value={settings?.streamKitUrl ?? ''} width="13rem" disabled={!settings} onSave={(v) => void save({ streamKitUrl: v }, 'Address saved.')} />
                        <Btn size="sm" disabled={testing} onClick={() => void test()}>{testing ? 'Sending…' : 'Test'}</Btn>
                      </Row>
                    </div>
                  )}
                </Pop>
              )}
            >
              <S id="target">
                <Row label="Send the stream to" hint={srt ? (settings?.lanSrtHost ? `${settings.lanSrtHost}, port ${settings.lanSrtPort}` : 'Type the address of the other PC under More') : 'Twitch or YouTube, as set in OBS under Settings, Stream'}>
                  <Seg label="Send the stream to" value={srt ? 'pc' : 'obs'} disabled={!settings} options={[['obs', 'My account in OBS'], ['pc', 'Another PC']] as const} onChange={(v) => {
                    if (v === 'pc' && !srt) void save({ streamTarget: 'lan_srt' }, 'The stream goes to the other PC.');
                    else if (v === 'obs' && srt) void save({ streamTarget: 'twitch' }, 'The stream goes to your account in OBS.');
                  }} />
                </Row>
              </S>
            </Panel>
          )],
        ]}
      />
      {on && (
        <ErrorBoundary name="Streaming tools">
          <Suspense fallback={<p className="se-note">Loading…</p>}>
            <StreamTools settings={settings} askConfirm={p.askConfirm} />
          </Suspense>
        </ErrorBoundary>
      )}
    </div>
  );
}
