import { useCallback, useEffect, useState } from 'react';
import { Btn, Seg } from '../next/ui';

export type TrainerGameId = 'overwatch2' | 'the_finals' | 'valorant';
export type UiProfileClass = 'menu' | 'queue' | 'practice' | 'match_start' | 'in_match' | 'match_end';

export interface DetectionTrainerViewProps {
  initialGame?: TrainerGameId;
  onToast?: (message: string, tone?: 'accent' | 'mint') => void;
}

interface UiProfileValidation {
  falseStarts?: number;
  falseStops?: number;
  accuracy?: number;
}

interface UiProfileSummary {
  revision: number;
  status: 'active' | 'candidate';
  trainedAt?: string;
  samples?: Partial<Record<UiProfileClass, number>>;
  featuresCount?: number;
  rejectedCount?: number;
  validation?: UiProfileValidation;
}

interface SampleRow {
  id: string;
  label: string;
  createdAt: string;
  /** The first words that were read on that screen. */
  text: string;
}

interface NormalizedProfileStatus {
  active: UiProfileSummary | null;
  candidate: UiProfileSummary | null;
  /** Why the candidate cannot be switched on; null when it can. */
  candidateProblem: string | null;
  counts: Record<UiProfileClass, number>;
  /** Newest first; the server lists at most 100. */
  sampleList: SampleRow[];
  revisions: number[];
  hasRollbackInfo: boolean;
  canRollback: boolean;
}

type ProfileAction = 'train' | 'activate' | 'rollback' | 'deactivate';
type BusyAction = 'load' | ProfileAction | `label:${UiProfileClass}` | `delete:${string}` | null;

const GAMES: Array<{ id: TrainerGameId; label: string }> = [
  { id: 'overwatch2', label: 'Overwatch 2' },
  { id: 'the_finals', label: 'THE FINALS' },
  { id: 'valorant', label: 'VALORANT' },
];

const CLASSES: Array<{ id: UiProfileClass; label: string; hint: string }> = [
  { id: 'menu', label: 'Menu', hint: 'The main menu, a lobby or the settings' },
  { id: 'queue', label: 'Queue', hint: 'While the game looks for a match' },
  { id: 'practice', label: 'Practice', hint: 'Practice range or training' },
  { id: 'match_start', label: 'Match start', hint: 'Hero or agent selection, before the first round' },
  { id: 'in_match', label: 'In a match', hint: 'You are playing: timer and abilities are visible' },
  { id: 'match_end', label: 'Match end', hint: 'Victory, defeat or the last scoreboard' },
];

function emptyCounts(): Record<UiProfileClass, number> {
  return {
    menu: 0,
    queue: 0,
    practice: 0,
    match_start: 0,
    in_match: 0,
    match_end: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseProfileSummary(raw: unknown, fallbackStatus: 'active' | 'candidate'): UiProfileSummary | null {
  if (!isRecord(raw) || typeof raw.revision !== 'number') return null;
  const status = raw.status === 'active' || raw.status === 'candidate' ? raw.status : fallbackStatus;
  const featuresCount = Array.isArray(raw.features)
    ? raw.features.length
    : typeof raw.featureCount === 'number'
      ? raw.featureCount
      : undefined;
  const rejectedCount = Array.isArray(raw.rejected)
    ? raw.rejected.length
    : typeof raw.rejectedCount === 'number'
      ? raw.rejectedCount
      : undefined;
  let samples: Partial<Record<UiProfileClass, number>> | undefined;
  if (isRecord(raw.samples)) {
    samples = {};
    for (const c of CLASSES) {
      const val = raw.samples[c.id];
      if (typeof val === 'number' && Number.isFinite(val)) samples[c.id] = val;
    }
  }
  let validation: UiProfileValidation | undefined;
  if (isRecord(raw.validation)) {
    validation = {
      falseStarts: typeof raw.validation.falseStarts === 'number' ? raw.validation.falseStarts : undefined,
      falseStops: typeof raw.validation.falseStops === 'number' ? raw.validation.falseStops : undefined,
      accuracy: typeof raw.validation.accuracy === 'number' ? raw.validation.accuracy : undefined,
    };
  }
  return {
    revision: raw.revision,
    status,
    trainedAt: typeof raw.trainedAt === 'string' ? raw.trainedAt : undefined,
    samples,
    featuresCount,
    rejectedCount,
    validation,
  };
}

function parseClassCounts(raw: unknown): Record<UiProfileClass, number> | null {
  if (!isRecord(raw)) return null;
  const out = emptyCounts();
  let matched = false;
  for (const c of CLASSES) {
    const val = raw[c.id];
    if (typeof val === 'number' && Number.isFinite(val)) {
      out[c.id] = Math.max(0, Math.round(val));
      matched = true;
    }
  }
  return matched ? out : null;
}

function normalizeStatusPayload(raw: unknown): NormalizedProfileStatus {
  const obj = isRecord(raw) ? raw : {};
  const active =
    parseProfileSummary(obj.active, 'active') ??
    parseProfileSummary(obj.activeProfile, 'active') ??
    (isRecord(obj.profile) && obj.profile.status === 'active' ? parseProfileSummary(obj.profile, 'active') : null);
  const candidate =
    parseProfileSummary(obj.candidate, 'candidate') ??
    parseProfileSummary(obj.candidateProfile, 'candidate') ??
    (isRecord(obj.profile) && obj.profile.status === 'candidate'
      ? parseProfileSummary(obj.profile, 'candidate')
      : null);

  const counts =
    parseClassCounts(obj.sampleCounts) ??
    parseClassCounts(obj.counts) ??
    parseClassCounts(obj.samples) ??
    parseClassCounts(active?.samples) ??
    emptyCounts();

  const rawRevs = Array.isArray(obj.revisions)
    ? obj.revisions
    : Array.isArray(obj.backupRevisions)
      ? obj.backupRevisions
      : null;
  const revisions = rawRevs
    ? rawRevs.filter((r): r is number => typeof r === 'number' && Number.isFinite(r)).sort((a, b) => b - a)
    : [];
  const hasRollbackInfo = rawRevs !== null || typeof obj.canRollback === 'boolean' || typeof obj.hasBackup === 'boolean';
  const canRollback =
    typeof obj.canRollback === 'boolean'
      ? obj.canRollback
      : typeof obj.hasBackup === 'boolean'
        ? obj.hasBackup
        : revisions.length > 0;

  const candidateProblem = typeof obj.candidateProblem === 'string' ? obj.candidateProblem : null;
  const sampleList: SampleRow[] = [];
  for (const s of Array.isArray(obj.sampleList) ? (obj.sampleList as unknown[]) : []) {
    if (!isRecord(s) || typeof s.id !== 'string') continue;
    sampleList.push({
      id: s.id,
      label: CLASSES.find((c) => c.id === s.label)?.label ?? String(s.label ?? ''),
      createdAt: typeof s.createdAt === 'string' ? s.createdAt : '',
      text: typeof s.text === 'string' ? s.text : '',
    });
  }

  return { active, candidate, candidateProblem, counts, sampleList, revisions, hasRollbackInfo, canRollback };
}

function formatWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '–' : d.toLocaleString();
}

function extractErrorMessage(payload: unknown, fallback: string): string {
  if (isRecord(payload)) {
    if (typeof payload.error === 'string' && payload.error.trim()) return payload.error.trim();
    if (typeof payload.message === 'string' && payload.message.trim()) return payload.message.trim();
  }
  return fallback;
}

export function DetectionTrainerView({ initialGame = 'overwatch2', onToast }: DetectionTrainerViewProps) {
  const [game, setGame] = useState<TrainerGameId>(initialGame);
  const [status, setStatus] = useState<NormalizedProfileStatus | null>(null);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [notice, setNotice] = useState<{ text: string; tone: 'mint' | 'amber' } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const gameLabel = GAMES.find((g) => g.id === game)?.label ?? game;

  const loadStatus = useCallback(async (targetGame: TrainerGameId, quiet = false) => {
    if (!quiet) {
      setBusy('load');
      setError(null);
    }
    try {
      const res = await fetch(`/api/ui-profiles/${encodeURIComponent(targetGame)}`);
      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setStatus(null);
        setError(extractErrorMessage(payload, 'This could not be loaded.'));
        return;
      }
      setStatus(normalizeStatusPayload(payload));
      if (!quiet) setError(null);
    } catch (err) {
      setStatus(null);
      setError(err instanceof Error ? err.message : 'This could not be loaded.');
    } finally {
      if (!quiet) setBusy(null);
    }
  }, []);

  useEffect(() => {
    setNotice(null);
    setError(null);
    void loadStatus(game);
  }, [game, loadStatus]);

  const handleLabelLive = async (cls: UiProfileClass, label: string) => {
    setBusy(`label:${cls}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/ui-profiles/${encodeURIComponent(game)}/capture-live`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: cls }),
      });
      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = extractErrorMessage(payload, 'The screen could not be saved.');
        setError(msg);
        onToast?.(msg, 'accent');
        return;
      }
      const msg =
        isRecord(payload) && typeof payload.message === 'string' && payload.message.trim()
          ? payload.message.trim()
          : `Saved the ${gameLabel} screen as “${label}”.`;
      setNotice({ text: msg, tone: 'mint' });
      onToast?.(msg, 'mint');
      await loadStatus(game, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'The screen could not be saved.';
      setError(msg);
      onToast?.(msg, 'accent');
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteSample = async (id: string) => {
    setBusy(`delete:${id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/ui-profiles/${encodeURIComponent(game)}/samples/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const payload: unknown = await res.json().catch(() => null);
        setError(extractErrorMessage(payload, 'The screen could not be deleted.'));
      } else {
        setNotice({ text: 'Deleted. Press “Learn” again to use the change.', tone: 'mint' });
      }
      await loadStatus(game, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The screen could not be deleted.');
    } finally {
      setBusy(null);
    }
  };

  const handleAction = async (action: ProfileAction) => {
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/ui-profiles/${encodeURIComponent(game)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const payload: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = extractErrorMessage(payload, 'That did not work.');
        setError(msg);
        onToast?.(msg, 'accent');
        return;
      }
      const defaultMsg =
        action === 'train'
          ? `ZeroFrame learned the ${gameLabel} screens. Press “Use it” to switch it on.`
          : action === 'activate'
            ? `ZeroFrame now uses what it learned for ${gameLabel}.`
            : action === 'rollback'
              ? `ZeroFrame uses the version before for ${gameLabel}.`
              : `${gameLabel} uses the built-in rules again.`;
      const msg =
        isRecord(payload) && typeof payload.message === 'string' && payload.message.trim()
          ? payload.message.trim()
          : defaultMsg;
      // Training can finish and still give a profile that is not good enough. That is not a success.
      const refused = isRecord(payload) && typeof payload.candidateProblem === 'string';
      setNotice({ text: msg, tone: refused ? 'amber' : 'mint' });
      onToast?.(msg, refused ? 'accent' : 'mint');
      await loadStatus(game, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'That did not work.';
      setError(msg);
      onToast?.(msg, 'accent');
    } finally {
      setBusy(null);
    }
  };

  const counts = status?.counts ?? emptyCounts();
  const totalSamples = CLASSES.reduce((sum, c) => sum + counts[c.id], 0);
  const activeRevText = status?.active ? `Version ${status.active.revision}` : 'Built-in rules';
  const candidate = status?.candidate ?? null;
  const candidateAcc =
    candidate?.validation?.accuracy !== undefined
      ? `${Math.round(candidate.validation.accuracy * 100)} % right in the test`
      : null;
  const candidateProblem = candidate ? (status?.candidateProblem ?? null) : null;
  const activeLearnedNothing = status?.active?.featuresCount === 0;
  const activeAcc = status?.active?.validation?.accuracy;

  const isBusy = busy !== null;
  const activateDisabled = isBusy || (status !== null && !candidate) || candidateProblem !== null;
  const deactivateDisabled = isBusy || !status?.active;
  const rollbackDisabled = isBusy || (status !== null && status.hasRollbackInfo && !status.canRollback);

  return (
    <div>
      <div className="row wrap" style={{ justifyContent: 'space-between' }}>
        <Seg label="Game" value={game} disabled={isBusy} options={GAMES.map((g) => [g.id, g.label] as const)} onChange={setGame} />
        <Btn size="sm" disabled={isBusy} onClick={() => void loadStatus(game)}>{busy === 'load' ? 'Loading…' : 'Refresh'}</Btn>
      </div>
      {error && <p className="se-err" role="alert">{error}</p>}
      {notice && <p className={notice.tone === 'mint' ? 'se-note' : 'se-err'} role="status">{notice.text}</p>}

      <div className="se-sub">
        <h3>1. Show the new screens</h3>
        <p className="dim">Open a screen in the game and press its button. Do this at three or more different moments, at least 30 seconds apart. Different matches work best.</p>
        <div className="se-kinds" style={{ paddingTop: '.7rem' }}>
          {CLASSES.map((c) => (
            <Btn key={c.id} title={c.hint} disabled={isBusy} onClick={() => void handleLabelLive(c.id, c.label)}>
              <span>{busy === `label:${c.id}` ? 'Saving…' : c.label}</span>
              <span className={counts[c.id] > 0 ? '' : 'dim'}>{counts[c.id]} saved</span>
            </Btn>
          ))}
        </div>
        {status !== null && status.sampleList.length > 0 && (
          <details style={{ paddingTop: '.7rem' }}>
            <summary>Saved screens{totalSamples > status.sampleList.length ? ` (newest ${status.sampleList.length})` : ''}</summary>
            <ul className="se-list se-fold" style={{ maxHeight: '15rem' }}>
              {status.sampleList.map((s) => (
                <li key={s.id}>
                  <span title={s.text}><b>{s.label}</b> <small className="inl">{formatWhen(s.createdAt)}, {s.text ? s.text.slice(0, 80) : 'no text was read'}</small></span>
                  <Btn size="sm" aria-label={`Delete ${s.label}, ${formatWhen(s.createdAt)}`} disabled={isBusy} onClick={() => void handleDeleteSample(s.id)}>{busy === `delete:${s.id}` ? 'Deleting…' : 'Delete'}</Btn>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>

      <div className="se-sub">
        <h3>2. Learn and use it</h3>
        <p className="dim">“Learn” makes a new version and tests it. “Use it” switches it on when the test was good.</p>
        <dl className="se-facts" style={{ padding: '.7rem 0' }}>
          <dt>In use</dt>
          <dd>{busy === 'load' && !status ? 'Loading…' : !status ? 'Not known' : activeRevText}{activeLearnedNothing ? ' (empty, the built-in rules decide)' : typeof activeAcc === 'number' ? `, ${Math.round(activeAcc * 100)} % right in the test` : ''}</dd>
          <dt>New</dt>
          <dd>{candidate ? `Version ${candidate.revision}${candidateAcc ? `, ${candidateAcc}` : ''}. Not in use yet.` : 'Nothing yet'}{candidateProblem && <span className="ac"> It cannot be switched on. {candidateProblem}</span>}</dd>
        </dl>
        <div className="row wrap">
          <Btn kind={candidate && !candidateProblem ? undefined : 'primary'} disabled={isBusy} onClick={() => void handleAction('train')}>{busy === 'train' ? 'Learning…' : 'Learn'}</Btn>
          <Btn kind={candidate && !candidateProblem ? 'primary' : undefined} disabled={activateDisabled} onClick={() => void handleAction('activate')}>{busy === 'activate' ? 'Switching…' : 'Use it'}</Btn>
          <Btn disabled={rollbackDisabled} title="Brings back the version before" onClick={() => void handleAction('rollback')}>{busy === 'rollback' ? 'Switching…' : status?.revisions.length ? `Go back to version ${status.revisions[0]}` : 'Go back'}</Btn>
          <Btn disabled={deactivateDisabled} onClick={() => void handleAction('deactivate')}>{busy === 'deactivate' ? 'Switching…' : 'Back to built-in rules'}</Btn>
        </div>
      </div>
    </div>
  );
}

export default DetectionTrainerView;
