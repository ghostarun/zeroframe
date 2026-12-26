/** Archived matches: what the server knows, the jobs that run, and the question before a match goes in. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useStudio } from '../../state/studioState';
import type { MatchSummary } from '../../types';
import { gameName, plural, size } from '../lib';

export interface ArchivedClip { name: string; kept: boolean; death: boolean; note: string; startSec: number; endSec: number; video: number; picture: string | null }
export interface ArchiveItem {
  id: string; matchId: string; game: string; mapName: string | null; title: string; hero: string | null; result: string | null; score: string | null;
  stats: Record<string, number | null> | null; startedAt: string; durationSec: number; notes: string | null; archivedAt: string;
  originalBytes: number; archivedBytes: number; shrunk: boolean; quality: 'small' | 'sharp';
  videos: Array<{ file: string; durationSec: number }>; clips: ArchivedClip[]; overview: Array<{ sec: number; video: number; picture: string }>;
  folder: string; reachable: boolean;
}
export interface ArchiveJob {
  matchId: string; title: string; state: 'queued' | 'shrinking' | 'checking' | 'saving' | 'failed'; progress: number; waiting: boolean; error: string | null; sizeBytes: number;
}
export interface ArchiveState {
  items: ArchiveItem[]; jobs: ArchiveJob[]; folder: string;
  totals: { count: number; archivedBytes: number; savedBytes: number };
  expected: { small: number; sharp: number };
}

async function call<T>(method: string, url = '', body?: unknown): Promise<T> {
  const res = await fetch(`/api/archive${url}`, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !data) throw new Error(data?.error || 'ZeroFrame did not answer. Try again.');
  return data;
}
export const archiveApi = {
  get: () => call<ArchiveState>('GET'),
  jobs: () => call<{ jobs: ArchiveJob[] }>('GET', '/jobs'),
  add: (matchIds: string[]) => call<{ queued: string[]; skipped: Array<{ matchId: string; reason: string }> }>('POST', '', { matchIds }),
  cancel: (matchId: string) => call('POST', `/jobs/${encodeURIComponent(matchId)}/cancel`),
  restore: (id: string) => call<{ matchId: string }>('POST', `/${id}/restore`),
  remove: (id: string) => call<{ freedBytes: number }>('DELETE', `/${id}`),
};
export const pictureUrl = (i: ArchiveItem, name: string): string => `/api/archive/${i.id}/pictures/${name}`;
export const videoUrl = (i: ArchiveItem, n: number): string => `/api/archive/${i.id}/video/${n}`;
export const archiveName = (i: ArchiveItem): string => i.mapName?.trim() || i.title || gameName(i.game);

export function jobText(j: ArchiveJob): string {
  if (j.state === 'failed') return j.error ?? 'It did not work. The match stays as it is.';
  if (j.waiting) return 'Goes on when no game is open';
  const pct = `${Math.round(j.progress * 100)}%`;
  return j.state === 'shrinking' ? `Making it smaller, ${pct}` : j.state === 'checking' ? `Checking the copy, ${pct}` : j.state === 'saving' ? 'Taking the pictures' : 'Waiting for its turn';
}

const onJobs = (fn: (jobs: ArchiveJob[]) => void): (() => void) => {
  const on = (e: Event) => {
    const { jobs } = ((e as CustomEvent).detail ?? {}) as { jobs?: ArchiveJob[] };
    if (jobs) fn(jobs);
  };
  window.addEventListener('zf:archive', on);
  return () => window.removeEventListener('zf:archive', on);
};

/** Only the jobs, for the list of matches. */
export function useArchiveJobs(): ArchiveJob[] {
  const { engineLost } = useStudio();
  const [jobs, setJobs] = useState<ArchiveJob[]>([]);
  useEffect(() => {
    if (!engineLost) archiveApi.jobs().then((r) => setJobs(r.jobs), () => {});
    return onJobs(setJobs);
  }, [engineLost]);
  return jobs;
}

export function useArchive() {
  const { engineLost } = useStudio();
  const [state, setState] = useState<ArchiveState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const count = useRef(0);
  const load = useCallback(async () => {
    try {
      const next = await archiveApi.get();
      count.current = next.jobs.length;
      setState(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The archive could not be loaded.');
    }
  }, []);
  useEffect(() => { if (!engineLost) void load(); }, [load, engineLost]);
  useEffect(() => onJobs((jobs) => {
    setState((s) => (s ? { ...s, jobs } : s));
    // A match is done, or one came back.
    if (jobs.length !== count.current || jobs.length === 0) void load();
    count.current = jobs.length;
  }), [load]);
  return { state, error, load };
}

/** Asks first, because the full-size video is gone afterwards. True when something was put in. */
export function useArchiveThem() {
  const { askConfirm, notify, notifyError } = useStudio();
  return useCallback(async (matches: MatchSummary[]): Promise<boolean> => {
    if (!matches.length) return false;
    try {
      const { expected } = await archiveApi.get();
      const s = (await (await fetch('/api/settings')).json()) as { settings?: { archiveQuality?: 'small' | 'sharp' } };
      const bytes = matches.reduce((n, m) => n + m.total_size_bytes, 0);
      const one = matches.length === 1;
      const yes = await askConfirm({
        title: `Archive ${plural(matches.length, 'match')}?`,
        message: `${size(bytes)} becomes about ${size(bytes * expected[s.settings?.archiveQuality ?? 'sharp'])}. Clip names, notes, stats and pictures stay visible in Archive. You can watch ${one ? 'the match' : 'the matches'} there or bring ${one ? 'it' : 'them'} back. Until then ${one ? 'it is' : 'they are'} not in Matches, Clips or your win count. The full-size video is deleted once the small copy is checked, so the picture stays a little softer for good. It runs while no game is open.`,
        confirmLabel: 'Archive',
      });
      if (!yes) return false;
      const res = await archiveApi.add(matches.map((m) => m.id));
      const why = res.skipped[0]?.reason;
      notify(`${res.queued.length ? `Archiving ${plural(res.queued.length, 'match')}. You can go on using ZeroFrame.` : 'Nothing was archived.'}${why ? ` ${res.skipped.length} left out: ${why}` : ''}`, why ? 'accent' : 'mint');
      return res.queued.length > 0;
    } catch (err) {
      notifyError(err, 'The matches could not be archived.');
      return false;
    }
  }, [askConfirm, notify, notifyError]);
}

/** Which of the two lists the Matches page shows. */
export const view = { now: 'library' as 'library' | 'archive' };
