/** The deleted recordings without those that are in the library again. The same list when nothing changed. */
export function withoutRestored<T extends { id: string }>(deleted: T[], backIds: ReadonlySet<string>): T[] {
  return deleted.some((d) => backIds.has(d.id)) ? deleted.filter((d) => !backIds.has(d.id)) : deleted;
}

/** The match or clip that an event of the server says is there. */
export function idsInEvent(payload: unknown): Set<string> {
  const p = (payload ?? {}) as { match?: { id?: string } | null; clip?: { id?: string } | null };
  return new Set([p.match?.id, p.clip?.id].filter((id): id is string => typeof id === 'string'));
}


/** What happens to the video files of a recording that is deleted by hand. Only files in the clips folder can come back. */
export function deletedFilesNote(filePaths: string[], clipsDir: string | null | undefined): string {
  if (!clipsDir || filePaths.length === 0) return '';
  const plain = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const root = `${plain(clipsDir)}\\`;
  const inside = filePaths.filter((p) => plain(p).startsWith(root)).length;
  if (inside === filePaths.length) return ' You can bring it back in Library for up to 7 days.';
  if (inside === 0) return ' Its video is not in your clips folder, so the file stays where it is.';
  return ' Videos outside your clips folder stay where they are.';
}

/** `list` with the matches and clips that the server says are gone. The same list when all of them are in it already. */
export function withDeletedClips<T extends { kind: 'match' | 'clip'; id: string }>(
  list: T[],
  payload: unknown,
): Array<T | { kind: 'match' | 'clip'; id: string }> {
  const p = (payload ?? {}) as { id?: unknown; matchId?: unknown; deletedMatchIds?: unknown; clipIds?: unknown; purgedIds?: unknown };
  const matches = new Set([p.matchId, ...(Array.isArray(p.deletedMatchIds) ? p.deletedMatchIds : [])]);
  const ids = [...matches, p.id, ...(Array.isArray(p.clipIds) ? p.clipIds : []), ...(Array.isArray(p.purgedIds) ? p.purgedIds : [])];
  const known = new Set(list.map((d) => d.id));
  const added = [...new Set(ids)].filter((id): id is string => typeof id === 'string' && id !== '' && !known.has(id));
  return added.length > 0 ? [...list, ...added.map((id) => ({ kind: matches.has(id) ? ('match' as const) : ('clip' as const), id }))] : list;
}
