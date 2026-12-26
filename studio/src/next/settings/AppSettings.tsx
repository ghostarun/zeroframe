/** Settings, App: keys, start with Windows, version, support. */
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Btn, Row } from '../ui';
import { SHORTCUTS, ShortcutButton, shortcutLabel, useTakenShortcuts } from './keys';
import { Cols, Panel, S } from './parts';
import type { GroupProps, Patch } from './types';

function Keys(p: GroupProps) {
  const { settings } = p;
  const taken = useTakenShortcuts(SHORTCUTS.map((s) => settings?.[s.key] ?? s.fallback).join('|'));
  const canary = p.channel === 'canary';
  return (
    <Panel title="Keys">
      {canary ? (
        <p className="se-note">Shortcuts are off in this test version, so they do not get in the way of your normal ZeroFrame.</p>
      ) : (
        SHORTCUTS.map((k) => {
          const value = shortcutLabel(settings?.[k.key], k.fallback);
          return (
            <S id={k.key} key={k.key}>
              <Row label={k.label} hint={taken.includes(value) ? <span className="ac" role="status">Used by another program, so it does nothing here. Choose another key.</span> : undefined}>
                <ShortcutButton label={k.label} value={value} onChange={(combo) => void p.onUpdateCaptureRules?.({ [k.key]: combo } as Patch, combo ? `${k.label}: ${combo}` : `${k.label}: no shortcut`)} />
              </Row>
            </S>
          );
        })
      )}
      {!canary && <p className="se-note">These keys work in every program, so a game no longer receives them. Overwatch 2 uses F9 and F10 itself after a match, so Ctrl+F9 is better there. Backspace switches a key off.</p>}
      <S id="windowkeys"><Row label="Keys in this window" hint="Playing, cutting and keeping clips"><Btn size="sm" onClick={() => p.onShortcuts?.()}>Show</Btn></Row></S>
    </Panel>
  );
}

function Update(p: GroupProps) {
  const [busy, setBusy] = useState<'check' | 'load' | null>(null);
  const [pct, setPct] = useState<number | null>(null);
  const next = p.updateInfo?.updateAvailable ? p.updateInfo.latestVersion : null;
  // A slow connection can need many minutes: show how far the download is.
  useEffect(() => {
    if (busy !== 'load') return;
    const id = window.setInterval(() => {
      void api
        .getUpdateDownloadProgress()
        .then(({ progress }) => setPct(progress?.totalBytes ? Math.floor((progress.receivedBytes / progress.totalBytes) * 100) : null))
        .catch(() => {});
    }, 1000);
    return () => {
      window.clearInterval(id);
      setPct(null);
    };
  }, [busy]);
  const run = (what: 'check' | 'load', work?: () => Promise<void>) => {
    setBusy(what);
    void Promise.resolve(work?.()).finally(() => setBusy(null));
  };
  return (
    <Row label="Version" hint={next ? `ZeroFrame ${next} is ready to install` : p.channel === 'canary' ? 'Test version' : undefined}>
      <b>{p.version ?? 'Not known'}</b>
      {next && <Btn size="sm" kind="primary" disabled={busy !== null} onClick={() => run('load', p.onDownloadUpdate)}>{busy === 'load' ? `Downloading…${pct !== null ? ` ${pct}%` : ''}` : 'Install it'}</Btn>}
      <Btn size="sm" disabled={busy !== null} onClick={() => run('check', p.onCheckUpdates)}>{busy === 'check' ? 'Checking…' : 'Check for updates'}</Btn>
    </Row>
  );
}

export function AppGroup(p: GroupProps) {
  return (
    <Cols
      panels={[
        [1, 1, <Keys key="keys" {...p} />],
        [2, 2, (
          <Panel key="win" title="Windows">
            <S id="hide"><Row label="Hide this window" hint="ZeroFrame goes on in the tray next to the clock"><Btn size="sm" onClick={p.onMinimizeToTray}>Hide</Btn></Row></S>
            <S id="windows">{p.windowsRows}</S>
          </Panel>
        )],
        [2, 3, (
          <Panel key="zf" title="ZeroFrame">
            <S id="look"><Row label="Look" hint="Backdrop, colours, text size"><Btn size="sm" onClick={() => p.onLook?.()}>Open</Btn></Row></S>
            <S id="guide"><Row label="Setup guide" hint="Walks you through OBS, games, sound and alerts"><Btn size="sm" kind={p.preflight && !p.preflight.overallReady ? 'primary' : undefined} onClick={() => p.onOpenWayfinder?.()}>Open</Btn></Row></S>
            <S id="version"><Update {...p} /></S>
            <S id="support">
              <Row label="Support file" hint="Logs, settings and PC details. Passwords, private links and recordings are not in it.">
                <Btn size="sm" disabled={p.exportingDiagnostics} onClick={() => void p.onExportDiagnostics?.()}>{p.exportingDiagnostics ? 'Saving…' : 'Make it'}</Btn>
              </Row>
            </S>
          </Panel>
        )],
      ]}
    />
  );
}