import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, FolderOpen, Loader2, X } from 'lucide-react';
import { api } from '../api';
import { useEscapeKey } from '../useEscapeKey';
import { useFocusTrap } from '../useFocusTrap';

type TargetFormat = 'mp4' | 'mkv' | 'mov';
const TARGETS: TargetFormat[] = ['mp4', 'mkv', 'mov'];

type ConvertResult = Awaited<ReturnType<typeof api.convertClip>>;

export interface ConvertClipModalProps {
  open: boolean;
  matchId: string;
  clipId?: string;
  filePath: string;
  onClose: () => void;
  onRevealFolder: (path: string) => void;
  /** Called after a successful convert (so the library can refresh, esp. when replacing the original). */
  onConverted: (result: ConvertResult) => void;
  /** Called when a conversion fails after this window was closed, so the error still reaches the player. */
  onFailed?: (message: string) => void;
}

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

export function ConvertClipModal(props: ConvertClipModalProps) {
  const currentExt = (props.filePath.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  const [target, setTarget] = useState<TargetFormat>(currentExt === 'mp4' ? 'mkv' : 'mp4');
  const [replace, setReplace] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'running' | 'done'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ConvertResult | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setTarget(currentExt === 'mp4' ? 'mkv' : 'mp4');
    setPhase('idle');
    setError(null);
    setResult(null);
  }, [props.open, props.filePath, currentExt]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const running = phase === 'running';
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      void api.isConversionWaiting(props.matchId).then((r) => setWaiting(r.waiting), () => {});
    }, 3000);
    return () => {
      window.clearInterval(timer);
      setWaiting(false);
    };
  }, [running, props.matchId]);
  // Closing is always possible: a running conversion simply continues in the background.
  const close = () => props.onClose();
  useEscapeKey(props.open, close);
  useFocusTrap(props.open, ref);
  if (!props.open) return null;

  const sameFormat = target === currentExt;

  const start = async () => {
    setPhase('running');
    setError(null);
    try {
      const res = await api.convertClip({
        matchId: props.matchId,
        clipId: props.clipId,
        targetFormat: target,
        replaceOriginal: replace,
      });
      setResult(res);
      setPhase('done');
      props.onConverted(res);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Conversion failed';
      if (!mountedRef.current) {
        props.onFailed?.(message);
        return;
      }
      setError(message);
      setPhase('idle');
    }
  };

  return (
    <div
      className="zf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Convert video format"
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <style>{'@keyframes zf-spin{to{transform:rotate(360deg)}}'}</style>
      <div
        ref={ref}
        tabIndex={-1}
        style={{
          width: 'min(440px, 92vw)',
          background: 'var(--surface, #17181c)',
          border: '1px solid var(--line, rgba(255,255,255,0.1))',
          borderRadius: 12,
          padding: 18,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <strong style={{ fontSize: 14 }}>Change the file format</strong>
          <button type="button" className="zf-btn zf-btn-ghost" aria-label="Close" onClick={close}>
            <X size={13} />
          </button>
        </div>

        {phase !== 'done' && (
          <>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              Current format: <strong style={{ color: 'var(--ink)' }}>{(currentExt || '?').toUpperCase()}</strong>
              {' · '}The picture stays exactly as it is. All sound tracks stay in the file, your voice chat included.
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>Convert to</span>
              <div className="zf-choice" role="group" aria-label="Target format">
                {TARGETS.map((t) => (
                  <button
                    key={t}
                    type="button"
                    className={target === t ? 'active' : ''}
                    disabled={running}
                    onClick={() => setTarget(t)}
                  >
                    {t.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div className="zf-choice" role="group" aria-label="Original file handling">
                <button type="button" className={!replace ? 'active' : ''} disabled={running} onClick={() => setReplace(false)}>
                  Keep original file
                </button>
                <button type="button" className={replace ? 'active' : ''} disabled={running} onClick={() => setReplace(true)}>
                  Replace original
                </button>
              </div>
            </div>
            {replace && (
              <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                The original is deleted only after the new file is verified.
              </div>
            )}

            {error && (
              <div role="alert" style={{ fontSize: 12, color: 'var(--danger, #ff6b6b)' }}>
                {error}
              </div>
            )}

            {running && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }} aria-live="polite">
                <Loader2 size={14} style={{ animation: 'zf-spin 1s linear infinite' }} />
                {waiting ? 'Waits until your game is closed.' : `Converting to ${target.toUpperCase()}… Large files can take a while.`}{' '}
                You can close this window: the conversion continues, and a message appears when it is done.
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              {waiting && (
                <button type="button" className="zf-btn" onClick={() => void api.cancelWaitingConversion(props.matchId).catch(() => {})}>
                  Cancel the conversion
                </button>
              )}
              <button type="button" className="zf-btn zf-btn-ghost" onClick={close}>
                {running ? 'Close' : 'Cancel'}
              </button>
              <button type="button" className="zf-cta" onClick={() => void start()} disabled={running || sameFormat}>
                {running ? 'Converting…' : `Convert to ${target.toUpperCase()}`}
              </button>
            </div>
          </>
        )}

        {phase === 'done' && result && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              <CheckCircle2 size={16} style={{ color: 'var(--mint, #4ade80)' }} />
              <strong>Converted to {result.format.toUpperCase()}</strong>
            </div>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.6, wordBreak: 'break-all' }}>
              {result.outputPath}
              <br />
              {formatBytes(result.sizeBytes)} · {(result.elapsedMs / 1000).toFixed(1)}s
              {result.usedFallback ? ' · the sound was converted so that more players can open it' : ''}
              <br />
              {result.replaced
                ? result.originalDeleted
                  ? 'Original replaced.'
                  : 'Library now points to the new file.'
                : 'Original file kept.'}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="zf-btn zf-btn-ghost" onClick={() => props.onRevealFolder(result.outputPath)}>
                <FolderOpen size={12} />
                Open Folder
              </button>
              <button type="button" className="zf-cta" onClick={props.onClose}>
                Done
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
