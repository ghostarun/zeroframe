/** What can be done with kept clips. Everything that changes something says so and can be undone. */
import { useMemo, useRef } from 'react';
import { api } from '../../api';
import type { ExportPreset, ReelDraftRecord } from '../../types';
import { useStudio } from '../../state/studioState';
import { openDraft } from '../reel/model';
import { plural } from '../lib';
import { loadShelf, nameOf, useShelfActions, type ShelfClip } from '../shelf';

export type ClipPatch = Partial<Pick<ShelfClip, 'name' | 'note' | 'tags' | 'pinned'>>;
export const MAX_TAGS = 20;

/** Everywhere the same words for the same export. */
export const PRESETS: ReadonlyArray<readonly [ExportPreset, string, string]> = [
  ['discord_10mb', 'Discord, 10 MB', 'Small enough for every server'],
  ['discord_25mb', 'Discord, 25 MB', 'Better picture, for servers that allow it'],
  ['discord_50mb', 'Discord, 50 MB', 'For servers with boosts'],
  ['exact_trim', 'Full quality', 'Full size and best picture'],
  ['fast_trim', 'Lossless copy', 'Cut without converting, very fast'],
  ['shorts_9x16', 'Upright for phones', 'For Shorts, Reels and TikTok'],
  ['youtube_1080p60', 'YouTube, 1080p', '1080p with 60 pictures per second'],
];
export const presetName = (p: string): string => PRESETS.find((x) => x[0] === p)?.[1] ?? p;

async function send<T>(method: string, url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !data) throw new Error(data?.error || 'ZeroFrame did not answer. Try again.');
  return data;
}
/** A few at a time, so a big change neither takes ages nor floods the engine. */
async function patchAll(list: Array<readonly [string, ClipPatch]>): Promise<void> {
  const rest = [...list];
  await Promise.all(Array.from({ length: Math.min(4, rest.length) }, async () => {
    for (let x = rest.shift(); x; x = rest.shift()) await send('PATCH', `/api/shelf/${encodeURIComponent(x[0])}`, x[1]);
  }));
}
const before = (c: ShelfClip, p: ClipPatch): ClipPatch => Object.fromEntries(Object.keys(p).map((k) => [k, c[k as keyof ClipPatch]]));

export function useClipActions() {
  const s = useStudio();
  const shelf = useShelfActions();
  const now = useRef({ s, shelf });
  now.current = { s, shelf };
  return useMemo(() => {
    const undoable = (msg: string, back: () => Promise<unknown>) =>
      now.current.s.notify(msg, 'mint', {
        ttlMs: 9000,
        action: {
          label: 'Undo',
          run: () => void back().catch((err) => now.current.s.notifyError(err, 'That could not be undone.')).finally(() => void loadShelf()),
        },
      });
    const tryTo = async (work: () => Promise<void>, fail: string): Promise<boolean> => {
      try {
        await work();
        return true;
      } catch (err) {
        now.current.s.notifyError(err, fail);
        return false;
      } finally {
        await loadShelf();
      }
    };
    const undoToken = (undo: string) => async () => {
      await send('POST', '/api/shelf/undo', { undo });
      await now.current.s.refreshMatches();
    };

    return {
      /** One clip, shown at once. Without words no message comes: the change is easy to see and to take back. */
      async edit(c: ShelfClip, patch: ClipPatch, msg?: string): Promise<boolean> {
        const old = before(c, patch);
        const ok = await now.current.shelf.change(c.id, patch);
        if (ok && msg) undoable(msg, () => now.current.shelf.change(c.id, old));
        return ok;
      },
      /** Many clips. Only those that really change are written. */
      async editMany(changes: Array<readonly [ShelfClip, ClipPatch]>, msg: string): Promise<boolean> {
        const real = changes.filter(([c, p]) => JSON.stringify(before(c, p)) !== JSON.stringify(p));
        if (!real.length) {
          now.current.s.notify('Nothing to change, they all have it already.');
          return true;
        }
        return tryTo(async () => {
          await patchAll(real.map(([c, p]) => [c.id, p] as const));
          undoable(msg, () => patchAll(real.map(([c, p]) => [c.id, before(c, p)] as const)));
        }, 'Not all clips could be changed.');
      },
      async autoname(clips: ShelfClip[]): Promise<boolean> {
        return tryTo(async () => {
          await send('POST', '/api/shelf/autoname', { ids: clips.map((c) => c.id) });
          undoable(clips.length === 1 ? 'Named by moment, map and hero.' : `${plural(clips.length, 'clip')} named by moment, map and hero.`, () => patchAll(clips.map((c) => [c.id, { name: c.name }] as const)));
        }, 'The clips could not be named.');
      },
      /** The clip goes back to its match as a new one. Files of their own have nothing to go back to. */
      async unkeep(clips: ShelfClip[]): Promise<boolean> {
        const spans = clips.filter((c) => c.kind === 'span');
        if (!spans.length) return false;
        return tryTo(async () => {
          const r = await send<{ undo?: string }>('POST', '/api/shelf/unkeep', { ids: spans.map((c) => c.id) });
          const files = clips.length - spans.length;
          const msg = `${spans.length === 1 ? 'No longer kept. It is back in its match.' : `${plural(spans.length, 'clip')} no longer kept. They are back in their matches.`}${files ? ` ${plural(files, 'own file')} stayed.` : ''}`;
          if (r.undo) undoable(msg, undoToken(r.undo));
          else now.current.s.notify(msg, 'mint');
        }, 'That did not work.');
      },
      /** A part of a match only leaves the list, its recording stays. A file of its own goes to the bin. */
      async remove(clips: ShelfClip[]): Promise<boolean> {
        const { s: st } = now.current;
        const files = clips.filter((c) => c.kind === 'file');
        if (clips.length === 1 && files.length === 1) {
          const id = files[0]!.clipId;
          try {
            const record = st.matches.flatMap((m) => m.clips).find((c) => c.id === id) ?? (await api.getClip(id)).clip;
            await st.handleDeleteClip(record);
            return true;
          } catch (err) {
            st.notifyError(err, 'The clip could not be deleted.');
            return false;
          }
        }
        const pinned = clips.filter((c) => c.pinned).length;
        if (pinned) {
          const yes = await st.askConfirm({
            title: `${plural(pinned, 'pinned clip')} chosen`,
            message: `You pinned ${pinned === 1 ? 'one of these clips' : `${pinned} of these clips`}. Delete ${pinned === 1 ? 'it' : 'them'} too?`,
            confirmLabel: 'Delete all chosen',
            danger: true,
          });
          if (!yes) return false;
        }
        return tryTo(async () => {
          const { undo } = await send<{ undo: string }>('POST', '/api/shelf/drop', { ids: clips.map((c) => c.id) });
          if (files.length) await now.current.s.refreshMatches();
          undoable(
            !files.length
              ? `${clips.length === 1 ? 'Clip' : plural(clips.length, 'clip')} deleted. The recording of the match stays.`
              : `${plural(clips.length, 'clip')} deleted. ${files.length === 1 ? 'The video file waits' : `${files.length} video files wait`} in the bin for up to 7 days.`,
            undoToken(undo),
          );
        }, 'The clips could not be deleted.');
      },
      /** Makes the files one after the other. A single one is copied, ready to paste. */
      async share(clips: ShelfClip[], preset: ExportPreset): Promise<void> {
        const { s: st } = now.current;
        if (st.exporting) return st.notify('Another export is still running. You see it under Exports and files.');
        const clean = Object.values(st.micCleanup).some(Boolean) ? st.micCleanup : undefined;
        st.setExporting(true);
        st.exportCancelledRef.current = false;
        let made = 0;
        let waiting = 0;
        const failed: string[] = [];
        try {
          for (const c of clips) {
            if (st.exportCancelledRef.current) break;
            try {
              let r = (await api.createExport({
                clipId: c.clipId, preset, startSec: c.startSec, endSec: c.endSec,
                targetMb: preset === 'discord_10mb' ? 10 : preset === 'discord_25mb' ? 25 : preset === 'discord_50mb' ? 50 : undefined,
                hudRemix: preset === 'shorts_9x16' ? st.hudRemix : undefined,
                audioMix: st.audioMix, micCleanup: clean,
              })).export;
              let missed = 0;
              while (!r.waiting && (r.status === 'running' || (r.status === 'queued' && !r.error))) {
                st.setExportProgress({ id: r.id, percent: r.progress_pct ?? null });
                await new Promise((ok) => setTimeout(ok, 550));
                try {
                  r = (await api.getExport(r.id)).export;
                  missed = 0;
                } catch (err) {
                  // One missed answer does not end the export; about 10 seconds without any does.
                  if ((missed += 1) >= 20) throw err;
                }
              }
              if (r.waiting) waiting += 1;
              else if (r.status === 'completed') {
                made += 1;
                st.setLastCompletedExport(r);
                if (clips.length === 1) {
                  const copied = await api.copyExportToClipboard(r.id).catch(() => ({ copied: false }));
                  const mb = r.actual_mb == null ? 'The file' : `${r.actual_mb.toFixed(1)} MB`;
                  now.current.s.notify(copied.copied ? `${mb} ready and copied. Press Ctrl+V in Discord.` : `${mb} ready. It is under Exports and files.`, 'mint', {
                    ttlMs: 9000, action: { label: 'Watch it', run: () => now.current.s.setPreviewExportOpen(true) },
                  });
                }
              } else if (!st.exportCancelledRef.current) failed.push(r.error || 'The export did not finish.');
            } catch (err) {
              failed.push(err instanceof Error && err.message ? err.message : 'The export did not work.');
            }
          }
        } finally {
          st.setExporting(false);
          st.setExportProgress(null);
          await loadShelf();
        }
        const show = { action: { label: 'Show them', run: () => now.current.s.setExportsOpen(true) }, ttlMs: 9000 };
        if (st.exportCancelledRef.current) now.current.s.notify(made ? `Stopped. ${plural(made, 'file')} ready.` : 'Export cancelled. The unfinished file was removed.');
        else {
          if (clips.length > 1 && made) now.current.s.notify(`${plural(made, 'file')} ready.`, 'mint', show);
          if (waiting) now.current.s.notify(`${waiting === 1 ? 'The export waits' : `${waiting} exports wait`} until your game is closed.`, 'accent', show);
          if (failed.length) now.current.s.notify(clips.length > 1 ? `${failed.length} of ${clips.length} did not work: ${failed[0]}` : failed[0]!, 'error');
        }
      },
      /** Copies a finished export, so it can be pasted into a chat. */
      async copyFile(exportId: string): Promise<void> {
        try {
          const r = await api.copyExportToClipboard(exportId);
          now.current.s.notify(r.copied ? 'Copied. Press Ctrl+V in Discord.' : r.error || 'It could not be copied.', r.copied ? 'mint' : 'error');
        } catch (err) {
          now.current.s.notifyError(err, 'It could not be copied.');
        }
      },
      async showFile(c: ShelfClip): Promise<void> {
        try {
          now.current.s.handleRevealFile((await api.getClip(c.clipId)).clip.file_path);
        } catch (err) {
          now.current.s.notifyError(err, 'The file could not be shown.');
        }
      },
      /** Exactly these clips, in the order they were played, into a new or a saved reel draft. */
      async toReel(clips: ShelfClip[], draft?: ReelDraftRecord): Promise<void> {
        const inTime = [...clips].sort((a, b) => Date.parse(a.playedAt) - Date.parse(b.playedAt) || a.matchOffsetSec + a.startSec - b.matchOffsetSec - b.startSec);
        const old = draft?.items ?? [];
        const fresh = inTime.filter((c) => !old.some((i) => i.clip_id === c.clipId && Math.abs(i.start_ms / 1000 - c.startSec) < 0.1 && Math.abs(i.end_ms / 1000 - c.endSec) < 0.1));
        if (!fresh.length) return now.current.s.notify(`Already in “${draft!.title}”.`);
        const title = draft?.title ?? `${plural(clips.length, 'clip')}, ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}`;
        try {
          const saved = await api.saveReelDraft({
            id: draft?.id, title, mix: draft?.mix ?? now.current.s.audioMix,
            scope: draft?.scope ?? { sources: ['favorites', 'suggested', 'custom'] },
            items: [
              ...old.map((i) => ({ id: i.id, clipId: i.clip_id, startSec: i.start_ms / 1000, endSec: i.end_ms / 1000, favorite_id: i.favorite_id, event_id: i.event_id, label: i.label, source_kind: i.source_kind })),
              ...fresh.map((c) => ({
                clipId: c.clipId, startSec: c.startSec, endSec: c.endSec, label: nameOf(c),
                favorite_id: c.kind === 'span' ? c.id.slice(2) : null, event_id: c.markerIds[0] ?? null,
                source_kind: c.kind === 'span' ? ('favorite' as const) : ('custom' as const),
              })),
            ],
          });
          now.current.s.notify(`${plural(fresh.length, 'clip')} saved in the reel “${title}”.`, 'mint', {
            ttlMs: 10_000,
            action: { label: 'Open the reel', run: () => { openDraft(saved.draft, clips); now.current.s.setTab('reels'); } },
          });
        } catch (err) {
          now.current.s.notifyError(err, 'The clips could not be added to the reel.');
        }
      },
    };
  }, []);
}
export type ClipActions = ReturnType<typeof useClipActions>;
