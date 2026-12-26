// ZeroFrame Studio — Wayfinder Spotlight overlay (default export for React.lazy).
// Mounted by App.tsx ONLY while a highlight is active. An external LLM (via the loopback
// /api/wayfinder API) or a curated tour picks a `data-wayfinder` target; this overlay dims the rest
// of the UI, draws a glowing cutout around the target, and shows a coach card with the next step.
// The backdrop is click-through: the highlighted control stays fully usable, and clicking it acks.
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { wayfinderApi, type WayfinderHighlight } from '../wayfinderApi';

export interface WayfinderSpotlightOverlayProps {
  highlight: WayfinderHighlight;
  currentTab: string;
  onSwitchTab: (tab: string) => void;
  /** Applies the server's latest highlight (null = closed) after a resync, ack, or dismiss. */
  onHighlightChange: (highlight: WayfinderHighlight | null) => void;
}

interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

const PAD = 6;
const CARD_W = 340;
const CARD_GAP = 16;
const MISSING_AFTER_MS = 1200;

function highlightKey(h: WayfinderHighlight): string {
  return `${h.shownAt}|${h.targetId ?? ''}|${h.selector ?? ''}|${h.stepIndex ?? ''}`;
}

function findTarget(h: WayfinderHighlight): HTMLElement | null {
  try {
    if (h.targetId) {
      const id = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(h.targetId) : h.targetId;
      const el = document.querySelector<HTMLElement>(`[data-wayfinder="${id}"]`);
      if (el) return el;
    }
    if (h.selector) return document.querySelector<HTMLElement>(h.selector);
  } catch {
    // Invalid external selector: treat as "not on screen".
  }
  return null;
}

function sameBox(a: Box | null, b: Box | null): boolean {
  if (!a || !b) return a === b;
  return (
    Math.abs(a.top - b.top) < 0.5 &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  );
}

interface Viewport {
  w: number;
  h: number;
}

function readViewport(): Viewport {
  return typeof window === 'undefined' ? { w: 1280, h: 800 } : { w: window.innerWidth, h: window.innerHeight };
}

function placeCard(
  box: Box | null,
  placement: WayfinderHighlight['placement'],
  cardH: number,
  vp: Viewport,
): { top: number; left: number } {
  const vw = vp.w;
  const vh = vp.h;
  const w = Math.min(CARD_W, vw - 24);
  const clampX = (x: number) => Math.max(12, Math.min(x, vw - w - 12));
  const clampY = (y: number) => Math.max(12, Math.min(y, vh - cardH - 12));
  if (!box) return { top: clampY(vh - cardH - 32), left: clampX((vw - w) / 2) };

  const below = box.top + box.height + CARD_GAP;
  const above = box.top - CARD_GAP - cardH;
  const right = box.left + box.width + CARD_GAP;
  const left = box.left - CARD_GAP - w;
  const centerX = box.left + box.width / 2 - w / 2;
  const centerY = box.top + box.height / 2 - cardH / 2;

  let side = placement;
  if (side === 'auto') {
    if (below + cardH <= vh - 12) side = 'bottom';
    else if (above >= 12) side = 'top';
    else if (right + w <= vw - 12) side = 'right';
    else side = 'left';
  }
  switch (side) {
    case 'top':
      return { top: clampY(above), left: clampX(centerX) };
    case 'left':
      return { top: clampY(centerY), left: clampX(left) };
    case 'right':
      return { top: clampY(centerY), left: clampX(right) };
    default:
      return { top: clampY(below), left: clampX(centerX) };
  }
}

export default function WayfinderSpotlightOverlay({
  highlight,
  currentTab,
  onSwitchTab,
  onHighlightChange,
}: WayfinderSpotlightOverlayProps) {
  const key = highlightKey(highlight);
  const [box, setBox] = useState<Box | null>(null);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cardH, setCardH] = useState(200);
  const [vp, setVp] = useState<Viewport>(readViewport);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const targetRef = useRef<HTMLElement | null>(null);
  const ackedKeyRef = useRef<string | null>(null);
  const scrolledKeyRef = useRef<string | null>(null);
  const switchedKeyRef = useRef<string | null>(null);
  const latest = useRef({ highlight, key, onHighlightChange });
  latest.current = { highlight, key, onHighlightChange };

  // Resync with the controller once on mount (SSE could have been missed while the chunk loaded).
  useEffect(() => {
    let cancelled = false;
    wayfinderApi
      .getState()
      .then((s) => {
        if (cancelled) return;
        const cur = latest.current;
        if (!s.highlight) cur.onHighlightChange(null);
        else if (highlightKey(s.highlight) !== cur.key) cur.onHighlightChange(s.highlight);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Switch Studio tab once per highlight, so the user can still navigate away afterwards.
  useEffect(() => {
    if (switchedKeyRef.current === key) return;
    switchedKeyRef.current = key;
    if (highlight.tab && highlight.tab !== currentTab) onSwitchTab(highlight.tab);
  }, [key, highlight.tab, currentTab, onSwitchTab]);

  // Track the target's rect every animation frame (targets can mount late, move, or resize).
  useEffect(() => {
    setBox(null);
    setMissing(false);
    targetRef.current = null;
    const startedAt = performance.now();
    let raf = 0;
    let prev: Box | null = null;
    let prevMissing = false;
    const tick = () => {
      const el = findTarget(latest.current.highlight);
      targetRef.current = el;
      let next: Box | null = null;
      if (el && el.isConnected) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 || r.height > 0) {
          next = { top: r.top - PAD, left: r.left - PAD, width: r.width + PAD * 2, height: r.height + PAD * 2 };
          if (scrolledKeyRef.current !== key) {
            scrolledKeyRef.current = key;
            const offscreen = r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth;
            if (offscreen) el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
          }
        }
      }
      if (!sameBox(prev, next)) {
        prev = next;
        setBox(next);
      }
      const isMissing = !next && performance.now() - startedAt > MISSING_AFTER_MS;
      if (isMissing !== prevMissing) {
        prevMissing = isMissing;
        setMissing(isMissing);
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [key]);

  useEffect(() => {
    const h = cardRef.current?.offsetHeight;
    if (h && Math.abs(h - cardH) > 1) setCardH(h);
  });

  useEffect(() => {
    const onResize = () => setVp(readViewport());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const apply = useCallback(
    (next: WayfinderHighlight | null) => latest.current.onHighlightChange(next),
    [],
  );

  const dismiss = useCallback(async () => {
    setBusy(true);
    try {
      const s = await wayfinderApi.clear();
      apply(s.highlight);
    } catch {
      apply(null);
    } finally {
      setBusy(false);
    }
  }, [apply]);

  const ack = useCallback(
    async (via: 'target' | 'next') => {
      const cur = latest.current;
      if (ackedKeyRef.current === cur.key) return;
      ackedKeyRef.current = cur.key;
      setBusy(true);
      try {
        const s = await wayfinderApi.ack(cur.highlight.targetId, via);
        const stillSame = s.highlight && highlightKey(s.highlight) === cur.key;
        if (via === 'next' && stillSame && cur.highlight.source === 'external') {
          // External highlights don't auto-advance: "Got it" closes it (the LLM already saw the ack).
          const cleared = await wayfinderApi.clear();
          apply(cleared.highlight);
        } else {
          if (stillSame) ackedKeyRef.current = null; // allow another ack for a highlight that stays put
          apply(s.highlight);
        }
      } catch {
        ackedKeyRef.current = null;
      } finally {
        setBusy(false);
      }
    },
    [apply],
  );

  // Clicking the highlighted control acks without blocking or altering the click itself.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const el = targetRef.current;
      if (el && e.target instanceof Node && el.contains(e.target)) void ack('target');
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [ack]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        void dismiss();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [dismiss]);

  const pos = placeCard(box, highlight.placement, cardH, vp);
  const cardW = Math.min(CARD_W, vp.w - 24);
  const total = highlight.totalSteps;
  const stepNo = highlight.stepIndex !== null ? highlight.stepIndex + 1 : null;
  const isLastTourStep = highlight.source === 'tour' && total !== null && stepNo !== null && stepNo >= total;
  const nextLabel = highlight.source === 'tour' && !isLastTourStep ? 'Next' : 'Got it';

  // Outside of the page: that one is zoomed with the text size, and the places here are those of the window.
  // Without a page (the smoke test renders to text) there is nothing to attach to.
  const attach = typeof document === 'undefined' ? (node: JSX.Element) => node : (node: JSX.Element) => createPortal(node, document.body);
  return attach(
    <div className="zf-wf-root" aria-live="polite">
      <style>{OVERLAY_CSS}</style>
      {box ? (
        <>
          <div className="zf-wf-dim" style={{ top: 0, left: 0, right: 0, height: Math.max(0, box.top) }} />
          <div className="zf-wf-dim" style={{ top: box.top + box.height, left: 0, right: 0, bottom: 0 }} />
          <div className="zf-wf-dim" style={{ top: box.top, left: 0, width: Math.max(0, box.left), height: box.height }} />
          <div className="zf-wf-dim" style={{ top: box.top, left: box.left + box.width, right: 0, height: box.height }} />
          <div className="zf-wf-ring" style={{ top: box.top, left: box.left, width: box.width, height: box.height }} />
          <div
            className="zf-wf-pointer"
            style={{
              top: Math.max(4, box.top - 30),
              left: Math.min(vp.w - 104, Math.max(4, box.left + box.width - 60)),
            }}
          >
            <span className="zf-wf-pointer-dot" />
            Click here
          </div>
        </>
      ) : null}

      <div
        ref={cardRef}
        className="zf-wf-card"
        role="dialog"
        aria-label={`Wayfinder: ${highlight.title}`}
        style={{ top: pos.top, left: pos.left, width: cardW }}
      >
        <div className="zf-wf-meta">
          {highlight.badge ? <span className="zf-wf-badge">{highlight.badge}</span> : null}
          {stepNo !== null && total !== null ? (
            <span className="zf-wf-step">
              Step {stepNo} of {total}
            </span>
          ) : null}
        </div>
        {total !== null && stepNo !== null ? (
          <div className="zf-wf-progress" aria-hidden="true">
            <span style={{ width: `${Math.min(100, (stepNo / total) * 100)}%` }} />
          </div>
        ) : null}
        <h4 className="zf-wf-title">{highlight.title}</h4>
        <p className="zf-wf-body">{highlight.body}</p>
        {highlight.actionHint ? (
          <div className="zf-wf-hint">
            <span className="zf-wf-hint-label">Where to click</span>
            <span>{highlight.actionHint}</span>
          </div>
        ) : null}
        {missing ? (
          <p className="zf-wf-missing">
            This control isn't on screen right now. Follow the hint above, or press {nextLabel} to continue.
          </p>
        ) : null}
        <div className="zf-wf-actions">
          <button type="button" className="zf-wf-btn ghost" disabled={busy} onClick={() => void dismiss()}>
            Dismiss (Esc)
          </button>
          <button type="button" className="zf-wf-btn primary" disabled={busy} onClick={() => void ack('next')}>
            {nextLabel}
          </button>
        </div>
      </div>
    </div>,
  );
}

const OVERLAY_CSS = `
.zf-wf-root { position: fixed; inset: 0; z-index: 9000; pointer-events: none; }
.zf-wf-dim { position: fixed; background: rgba(5, 7, 11, 0.62); transition: all 160ms ease-out; }
.zf-wf-ring {
  position: fixed; border-radius: 10px; border: 2px solid #ff5a36;
  box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.55), 0 0 22px 4px rgba(255, 90, 54, 0.55), inset 0 0 14px rgba(56, 189, 248, 0.25);
  animation: zf-wf-glow 1.6s ease-in-out infinite; transition: top 160ms ease-out, left 160ms ease-out, width 160ms ease-out, height 160ms ease-out;
}
@keyframes zf-wf-glow {
  0%, 100% { border-color: #ff5a36; box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.5), 0 0 18px 3px rgba(255, 90, 54, 0.5), inset 0 0 12px rgba(56, 189, 248, 0.2); }
  50% { border-color: #38bdf8; box-shadow: 0 0 0 5px rgba(255, 90, 54, 0.45), 0 0 30px 8px rgba(56, 189, 248, 0.55), inset 0 0 18px rgba(255, 90, 54, 0.25); }
}
.zf-wf-pointer {
  position: fixed; display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px;
  background: #ff5a36; color: #fff; font-size: 11.5px; font-weight: 700; letter-spacing: 0.02em; white-space: nowrap;
  box-shadow: 0 4px 14px rgba(255, 90, 54, 0.45); animation: zf-wf-bob 1.2s ease-in-out infinite;
}
.zf-wf-pointer-dot { width: 7px; height: 7px; border-radius: 50%; background: #fff; animation: zf-wf-ping 1.2s ease-out infinite; }
@keyframes zf-wf-bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-4px); } }
@keyframes zf-wf-ping { 0% { box-shadow: 0 0 0 0 rgba(255,255,255,0.8); } 100% { box-shadow: 0 0 0 8px rgba(255,255,255,0); } }
.zf-wf-card {
  position: fixed; pointer-events: auto; box-sizing: border-box; padding: 14px 16px; border-radius: 12px;
  background: rgba(14, 17, 24, 0.97); border: 1px solid rgba(56, 189, 248, 0.35); color: #e6e9ef;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 90, 54, 0.15);
  display: flex; flex-direction: column; gap: 8px; transition: top 180ms ease-out, left 180ms ease-out;
}
.zf-wf-meta { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
.zf-wf-badge {
  font-size: 11px; font-weight: 800; letter-spacing: 0.08em; padding: 3px 8px; border-radius: 6px;
  color: #ff5a36; background: rgba(255, 90, 54, 0.12); border: 1px solid rgba(255, 90, 54, 0.35);
}
.zf-wf-step { font-size: 11px; color: #38bdf8; font-weight: 650; margin-left: auto; }
.zf-wf-progress { height: 3px; border-radius: 3px; background: rgba(255,255,255,0.08); overflow: hidden; }
.zf-wf-progress > span { display: block; height: 100%; background: linear-gradient(90deg, #ff5a36, #38bdf8); transition: width 200ms ease-out; }
.zf-wf-title { margin: 2px 0 0; font-size: 14.5px; font-weight: 700; color: #fff; }
.zf-wf-body { margin: 0; font-size: 12.5px; line-height: 1.5; color: #b9c0cc; }
.zf-wf-hint {
  display: flex; flex-direction: column; gap: 2px; padding: 8px 10px; border-radius: 8px; font-size: 12px; color: #e6e9ef;
  background: rgba(56, 189, 248, 0.08); border-left: 3px solid #38bdf8;
}
.zf-wf-hint-label { font-size: 11px; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; color: #38bdf8; }
.zf-wf-missing { margin: 0; font-size: 11.5px; color: #facc15; }
.zf-wf-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
.zf-wf-btn { font: inherit; font-size: 12px; font-weight: 650; padding: 6px 12px; border-radius: 8px; cursor: pointer; border: 1px solid transparent; }
.zf-wf-btn:disabled { opacity: 0.6; cursor: default; }
.zf-wf-btn.ghost { background: transparent; color: #b9c0cc; border-color: rgba(255,255,255,0.14); }
.zf-wf-btn.ghost:hover:not(:disabled) { color: #fff; border-color: rgba(255,255,255,0.3); }
.zf-wf-btn.primary { background: #ff5a36; color: #fff; }
.zf-wf-btn.primary:hover:not(:disabled) { background: #ff6f4f; }
@media (prefers-reduced-motion: reduce) {
  .zf-wf-ring, .zf-wf-pointer, .zf-wf-pointer-dot { animation: none; }
}
`;
