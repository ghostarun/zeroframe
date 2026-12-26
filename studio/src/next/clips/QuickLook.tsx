/** One clip, played in a loop next to the list, with everything you can do with it. */
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { api } from '../../api';
import { useFullscreenStage } from '../../components/FullscreenVideoOverlay';
import { useStudio } from '../../state/studioState';
import { applyMediaVolumeBoost, resumeAudioBooster } from '../../utils/audioBoost';
import { clock, gameName, nightName, nightOf, plural, resultClass, resultOf, resultText } from '../lib';
import { backdropVideo } from '../look';
import { lengthOf, picOf, type ShelfClip } from '../shelf';
import { Btn, GameLogo, Icon, IconBtn, Item, Pop } from '../ui';
import { MAX_TAGS, presetName, type ClipActions } from './actions';
import { lengthText } from './Grid';
import { cleanTag, ReelMenu, ShareMenu, useTags } from './menus';

export interface QuickLookKeys { toggle: () => void; mute: () => void; full: () => void }

const MUTED = 'zn_clips_muted';
const wasMuted = (): boolean => { try { return window.localStorage.getItem(MUTED) === '1'; } catch { return false; } };

type Stage = 'loading' | 'ready' | 'missing' | 'later' | 'bad';
const STAGE_TEXT: Partial<Record<Stage, readonly [string, string]>> = {
  missing: ['The video file is missing', 'It was moved or deleted outside ZeroFrame. Name, note and tags are still here.'],
  later: ['Playable after your game', 'This video needs a copy that can be played here. It is made when your game is closed.'],
  bad: ['This video cannot be played here', 'Show the file and open it with another player.'],
};

function Player({ c, keys }: { c: ShelfClip; keys: Ref<QuickLookKeys> }) {
  const { volumePct, setVolumePct } = useStudio();
  const video = useRef<HTMLVideoElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const { isFullscreen, toggleFullscreen } = useFullscreenStage(box);
  const [muted, setMutedRaw] = useState(wasMuted);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const [proxyFor, setProxyFor] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>(c.mediaAvailable ? 'loading' : 'missing');
  const [percent, setPercent] = useState<number | null>(null);
  const cur = useRef(c);
  cur.current = c;
  const proxy = proxyFor === c.clipId;
  const len = Math.max(0.1, lengthOf(c));

  const setMuted = useCallback((m: boolean) => {
    setMutedRaw(m);
    try { window.localStorage.setItem(MUTED, m ? '1' : '0'); } catch { /* not remembered then */ }
  }, []);
  const seek = useCallback((sec: number) => {
    const v = video.current;
    if (!v) return;
    v.currentTime = cur.current.startSec + sec;
    setAt(sec);
  }, []);
  const play = useCallback(() => {
    resumeAudioBooster();
    void video.current?.play().catch(() => { /* the button is still there */ });
  }, []);
  const toggle = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (v.paused) play();
    else v.pause();
  }, [play]);
  useImperativeHandle(keys, () => ({ toggle, mute: () => setMuted(!muted), full: () => void toggleFullscreen() }), [toggle, muted, setMuted, toggleFullscreen]);

  useEffect(() => { applyMediaVolumeBoost(video.current, volumePct, muted); }, [volumePct, muted, c.clipId, proxy, stage]);
  // Another clip of the same recording: the video is loaded already, so only jump.
  useEffect(() => {
    setAt(0);
    const v = video.current;
    if (!c.mediaAvailable) return setStage('missing');
    if (v && v.readyState >= 1) {
      setStage('ready');
      v.currentTime = c.startSec;
      play();
    } else setStage('loading');
  }, [c.id, c.startSec, c.mediaAvailable, play]);
  const vid = c.mediaAvailable && stage !== 'missing' && stage !== 'later' && stage !== 'bad';
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    backdropVideo(v);
    return () => {
      backdropVideo(null);
      v.pause();
    };
  }, [c.clipId, proxy, vid]);
  // A recording that was never played may need a one-time copy first. Say so, with its progress.
  useEffect(() => {
    if (stage !== 'loading') return;
    setPercent(null);
    const t = window.setInterval(() => {
      void api.getStreamProgress(c.clipId).then((r) => setPercent(r.preparing ? (r.percent ?? 0) : null)).catch(() => {});
    }, 1000);
    return () => window.clearInterval(t);
  }, [stage, c.clipId]);

  const failed = () => {
    if (proxy) return setStage('bad');
    const id = c.clipId;
    void api.getProxyMeta(id).then((m) => {
      if (cur.current.clipId !== id) return;
      if (m.status === 'READY') setProxyFor(id);
      else setStage(m.status === 'SOURCE_MISSING' ? 'missing' : m.status === 'DEFERRED_GAME_ACTIVE' ? 'later' : 'bad');
    }).catch(() => { if (cur.current.clipId === id) setStage('bad'); });
  };
  const text = STAGE_TEXT[stage];
  return (
    <>
      <div ref={box} className={`cl-stage ${isFullscreen ? 'full' : ''}`} onDoubleClick={() => void toggleFullscreen()}>
        {vid ? (
          <video
            key={`${c.clipId}${proxy ? 'p' : ''}`}
            ref={video}
            src={`/api/clips/${encodeURIComponent(c.clipId)}/${proxy ? 'proxy' : 'stream'}`}
            poster={picOf(c, 480)}
            preload="auto"
            playsInline
            muted={muted}
            onClick={toggle}
            onLoadedMetadata={(e) => { e.currentTarget.currentTime = cur.current.startSec; setStage('ready'); play(); }}
            onError={failed}
            onPlay={() => { setPlaying(true); applyMediaVolumeBoost(video.current, volumePct, muted); }}
            onPause={() => setPlaying(false)}
            onEnded={() => { seek(0); play(); }}
            onTimeUpdate={(e) => {
              const t = e.currentTarget.currentTime;
              const { startSec, endSec } = cur.current;
              if (t >= endSec - 0.02 || t < startSec - 1) seek(0);
              else setAt(Math.max(0, t - startSec));
            }}
          />
        ) : <img src={picOf(c, 480)} alt="" onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} />}
        {text && <div className="cl-msg" role="status"><b>{text[0]}</b><p>{text[1]}</p></div>}
        {stage === 'loading' && percent !== null && <div className="cl-wait" role="status">Getting the video ready, {Math.round(percent)}%</div>}
        {isFullscreen && <div className="cl-fs"><Btn size="sm" onClick={() => void toggleFullscreen()}>Leave full screen <kbd>Esc</kbd></Btn></div>}
      </div>
      <input
        type="range" className="cl-scrub" min={0} max={len} step={0.05} value={Math.min(at, len)} disabled={stage !== 'ready'}
        style={{ '--at': `${Math.min(100, (at / len) * 100)}%` } as React.CSSProperties}
        aria-label="Place in the clip" aria-valuetext={`${at.toFixed(1)} of ${len.toFixed(1)} seconds`} onChange={(e) => seek(Number(e.target.value))}
      />
      <div className="row cl-ctl">
        <IconBtn n={playing ? 'pause' : 'play'} label={playing ? 'Pause (Space)' : 'Play (Space)'} disabled={stage !== 'ready'} onClick={toggle} />
        <span className="dim cl-time">{lengthText(at)} of {lengthText(len)}</span>
        <span className="sp" />
        <IconBtn n={muted ? 'mute' : 'sound'} label={muted ? 'Sound on (M)' : 'Sound off (M)'} onClick={() => setMuted(!muted)} />
        <input type="range" min={0} max={300} step={5} value={muted ? 0 : volumePct} aria-label="Volume" title={`Volume ${muted ? 0 : volumePct}%`} onChange={(e) => { setVolumePct(Number(e.target.value)); setMuted(Number(e.target.value) === 0); }} />
        <IconBtn n="full" label="Full screen (F)" disabled={stage !== 'ready'} onClick={() => void toggleFullscreen()} />
      </div>
    </>
  );
}

/** A text that is saved when you leave the field. Escape brings the old one back. */
function useDraft(value: string, save: (v: string) => void) {
  const [text, setText] = useState(value);
  const now = useRef({ text, value, save });
  now.current = { text, value, save };
  useEffect(() => setText(value), [value]);
  const commit = useCallback(() => {
    const n = now.current;
    if (n.text.trim() !== n.value.trim()) n.save(n.text.trim());
  }, []);
  // The page can be left without the field losing the focus first.
  useEffect(() => () => commit(), [commit]);
  return { text, setText, commit, reset: () => { now.current.text = now.current.value; setText(now.current.value); } };
}

function Details({ c, act }: { c: ShelfClip; act: ClipActions }) {
  const name = useDraft(c.name ?? '', (v) => void act.edit(c, { name: v || null }, v ? 'Name saved.' : 'Name taken off.'));
  const note = useDraft(c.note, (v) => void act.edit(c, { note: v }, v ? 'Note saved.' : 'Note deleted.'));
  const [tag, setTag] = useState('');
  const used = useTags().filter(([t]) => !c.tags.includes(t));
  const typed = cleanTag(tag);
  const ideas = (typed ? used.filter(([t]) => t.startsWith(typed)) : used).slice(0, 4);
  const add = (t: string) => {
    setTag('');
    if (t && !c.tags.includes(t) && c.tags.length < MAX_TAGS) void act.edit(c, { tags: [...c.tags, t] });
  };
  return (
    <>
      <input
        type="text" className="cl-name" value={name.text} maxLength={120} placeholder={c.autoLabel} aria-label="Name" spellCheck={false}
        onChange={(e) => name.setText(e.target.value)} onBlur={name.commit}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); name.reset(); const el = e.currentTarget; requestAnimationFrame(() => el.blur()); } }}
      />
      <textarea
        className="cl-text" value={note.text} maxLength={4000} placeholder="Write anything that helps you find it again" aria-label="Note"
        onChange={(e) => note.setText(e.target.value)} onBlur={note.commit}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) e.currentTarget.blur(); else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); note.reset(); const el = e.currentTarget; requestAnimationFrame(() => el.blur()); } }}
      />
      <div className="cl-tags">
        {c.tags.map((t) => <button key={t} type="button" title="Take this tag off" aria-label={`Take the tag ${t} off`} onClick={() => void act.edit(c, { tags: c.tags.filter((x) => x !== t) }, `Tag “${t}” taken off.`)}><span>{t}</span><Icon n="x" /></button>)}
        <input
          type="text" value={tag} maxLength={32} placeholder="Add a tag" aria-label="Add a tag" onChange={(e) => setTag(e.target.value)} onBlur={() => add(typed)}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(typed); } else if (e.key === 'Escape' && tag) { e.stopPropagation(); setTag(''); } }}
        />
        {ideas.map(([t]) => <button key={t} type="button" className="s" onPointerDown={(e) => e.preventDefault()} onClick={() => add(t)}><span>{t}</span></button>)}
      </div>
    </>
  );
}

export function QuickLook(p: { c: ShelfClip; hero: string | null; act: ClipActions; keys: Ref<QuickLookKeys>; place: string; onStep: ((by: number) => void) | null; onClose: () => void }) {
  const { c, act } = p;
  const { openMoment, handleRevealFile, setExportsOpen } = useStudio();
  const result = resultOf(c);
  const night = nightOf(c.playedAt);
  return (
    <aside className="panel cl-look" aria-label="The clip">
      <div className="row cl-bar">
        <IconBtn n="up" label="Clip before (left arrow)" disabled={!p.onStep} onClick={() => p.onStep?.(-1)} />
        <IconBtn n="down" label="Next clip (right arrow)" disabled={!p.onStep} onClick={() => p.onStep?.(1)} />
        <span className="dim">{p.place}</span>
        <span className="sp" />
        <IconBtn n="pin" label={c.pinned ? 'Pinned at the top. Take the pin off (P)' : 'Pin at the top (P)'} on={c.pinned} onClick={() => void act.edit(c, { pinned: !c.pinned })} />
        <IconBtn n="x" label="Close (Esc)" onClick={p.onClose} />
      </div>
      <Player c={c} keys={p.keys} />
      <Details key={c.id} c={c} act={act} />
      <div className="cl-facts">
        <GameLogo game={c.game} name={gameName(c.game)} big />
        <div>
          <b>{[c.mapName ?? gameName(c.game), p.hero].filter(Boolean).join(', ')}</b>
          <span className="dim">{nightName(night)}, {clock(c.playedAt)}{result && <>, <span className={resultClass(result)}>{resultText(result).toLowerCase()}</span></>}{c.kind === 'file' && ', own file'}</span>
        </div>
        {c.exports.length > 0 && (
          <Pop label="Exports of this clip" width="25rem" button={(open, toggle) => <Btn size="sm" icon="file" onClick={toggle} aria-expanded={open} aria-haspopup="dialog">{plural(c.exports.length, 'export')}</Btn>}>
            {(close) => (
              <>
                {c.exports.slice(0, 6).map((e) => (
                  <div key={e.id} className="row cl-file">
                    <span>{presetName(e.preset)}<small>{e.actualMb != null ? `${e.actualMb.toFixed(1)} MB, ` : ''}{nightName(nightOf(e.createdAt))}</small></span>
                    <span className="sp" />
                    <Btn size="sm" onClick={() => { close(); void act.copyFile(e.id); }}>Copy</Btn>
                    <Btn size="sm" onClick={() => { close(); handleRevealFile(e.outputPath); }}>Show</Btn>
                  </div>
                ))}
                <Item onClick={() => { close(); setExportsOpen(true); }}>All exports and files</Item>
              </>
            )}
          </Pop>
        )}
      </div>
      <div className="row cl-do">
        <ShareMenu clips={[c]} act={act} />
        {c.matchId && <Btn onClick={() => void openMoment({ matchId: c.matchId, clipId: c.clipId, start: c.startSec, end: c.endSec, shelfId: c.id })}>Show in the match</Btn>}
        <ReelMenu clips={[c]} act={act} />
        <Pop label="More" width="19rem" button={(open, toggle) => <IconBtn n="more" label="More" size={undefined} aria-expanded={open} aria-haspopup="dialog" onClick={toggle} />}>
          {(close) => (
            <>
              <Item hint="By moment, map and hero" onClick={() => { close(); void act.autoname([c]); }}>Name it for me</Item>
              <Item onClick={() => { close(); void act.showFile(c); }}>{c.kind === 'file' ? 'Show the file in its folder' : 'Show the recording in its folder'}</Item>
              {c.kind === 'span' && <Item hint="It goes back to its match as a new clip" onClick={() => { close(); void act.unkeep([c]); }}>No longer keep</Item>}
              <Item danger right={<kbd>Del</kbd>} hint={c.kind === 'file' ? 'The video file waits in the bin for up to 7 days' : 'The recording of the match stays'} onClick={() => { close(); void act.remove([c]); }}>Delete</Item>
            </>
          )}
        </Pop>
      </div>
    </aside>
  );
}
