/** Settings, Clips: what ZeroFrame looks for in a recording, and what the clip key saves. */
import { useEffect, useState } from 'react';
import type { ScannerHighlightMode } from '../../types';
import { lazyPage } from '../../utils/lazyPage';
import { Suspense } from 'react';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { Btn, Row, Select, SwitchRow } from '../ui';
import { shortcutLabel } from './keys';
import { Cols, Dialog, Panel, S } from './parts';
import type { GroupProps, Patch } from './types';

const DetectionTrainer = lazyPage(() => import('../../components/DetectionTrainerView'));

function PlayerName(p: GroupProps) {
  const saved = p.settings?.playerName ?? '';
  const [name, setName] = useState(saved);
  useEffect(() => setName(saved), [saved]);
  const save = () => {
    const next = name.trim();
    if (next !== saved) void p.onUpdateCaptureRules?.({ playerName: next }, next ? 'Player name saved' : 'Player name removed');
  };
  return (
    <Row label="Your name in the game" hint="Finds your kills, deaths and your row on the scoreboard. Several names: put commas between them.">
      <input type="text" aria-label="Your name in the game" value={name} maxLength={120} disabled={!p.settings} placeholder="NAME, Other#TAG" style={{ width: '15rem' }} onChange={(e) => setName(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
    </Row>
  );
}

export function ClipsGroup(p: GroupProps) {
  const { settings } = p;
  const [trainer, setTrainer] = useState(false);
  const off = !settings;
  const save = (patch: Patch, message: string) => void p.onUpdateCaptureRules?.(patch, message);
  const db = String(settings?.hypeThresholdDb ?? 12);
  const game = p.status?.backend?.game;
  const key = p.channel === 'canary' ? null : shortcutLabel(settings?.hotkeyClip, 'F8');
  const seconds = p.status?.backend?.replaySeconds;
  const loud = [['9', 'Sensitive (+9 dB)'], ['12', 'Balanced (+12 dB)'], ['15', 'Loud only (+15 dB)']] as const;
  return (
    <>
      <Cols
        panels={[
          [1, 1, (
            <Panel key="find" title="What to look for">
              <S id="name"><PlayerName {...p} /></S>
              <S id="autoscan">
                <SwitchRow label="Look for moments when the game closes" hint="Kills, deaths and highlights are marked in the new recordings" on={settings?.autoScanOnExit ?? true} disabled={off} onChange={(on) => save({ autoScanOnExit: on }, on ? 'New recordings are searched when the game closes' : 'New recordings are only searched when you ask for it')} />
              </S>
              <S id="whose">
                <Row label="Whose kills are marked" hint="In the Overwatch 2 kill feed">
                  <Select<ScannerHighlightMode> label="Whose kills are marked" value={settings?.scannerHighlightMode ?? 'all'} disabled={off} options={[['all', 'Everyone'], ['weighted', 'Everyone, mine count more'], ['personal_only', 'Only mine']]} onChange={(v) => save({ scannerHighlightMode: v }, 'Saved. Used from the next match on.')} />
                </Row>
              </S>
            </Panel>
          )],
          [1, 2, (
            <Panel key="loud" title="Laughs and shouts">
              <S id="loud">
                <Row label="Mark moments that are louder by" hint="Compared with how you normally sound">
                  <Select label="Loud moments to mark" value={db} disabled={off} options={loud.some(([v]) => v === db) ? loud : [...loud, [db, `+${db} dB`] as const]} onChange={(v) => p.onUpdateThresholdDb(Number(v))} />
                </Row>
              </S>
              <S id="autoaudio">
                <SwitchRow label="Listen through the sound after each match" hint="Experimental, off is recommended" on={Boolean(settings?.autoAudioHighlightsEnabled)} disabled={off} onChange={(on) => save({ autoAudioHighlightsEnabled: on }, on ? 'The sound is searched after each match' : 'The sound is no longer searched after each match')} />
              </S>
            </Panel>
          )],
          [2, 3, (
            <Panel key="key" title="The clip key">
              <S id="replay">
                <Row label="Saves the last" hint="Set in OBS: Settings, Output, Replay Buffer">
                  <b>{p.engineLost || !seconds ? 'Not known' : seconds >= 120 && seconds % 60 === 0 ? `${seconds / 60} minutes` : `${seconds} seconds`}</b>
                </Row>
              </S>
              <S id="clipkey">
                <Row label="Key" hint={key ? 'Works while you play' : 'Shortcuts are off in this test version'}>
                  {key && <kbd>{key === 'off' ? 'Off' : key}</kbd>}
                  <Btn size="sm" onClick={() => p.onNavigateSettings?.('app')}>Change keys</Btn>
                </Row>
              </S>
            </Panel>
          )],
          [2, 3, (
            <Panel key="teach" title="After a game update">
              <S id="teach">
                <Row label="Teach a changed game screen" hint="When an update moved things, show ZeroFrame the new menu, queue or match screen">
                  <Btn size="sm" onClick={() => setTrainer(true)}>Teach</Btn>
                </Row>
              </S>
            </Panel>
          )],
        ]}
      />
      {trainer && (
        <Dialog title="Teach a changed game screen" hint="Only needed when an update changed the look of your game." width="54rem" onClose={() => setTrainer(false)}>
          <ErrorBoundary name="Screen trainer">
            <Suspense fallback={<p className="se-note">Loading…</p>}>
              <DetectionTrainer initialGame={game === 'the_finals' || game === 'valorant' ? game : 'overwatch2'} onToast={p.onToast} />
            </Suspense>
          </ErrorBoundary>
        </Dialog>
      )}
    </>
  );
}