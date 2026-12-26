// Matches played together: confirm them, ask friends for a moment, watch it from every side.
import { Suspense, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { squadApi } from '../../squadApi';
import type { MomentSuggestion, SquadPerson, SquadStack, StacksResponse } from '../../squadApi';
import { gameName } from '../../utils/gameNames';
import { lazyPage } from '../../utils/lazyPage';
import type { PovClipItem } from '../SquadPovStudioModal';
import { Avatar, Empty, dayAndTime, errorText, formatDuration, nameList, parseTime, signedUrls } from './ui';
import type { Notify, RunFn } from './ui';

const SquadPovStudioModal = lazyPage(() => import('../SquadPovStudioModal'));

export function matchTitle(s: Pick<SquadStack, 'game' | 'mapName'>): string {
  return s.mapName || gameName(s.game);
}

export function othersIn(s: SquadStack, people: SquadPerson[], me: string | null): SquadPerson[] {
  return s.participants.filter((id) => id !== me).map((id) => people.find((p) => p.id === id)).filter((p): p is SquadPerson => !!p);
}

function AskPanel({ stack, busy, run, onAsked }: { stack: SquadStack; busy: string | null; run: RunFn; onAsked: () => void }) {
  const [moments, setMoments] = useState<MomentSuggestion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [time, setTime] = useState('');
  const start = Date.parse(stack.startedAt);

  useEffect(() => {
    let gone = false;
    squadApi.suggestMoments(stack.id).then((r) => { if (!gone) setMoments(r.moments); }).catch((e: unknown) => { if (!gone) setError(errorText(e)); });
    return () => { gone = true; };
  }, [stack.id]);

  const ask = async (label: string, momentUtc: string) => {
    const r = await run(
      `ask:${stack.id}`,
      () => squadApi.createMoment({ squadMatchId: stack.id, momentUtc, preSec: 15, postSec: 10, label }),
      'Asked. Your friends\u2019 views arrive when they agree and are not playing.',
    );
    if (r) onAsked();
  };
  const at = parseTime(time);
  const working = busy === `ask:${stack.id}`;
  return (
    <div className="sq-ask wide">
      <span className="sq-dim">Choose a moment. Every friend from this match is asked for their 25 seconds of it.</span>
      {error ? <span className="sq-bad">{error}</span> : null}
      {!moments && !error ? <span className="sq-dim">Looking through your recording…</span> : null}
      {moments?.length ? (
        <div className="sq-moments">
          {moments.map((m) => (
            <button key={`${m.kind}:${m.momentUtc}`} type="button" className="sq-btn small" disabled={working} onClick={() => void ask(m.label, m.momentUtc)}>
              {m.label}<span className="sq-dim sq-num">{formatDuration((Date.parse(m.momentUtc) - start) / 1000)}</span>
            </button>
          ))}
        </div>
      ) : null}
      {moments && !moments.length ? <span className="sq-dim">Your recording of this match has no marked moments. Type in the time instead.</span> : null}
      <form className="sq-row" onSubmit={(e) => { e.preventDefault(); if (at !== null) void ask(`At ${formatDuration(at) || '0:00'}`, new Date(start + at * 1000).toISOString()); }}>
        <label className="sq-row"><span className="sq-dim">Time in the match</span>
          <input className="sq-input" value={time} placeholder="5:30" onChange={(e) => setTime(e.target.value)} />
        </label>
        <button type="submit" className="sq-btn small" disabled={at === null || working}>Ask</button>
      </form>
    </div>
  );
}

interface Viewer { title: string; povs: PovClipItem[] }

export function TogetherTab({ data, me, busy, run, notify, confirm, reload, setAutoSend }: {
  data: StacksResponse;
  me: string | null;
  busy: string | null;
  run: RunFn;
  notify: Notify;
  confirm: (s: SquadStack) => void;
  reload: () => void;
  setAutoSend: (on: boolean) => void;
}) {
  const [asking, setAsking] = useState<string | null>(null);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const people = data.members ?? [];

  const watch = async (s: SquadStack, momentId: string) => {
    const povs = await run(`watch:${momentId}`, async () => {
      const { assets } = await squadApi.getMoment(momentId);
      return Promise.all(assets.slice(0, 4).map(async (a, i): Promise<PovClipItem> => {
        const owner = people.find((p) => p.id === a.uploaderId);
        return {
          assetId: a.id,
          memberName: a.uploaderId === me ? 'You' : owner?.displayName ?? `Friend ${i + 1}`,
          colorHex: owner?.colorHex,
          streamUrl: (await signedUrls(a.id, true)).streamUrl,
          durationSec: a.durationSec ?? 0,
          syncOffsetMs: a.syncOffsetMs,
        };
      }));
    });
    if (!povs) return;
    if (!povs.length) return notify('No views are here yet.');
    const label = s.moments?.find((m) => m.id === momentId)?.label;
    setViewer({ title: [matchTitle(s), label].filter(Boolean).join(', '), povs });
  };

  return (
    <>
      <p className="sq-lead">Matches you and your friends played together. Get their recordings and watch the same moment from every side.</p>
      {data.members === undefined ? (
        <Empty title="Your friend needs the new version">Matches you play together show up once ZeroFrame is up to date on the PC that runs this squad.</Empty>
      ) : !data.stacks.length ? (
        <Empty title="No match together yet">When you and a friend from this squad play the same match, it shows up here by itself. Both of you need ZeroFrame recording.</Empty>
      ) : (
        <div className="sq-list">
          {data.stacks.map((s) => {
            const others = othersIn(s, people, me);
            const mine = !!me && s.confirmedMemberIds.includes(me);
            const moments = s.moments ?? [];
            return (
              <article key={s.id} className="sq-item">
                <div>
                  <h3>{matchTitle(s)}</h3>
                  <div className="sq-row" style={{ marginTop: 6 }}>
                    <span className="sq-avs">{others.map((p) => <Avatar key={p.id} person={p} small />)}</span>
                    <span className="sq-dim">
                      {[s.mapName ? gameName(s.game) : null, dayAndTime(s.startedAt), others.length ? `with ${nameList(others.map((p) => p.displayName))}` : null].filter(Boolean).join(', ')}
                    </span>
                  </div>
                </div>
                {!mine ? (
                  <button type="button" className="sq-btn" disabled={busy === `confirm:${s.id}`} onClick={() => confirm(s)}>That was us</button>
                ) : !s.verified ? (
                  <span className="sq-dim">Waiting until a friend confirms too</span>
                ) : (
                  <button type="button" className="sq-btn" aria-expanded={asking === s.id} onClick={() => setAsking((a) => (a === s.id ? null : s.id))}>Ask for a moment</button>
                )}
                {asking === s.id ? <AskPanel stack={s} busy={busy} run={run} onAsked={() => { setAsking(null); reload(); }} /> : null}
                {moments.length ? (
                  <div className="sq-moments wide">
                    {moments.map((m) => {
                      const here = m.contributorIds?.length ?? m.assetIds.length;
                      return (
                        <button key={m.id} type="button" className="sq-btn small" disabled={!here || busy === `watch:${m.id}`} onClick={() => void watch(s, m.id)}>
                          {m.label || 'Moment'}
                          <span className="sq-dim">{here ? `watch ${here} of ${s.participants.length} views` : 'no view here yet'}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
      {data.members ? (
        <label className="sq-check" style={{ marginTop: 24 }}>
          <input type="checkbox" checked={data.autoSend} onChange={(e) => setAutoSend(e.target.checked)} />
          <span>Send my view without asking me<br /><span className="sq-dim">Only for matches I confirmed. Never with voice chat, and never while I play.</span></span>
        </label>
      ) : null}
      {viewer ? createPortal(
        <Suspense fallback={null}>
          <SquadPovStudioModal
            open
            title={viewer.title}
            povs={viewer.povs}
            onClose={() => setViewer(null)}
            onExportQuad={async (o) => {
              const out = await squadApi.exportQuadGrid({
                preset: o.preset,
                title: viewer.title,
                povs: viewer.povs.map((p) => ({ assetId: p.assetId, label: p.memberName, syncOffsetMs: o.offsetsMs[p.assetId] ?? 0, muted: o.mutedIds.includes(p.assetId) })),
              });
              return out.outputPath;
            }}
            onExportDirector={async (o) => {
              const out = await squadApi.exportDirectorCut({ format: o.format, cuts: o.cuts, title: viewer.title });
              return out.outputPath;
            }}
          />
        </Suspense>,
        document.body,
      ) : null}
    </>
  );
}
