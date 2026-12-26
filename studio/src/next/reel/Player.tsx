/** The whole reel, played without making it first: two videos take turns, so the next piece is ready when its turn comes. */
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type Ref } from 'react';
import { useStudio } from '../../state/studioState';
import { applyMediaVolumeBoost, resumeAudioBooster } from '../../utils/audioBoost';
import { mmss, thumb } from '../lib';
import { Icon, IconBtn } from '../ui';
import { lenOf, totalOf, type Piece, type Reel } from './model';

export interface PlayerKeys { toggle: () => void; play: (key: string) => void; look: (key: string, sec: number) => void }
const TITLE_SEC = 2.6;
const clipUrl = (id: string, way: 'stream' | 'proxy'): string => `/api/clips/${encodeURIComponent(id)}/${way}`;

export function Player({ reel, keys, onPiece }: { reel: Reel; keys: Ref<PlayerKeys>; onPiece: (key: string) => void }) {
  const { volumePct, setVolumePct, previewsPaused } = useStudio();
  const { pieces, music } = reel;
  const a = useRef<HTMLVideoElement | null>(null);
  const b = useRef<HTMLVideoElement | null>(null);
  const song = useRef<HTMLAudioElement | null>(null);
  const live = useRef(0);
  const [face, setFace] = useState(0);
  const [cur, setCur] = useState(0);
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [bad, setBad] = useState(false);
  const [muted, setMuted] = useState(false);
  const st = useRef({ i: 0, pieces, want: false, looking: false });
  st.current.pieces = pieces;
  const total = totalOf(reel);
  const starts = useMemo(() => { let t = 0; return pieces.map((p) => { const s = t; t += lenOf(p); return s; }); }, [pieces]);
  const raw = useMemo(() => pieces.reduce((s, p) => s + lenOf(p), 0), [pieces]);
  const deck = useCallback((n: number) => (n % 2 ? b.current : a.current), []);

  /** Puts one second of a recording on a video. The same recording stays loaded and only jumps. */
  const put = useCallback((v: HTMLVideoElement | null, p: Piece | undefined, sec?: number) => {
    if (!v || !p) return;
    const to = sec ?? p.startSec;
    v.dataset.to = String(to);
    v.defaultPlaybackRate = p.speed;
    v.playbackRate = p.speed;
    if (v.dataset.clip !== p.clipId) {
      v.dataset.clip = p.clipId;
      v.dataset.way = 'stream';
      v.src = clipUrl(p.clipId, 'stream');
    } else if (v.readyState >= 1 && Math.abs(v.currentTime - to) > 0.04) v.currentTime = to;
  }, []);
  const go = useCallback((i: number, sec?: number, play = st.current.want) => {
    const l = st.current.pieces;
    if (!l[i]) return;
    st.current = { ...st.current, i, want: play, looking: false };
    setCur(i);
    setBad(false);
    const v = deck(live.current);
    put(v, l[i], sec);
    deck(live.current + 1)?.pause();
    put(deck(live.current + 1), l[i + 1]);
    if (play) { resumeAudioBooster(); void v?.play().catch(() => {}); } else v?.pause();
    setPlaying(play);
  }, [deck, put]);
  const next = useCallback(() => {
    const l = st.current.pieces;
    const i = st.current.i + 1;
    if (!l[i]) {
      if (song.current) song.current.currentTime = 0;
      setAt(0);
      return go(0, undefined, false);
    }
    const old = deck(live.current);
    live.current = (live.current + 1) % 2;
    setFace(live.current);
    const v = deck(live.current);
    st.current.i = i;
    setCur(i);
    setAt(0);
    setBad(false);
    put(v, l[i]);
    void v?.play().catch(() => {});
    old?.pause();
    put(old, l[i + 1]);
  }, [deck, go, put]);

  const toggle = useCallback(() => {
    const v = deck(live.current);
    if (!v || previewsPaused || !st.current.pieces.length) return;
    if (st.current.want) { st.current.want = false; v.pause(); return setPlaying(false); }
    const p = st.current.pieces[st.current.i];
    if (!p) return go(0, undefined, true);
    const inside = !st.current.looking && v.currentTime >= p.startSec - 0.1 && v.currentTime < p.endSec - 0.05;
    go(st.current.i, inside ? v.currentTime : undefined, true);
  }, [deck, go, previewsPaused]);
  useImperativeHandle(keys, () => ({
    toggle,
    play: (key) => { const i = st.current.pieces.findIndex((p) => p.key === key); if (i >= 0) go(i, undefined, !previewsPaused); },
    look: (key, sec) => {
      const i = st.current.pieces.findIndex((p) => p.key === key);
      if (i < 0 || previewsPaused) return;
      if (st.current.i !== i || st.current.want) go(i, sec, false);
      st.current.looking = true;
      put(deck(live.current), st.current.pieces[i], sec);
    },
  }), [deck, go, previewsPaused, put, toggle]);

  // The clock: watches for the end of a piece as often as the screen is drawn.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const v = deck(live.current);
      const p = st.current.pieces[st.current.i];
      if (!v || !p || v.dataset.clip !== p.clipId || v.readyState < 1 || v.seeking) return;
      setAt(Math.max(0, (v.currentTime - p.startSec) / p.speed));
      if (v.currentTime >= p.endSec - 0.02 || v.ended) next();
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, deck, next]);

  // The reel was changed: stay on the piece that is shown, and have the right next one ready.
  const shape = pieces.map((p) => `${p.key}:${p.startSec}:${p.endSec}:${p.speed}`).join();
  const shownKey = useRef<string | null>(null);
  useEffect(() => {
    if (!pieces.length || previewsPaused) return;
    const same = pieces.findIndex((p) => p.key === shownKey.current);
    if (same >= 0 && (st.current.looking || st.current.want)) {
      st.current.i = same;
      setCur(same);
      const v = deck(live.current);
      if (v) v.playbackRate = pieces[same]!.speed;
      return put(deck(live.current + 1), pieces[same + 1]);
    }
    setAt(0);
    go(same >= 0 ? same : Math.min(st.current.i, pieces.length - 1));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape, previewsPaused]);
  const piece = pieces[cur];
  useEffect(() => { shownKey.current = piece?.key ?? null; if (piece) onPiece(piece.key); }, [piece?.key, onPiece]);
  useEffect(() => {
    if (!previewsPaused) return;
    st.current.want = false;
    a.current?.pause();
    b.current?.pause();
    setPlaying(false);
  }, [previewsPaused]);
  // Leaving the page lets go of the recordings.
  useEffect(() => {
    const l = [a.current, b.current];
    return () => l.forEach((v) => { if (v) { v.pause(); delete v.dataset.clip; v.removeAttribute('src'); v.load(); } });
  }, []);

  const base = music ? music.game : 1;
  useEffect(() => {
    for (const v of [a.current, b.current]) applyMediaVolumeBoost(v, volumePct * base, muted || reel.sound === 'none');
    if (song.current) { song.current.volume = Math.min(1, (volumePct / 100) * (music?.volume ?? 0)); song.current.muted = muted; }
  }, [volumePct, base, muted, music?.volume, music?.id, reel.sound]);
  useEffect(() => {
    const s = song.current;
    if (!s || !music) return;
    if (!playing || waiting) return s.pause();
    const t = (starts[st.current.i] ?? 0) + at;
    if (s.duration && Math.abs((t % s.duration) - s.currentTime) > 0.6) s.currentTime = t % s.duration;
    void s.play().catch(() => {});
  // Only when the playing starts or stops: a song that is put right all the time stutters.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, waiting, music?.id]);

  const seek = (t: number) => {
    let i = starts.length - 1;
    while (i > 0 && starts[i]! > t) i -= 1;
    const p = pieces[i];
    if (!p || previewsPaused) return;
    const into = Math.min(t - starts[i]!, lenOf(p) - 0.05);
    setAt(into);
    go(i, p.startSec + into * p.speed);
    if (song.current?.duration) song.current.currentTime = t % song.current.duration;
  };
  const failed = (v: HTMLVideoElement) => {
    if (!v.dataset.clip) return;
    if (v.dataset.way === 'stream') { v.dataset.way = 'proxy'; v.src = clipUrl(v.dataset.clip, 'proxy'); return; }
    delete v.dataset.clip; // the next try starts from the beginning
    if (v === deck(live.current)) { st.current.want = false; setPlaying(false); setBad(true); }
  };
  const video = (n: 0 | 1) => (
    <video ref={n ? b : a} className={face === n ? 'on' : ''} playsInline preload="auto" onClick={toggle}
      onLoadedMetadata={(e) => {
        const v = e.currentTarget;
        v.currentTime = Number(v.dataset.to ?? 0);
        if (v === deck(live.current) && st.current.want) void v.play().catch(() => {});
      }}
      onWaiting={(e) => { if (e.currentTarget === deck(live.current)) setWaiting(true); }}
      onSeeked={(e) => { if (e.currentTarget === deck(live.current)) setWaiting(false); }}
      onPlaying={(e) => { if (e.currentTarget === deck(live.current)) setWaiting(false); }}
      onError={(e) => failed(e.currentTarget)} />
  );
  const t = Math.min(raw, (starts[cur] ?? 0) + at);
  const pic = piece ? thumb(piece.clipId, piece.picSec) : '';
  const title = reel.title.trim();
  return (
    <div className="rl-play">
      <div className={`rl-stage ${reel.preset === 'shorts_9x16' ? 'up' : ''} ${reel.cross ? 'fade' : ''}`}>
        <div className="rl-frame" style={{ '--pic': `url("${pic}")` } as CSSProperties}>
          {video(0)}{video(1)}
          {title && t < TITLE_SEC && <b className="rl-title" style={{ opacity: playing ? Math.max(0, Math.min(1, t / 0.3, (TITLE_SEC - t) / 0.5)) : 1 }}>{title}</b>}
          {previewsPaused ? <p className="rl-msg">The video plays here when your game is closed.</p> : bad ? <p className="rl-msg">This recording cannot be played. Take the clip out, or try again later.</p> : null}
          {!playing && !previewsPaused && !bad && <button type="button" className={`rl-go ${title && t < TITLE_SEC ? 'low' : ''}`} aria-label="Play the reel" onClick={toggle}><Icon n="play" /></button>}
        </div>
      </div>
      {music && <audio ref={song} key={music.id} src={`/api/reel-music/${encodeURIComponent(music.id)}`} loop preload="auto" />}
      <div className="row rl-ctl">
        <IconBtn n={playing ? 'pause' : 'play'} label={playing ? 'Pause (Space)' : 'Play the reel (Space)'} disabled={previewsPaused} onClick={toggle} />
        <span className="rl-time">{mmss(t)} <span className="dim">of {mmss(total)}</span></span>
        <div className="rl-bar">
          <div aria-hidden="true">{pieces.map((p, i) => <i key={p.key} className={i === cur ? 'on' : ''} style={{ flexGrow: lenOf(p) }} />)}</div>
          <input type="range" min={0} max={raw || 1} step={0.05} value={t} aria-label="Place in the reel" aria-valuetext={mmss(t)} onChange={(e) => seek(Number(e.target.value))} />
        </div>
        <IconBtn n={muted ? 'mute' : 'sound'} label={muted ? 'Sound on' : 'Sound off'} onClick={() => setMuted((m) => !m)} />
        <input type="range" min={0} max={300} step={5} value={volumePct} aria-label="Volume" title={`Volume ${volumePct}%, only for listening here`} onChange={(e) => setVolumePct(Number(e.target.value))} />
      </div>
    </div>
  );
}
