import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ZeroFrameDB } from '../db.js';
import { resolveFfmpegTool } from '../services/binaryResolver.js';
import { ensureLabSchema } from './labDb.js';
import { spawnLowPriority } from './labJobRunner.js';

const execFileAsync = promisify(execFile);
let cachedWhisperStatus: { value: WhisperRuntimeStatus; expiresAt: number } | null = null;

export type TranscriptTrackKind = 'mic' | 'discord';

export interface TranscriptWord {
  word: string;
  start: number;
  end: number;
}

export interface TranscriptSegmentInput {
  start_sec: number;
  end_sec: number;
  text: string;
  speaker?: string;
  words?: TranscriptWord[];
  confidence?: number;
}

export interface TranscriptSegment {
  id?: string;
  clip_id?: string;
  match_id?: string | null;
  trackKind: TranscriptTrackKind;
  speaker: string;
  start_sec: number;
  end_sec: number;
  text: string;
  words: TranscriptWord[];
  confidence?: number;
}

export class CommsPrivacyError extends Error {
  readonly code = 'discord_consent_required';
  constructor() {
    super(
      'Track 3 Discord transcripts require explicit includeDiscordConsent: true. Default is Track 4 Mic only.',
    );
  }
}

// ---------------------------------------------------------------- Whisper runtime

export interface WhisperRuntimeStatus {
  available: boolean;
  engine: 'whisper-cli' | 'ffmpeg-whisper-filter' | 'none';
  binaryPath: string | null;
  ffmpegPath: string | null;
  ffmpegWhisperFilter: boolean;
  modelPath: string | null;
  message: string;
}

export interface WhisperDetectOptions {
  env?: NodeJS.ProcessEnv;
  extraDirs?: string[];
  /** Test seam: returns `ffmpeg -filters` stdout, or null if ffmpeg cannot run. */
  ffmpegFiltersProbe?: () => Promise<string | null>;
  ffmpegPathOverride?: string | null;
}

function findWhisperCli(env: NodeJS.ProcessEnv, extraDirs: string[]): string | null {
  const names =
    process.platform === 'win32'
      ? ['whisper-cli.exe', 'whisper-cpp.exe', 'main.exe']
      : ['whisper-cli', 'whisper-cpp'];
  const explicit = env.ZEROFRAME_WHISPER_BIN;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const dirs = [
    ...extraDirs,
    ...(env.ZEROFRAME_WHISPER_DIR ? [env.ZEROFRAME_WHISPER_DIR] : []),
    ...(env.ZEROFRAME_PORTABLE_ROOT
      ? [path.join(env.ZEROFRAME_PORTABLE_ROOT, 'runtime', 'whisper')]
      : []),
    path.join(process.cwd(), 'runtime', 'whisper'),
    ...(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean),
  ];
  for (const dir of dirs) {
    // Only the dedicated whisper names count; skip generic `main.exe` unless in a whisper dir.
    for (const name of names) {
      if (name === 'main.exe' && !/whisper/i.test(dir)) continue;
      const cand = path.join(dir, name);
      try {
        if (fs.existsSync(cand)) return cand;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

/**
 * Honest runtime detection: reports `available: true` ONLY when a real whisper binary
 * or an ffmpeg build that exposes the `whisper` filter plus a model file is found.
 */
export async function detectWhisperRuntime(opts: WhisperDetectOptions = {}): Promise<WhisperRuntimeStatus> {
  const isDefaultCall =
    !opts.env &&
    opts.ffmpegPathOverride === undefined &&
    !opts.ffmpegFiltersProbe &&
    !opts.extraDirs;
  if (isDefaultCall && cachedWhisperStatus && Date.now() < cachedWhisperStatus.expiresAt) {
    return cachedWhisperStatus.value;
  }
  const env = opts.env ?? process.env;
  const modelPath =
    env.ZEROFRAME_WHISPER_MODEL && fs.existsSync(env.ZEROFRAME_WHISPER_MODEL)
      ? env.ZEROFRAME_WHISPER_MODEL
      : null;

  const ffmpeg = opts.ffmpegPathOverride !== undefined ? null : resolveFfmpegTool('ffmpeg');
  const ffmpegPath = opts.ffmpegPathOverride ?? (ffmpeg?.available ? ffmpeg.command : null);

  let ffmpegWhisperFilter = false;
  try {
    let out: string | null;
    if (opts.ffmpegFiltersProbe) {
      out = await opts.ffmpegFiltersProbe();
    } else if (ffmpegPath) {
      const res = await execFileAsync(ffmpegPath, ['-hide_banner', '-filters'], {
        timeout: 5000,
        windowsHide: true,
      });
      out = res.stdout;
    } else {
      out = null;
    }
    ffmpegWhisperFilter = Boolean(out && /\bwhisper\b/.test(out));
  } catch {
    ffmpegWhisperFilter = false;
  }

  const cli = findWhisperCli(env, opts.extraDirs ?? []);
  let status: WhisperRuntimeStatus;
  if (cli) {
    status = {
      available: Boolean(modelPath),
      engine: 'whisper-cli',
      binaryPath: cli,
      ffmpegPath,
      ffmpegWhisperFilter,
      modelPath,
      message: modelPath
        ? `Local whisper.cpp CLI ready (${path.basename(cli)}).`
        : `Found ${path.basename(cli)} but no model file — set ZEROFRAME_WHISPER_MODEL to a ggml .bin model.`,
    };
  } else if (ffmpegWhisperFilter) {
    status = {
      available: Boolean(modelPath),
      engine: 'ffmpeg-whisper-filter',
      binaryPath: ffmpegPath,
      ffmpegPath,
      ffmpegWhisperFilter,
      modelPath,
      message: modelPath
        ? 'ffmpeg whisper filter ready.'
        : 'ffmpeg exposes the whisper filter but no model file — set ZEROFRAME_WHISPER_MODEL.',
    };
  } else {
    status = {
      available: false,
      engine: 'none',
      binaryPath: null,
      ffmpegPath,
      ffmpegWhisperFilter: false,
      modelPath,
      message:
        'No local Whisper runtime found (no whisper-cli.exe / whisper.cpp binary and ffmpeg has no whisper filter). Transcription is unavailable; you can still ingest transcripts from an external tool.',
    };
  }
  if (isDefaultCall) {
    cachedWhisperStatus = { value: status, expiresAt: Date.now() + 60_000 };
  }
  return status;
}

function parseSrtTime(s: string): number {
  const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(s);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
}

export function parseSrtSegments(srt: string): TranscriptSegmentInput[] {
  const out: TranscriptSegmentInput[] = [];
  for (const block of srt.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter((l) => l.trim());
    const timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx < 0) continue;
    const [a, b] = lines[timeIdx].split('-->');
    const text = lines.slice(timeIdx + 1).join(' ').trim();
    if (text) out.push({ start_sec: parseSrtTime(a), end_sec: parseSrtTime(b), text });
  }
  return out;
}

export function parseWhisperCppJson(json: unknown): TranscriptSegmentInput[] {
  const root = json as { transcription?: Array<Record<string, unknown>> };
  const out: TranscriptSegmentInput[] = [];
  for (const seg of root?.transcription ?? []) {
    const offsets = seg.offsets as { from?: number; to?: number } | undefined;
    const text = String(seg.text ?? '').trim();
    if (!offsets || !text) continue;
    const words: TranscriptWord[] = [];
    for (const tok of (seg.tokens as Array<Record<string, unknown>> | undefined) ?? []) {
      const t = String(tok.text ?? '');
      const o = tok.offsets as { from?: number; to?: number } | undefined;
      if (!o || t.startsWith('[_') || !t.trim()) continue;
      words.push({ word: t.trim(), start: (o.from ?? 0) / 1000, end: (o.to ?? 0) / 1000 });
    }
    out.push({
      start_sec: (offsets.from ?? 0) / 1000,
      end_sec: (offsets.to ?? 0) / 1000,
      text,
      words,
    });
  }
  return out;
}

export interface TranscribeRunOptions {
  clipFilePath: string;
  trackKind: TranscriptTrackKind;
  runtime: WhisperRuntimeStatus;
  model?: string;
  signal?: AbortSignal;
  onChild?: (child: import('node:child_process').ChildProcess) => void;
}

/**
 * Offline transcription of ONE audio track. Callers MUST gate on idle (no game running).
 * Mic = 0-based audio stream 3 (Track 4), Discord = stream 2 (Track 3).
 */
export async function runOfflineTranscription(opts: TranscribeRunOptions): Promise<TranscriptSegmentInput[]> {
  const { runtime } = opts;
  if (!runtime.available || !runtime.ffmpegPath) {
    throw new Error(runtime.message);
  }
  const model = opts.model && fs.existsSync(opts.model) ? opts.model : runtime.modelPath;
  if (!model) throw new Error('No Whisper model file available.');
  const streamIdx = opts.trackKind === 'mic' ? 3 : 2;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-comms-'));
  try {
    const wav = path.join(tmp, 'track.wav');
    await spawnLowPriority(
      runtime.ffmpegPath,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', opts.clipFilePath, '-map', `0:a:${streamIdx}`, '-ac', '1', '-ar', '16000', wav],
      { timeoutMs: 10 * 60_000, signal: opts.signal, onChild: opts.onChild },
    );
    if (runtime.engine === 'whisper-cli' && runtime.binaryPath) {
      const base = path.join(tmp, 'out');
      await spawnLowPriority(
        runtime.binaryPath,
        ['-m', model, '-f', wav, '-ojf', '-of', base],
        { timeoutMs: 30 * 60_000, signal: opts.signal, onChild: opts.onChild },
      );
      return parseWhisperCppJson(JSON.parse(fs.readFileSync(`${base}.json`, 'utf8')));
    }
    const srt = path.join(tmp, 'out.srt');
    const esc = (p: string) => p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
    await spawnLowPriority(
      runtime.ffmpegPath,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', wav, '-af', `whisper=model='${esc(model)}':destination='${esc(srt)}':format=srt`, '-f', 'null', '-'],
      { timeoutMs: 30 * 60_000, signal: opts.signal, onChild: opts.onChild },
    );
    return parseSrtSegments(fs.readFileSync(srt, 'utf8'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Deletes all stored Track 3 (Discord) transcript rows & FTS entries when a user revokes consent. */
export function purgeDiscordTranscripts(zfDb: ZeroFrameDB): number {
  const raw = ensureLabSchema(zfDb);
  raw.exec('BEGIN');
  try {
    const rows = raw.prepare("SELECT id FROM lab_transcripts WHERE track_kind = 'discord'").all() as Array<{ id: string }>;
    const delFts = raw.prepare('DELETE FROM lab_transcripts_fts WHERE transcript_id = ?');
    for (const r of rows) delFts.run(r.id);
    const res = raw.prepare("DELETE FROM lab_transcripts WHERE track_kind = 'discord'").run();
    raw.exec('COMMIT');
    return Number(res.changes ?? rows.length);
  } catch (err) {
    raw.exec('ROLLBACK');
    throw err;
  }
}

// ---------------------------------------------------------------- Ingest + search

export interface IngestTranscriptsInput {
  clipId: string;
  matchId?: string | null;
  /** Defaults to 'mic' (Track 4). */
  trackKind?: TranscriptTrackKind;
  includeDiscordConsent?: boolean;
  segments: TranscriptSegmentInput[];
}

export function ingestTranscriptSegments(
  zfDb: ZeroFrameDB,
  input: IngestTranscriptsInput,
): { inserted: number; trackKind: TranscriptTrackKind } {
  const trackKind: TranscriptTrackKind = input.trackKind ?? 'mic';
  if (trackKind !== 'mic' && trackKind !== 'discord') throw new Error(`Invalid trackKind: ${String(trackKind)}`);
  if (trackKind === 'discord' && input.includeDiscordConsent !== true) throw new CommsPrivacyError();
  const raw = ensureLabSchema(zfDb);
  const now = new Date().toISOString();

  raw.exec('BEGIN');
  try {
    // Idempotent re-ingest for same clip + track
    const old = raw
      .prepare('SELECT id FROM lab_transcripts WHERE clip_id = ? AND track_kind = ?')
      .all(input.clipId, trackKind) as Array<{ id: string }>;
    const delFts = raw.prepare('DELETE FROM lab_transcripts_fts WHERE transcript_id = ?');
    for (const r of old) delFts.run(r.id);
    raw.prepare('DELETE FROM lab_transcripts WHERE clip_id = ? AND track_kind = ?').run(input.clipId, trackKind);

    const ins = raw.prepare(
      `INSERT INTO lab_transcripts (id, clip_id, match_id, track_kind, speaker, start_sec, end_sec, text, words_json, confidence, bleeped, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    );
    const insFts = raw.prepare(
      'INSERT INTO lab_transcripts_fts (transcript_id, clip_id, speaker, text) VALUES (?, ?, ?, ?)',
    );
    let inserted = 0;
    for (const seg of input.segments ?? []) {
      const text = String(seg.text ?? '').trim();
      if (!text || !Number.isFinite(seg.start_sec) || !Number.isFinite(seg.end_sec)) continue;
      // Mic is always the local player ("You"); Discord keeps the supplied name.
      const speaker = trackKind === 'mic' ? 'You' : String(seg.speaker ?? 'Teammate').trim() || 'Teammate';
      const id = `tr_${crypto.randomUUID()}`;
      ins.run(
        id,
        input.clipId,
        input.matchId ?? null,
        trackKind,
        speaker,
        seg.start_sec,
        Math.max(seg.end_sec, seg.start_sec),
        text,
        JSON.stringify(seg.words ?? []),
        seg.confidence ?? 0.9,
        now,
      );
      insFts.run(id, input.clipId, speaker, text);
      inserted++;
    }
    raw.exec('COMMIT');
    return { inserted, trackKind };
  } catch (err) {
    raw.exec('ROLLBACK');
    throw err;
  }
}

export function listClipTranscripts(zfDb: ZeroFrameDB, clipId: string): TranscriptSegment[] {
  const raw = ensureLabSchema(zfDb);
  const rows = raw
    .prepare('SELECT * FROM lab_transcripts WHERE clip_id = ? ORDER BY start_sec ASC')
    .all(clipId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    clip_id: String(r.clip_id),
    match_id: (r.match_id as string | null) ?? null,
    trackKind: r.track_kind as TranscriptTrackKind,
    speaker: String(r.speaker),
    start_sec: Number(r.start_sec),
    end_sec: Number(r.end_sec),
    text: String(r.text),
    words: safeJson<TranscriptWord[]>(r.words_json, []),
    confidence: Number(r.confidence),
  }));
}

export function countTranscripts(zfDb: ZeroFrameDB): number {
  const raw = ensureLabSchema(zfDb);
  return Number((raw.prepare('SELECT COUNT(*) AS n FROM lab_transcripts').get() as { n: number }).n);
}

function safeJson<T>(s: unknown, fallback: T): T {
  try {
    return JSON.parse(String(s)) as T;
  } catch {
    return fallback;
  }
}

export interface CommsSearchHit {
  transcriptId: string;
  clipId: string;
  matchId: string | null;
  speaker: string;
  trackKind: TranscriptTrackKind;
  start_sec: number;
  end_sec: number;
  text: string;
  snippet: string;
}

export interface CommsSearchOptions {
  speaker?: string;
  limit?: number;
}

/** Turns free text into a safe FTS5 prefix query (every token quoted). */
export function toFtsQuery(q: string): string {
  const tokens = q
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .map((t) => t.replace(/'/g, ''))
    .filter(Boolean);
  return tokens.map((t) => `"${t}"*`).join(' ');
}

export function searchComms(zfDb: ZeroFrameDB, query: string, opts: CommsSearchOptions = {}): CommsSearchHit[] {
  const raw = ensureLabSchema(zfDb);
  const fts = toFtsQuery(query);
  if (!fts) return [];
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 25), 1), 200);
  const params: Array<string | number> = [fts];
  let speakerSql = '';
  if (opts.speaker?.trim()) {
    speakerSql = ' AND lower(t.speaker) = lower(?)';
    params.push(opts.speaker.trim());
  }
  params.push(limit);
  const rows = raw
    .prepare(
      `SELECT t.id AS id, t.clip_id AS clip_id, t.match_id AS match_id, t.speaker AS speaker,
              t.track_kind AS track_kind, t.start_sec AS start_sec, t.end_sec AS end_sec, t.text AS text,
              snippet(lab_transcripts_fts, 3, '[[', ']]', '…', 12) AS snip
       FROM lab_transcripts_fts
       JOIN lab_transcripts t ON t.id = lab_transcripts_fts.transcript_id
       WHERE lab_transcripts_fts MATCH ?${speakerSql}
       ORDER BY rank
       LIMIT ?`,
    )
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    transcriptId: String(r.id),
    clipId: String(r.clip_id),
    matchId: (r.match_id as string | null) ?? null,
    speaker: String(r.speaker),
    trackKind: r.track_kind as TranscriptTrackKind,
    start_sec: Number(r.start_sec),
    end_sec: Number(r.end_sec),
    text: String(r.text),
    snippet: String(r.snip),
  }));
}

// ---------------------------------------------------------------- Karaoke ASS

const ASS_COLORS = {
  you: '&H0000E5FF', // amber-gold (BGR)
  team: '&H00FFD27F', // light blue
  secondary: '&H00FFFFFF',
};

function assTime(sec: number): string {
  const total = Math.max(0, sec);
  const cs = Math.round(total * 100);
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

function assEscape(t: string): string {
  return t.replace(/[{}\\]/g, '').replace(/\r?\n/g, ' ');
}

export function buildKaraokeAssSubtitle(segments: TranscriptSegment[], opts: { width?: number; height?: number } = {}): string {
  const w = opts.width ?? 1920;
  const h = opts.height ?? 1080;
  const header = [
    '[Script Info]',
    'Title: ZeroFrame Comms Brain Karaoke',
    'ScriptType: v4.00+',
    `PlayResX: ${w}`,
    `PlayResY: ${h}`,
    'WrapStyle: 0',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: You,Segoe UI,54,${ASS_COLORS.you},${ASS_COLORS.secondary},&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,2,40,40,70,1`,
    `Style: Team,Segoe UI,54,${ASS_COLORS.team},${ASS_COLORS.secondary},&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,2,40,40,130,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const lines: string[] = [];
  const sorted = [...segments].sort((a, b) => a.start_sec - b.start_sec);
  for (const seg of sorted) {
    const style = seg.speaker === 'You' ? 'You' : 'Team';
    const end = Math.max(seg.end_sec, seg.start_sec + 0.2);
    let words = (seg.words ?? []).filter((x) => x.word?.trim());
    if (words.length === 0) {
      const toks = seg.text.split(/\s+/).filter(Boolean);
      const step = (end - seg.start_sec) / Math.max(toks.length, 1);
      words = toks.map((t, i) => ({ word: t, start: seg.start_sec + i * step, end: seg.start_sec + (i + 1) * step }));
    }
    let cursor = seg.start_sec;
    const parts: string[] = [];
    for (const wd of words) {
      const start = Math.max(wd.start, cursor);
      const gap = Math.max(0, Math.round((start - cursor) * 100));
      if (gap > 0) parts.push(`{\\k${gap}}`);
      const dur = Math.max(1, Math.round((Math.max(wd.end, start) - start) * 100));
      parts.push(`{\\kf${dur}}${assEscape(wd.word.trim())} `);
      cursor = Math.max(wd.end, start);
    }
    const name = assEscape(seg.speaker).replace(/,/g, ' ');
    lines.push(
      `Dialogue: 0,${assTime(seg.start_sec)},${assTime(end)},${style},${name},0,0,0,karaoke,${parts.join('').trimEnd()}`,
    );
  }
  return [...header, ...lines, ''].join('\n');
}

// ---------------------------------------------------------------- Auto-bleep

export const DEFAULT_PROFANITY_WORDS = [
  'fuck', 'fucking', 'fucked', 'shit', 'shitty', 'bitch', 'asshole', 'bastard', 'dick', 'cunt', 'motherfucker', 'bullshit',
];

export interface BleepWindow {
  start_sec: number;
  end_sec: number;
  word: string;
  trackKind: TranscriptTrackKind;
}

export function detectProfanityWindows(
  segments: TranscriptSegment[],
  customWords: string[] = [],
  padSec = 0.08,
): BleepWindow[] {
  const bad = new Set([...DEFAULT_PROFANITY_WORDS, ...customWords].map((w) => w.toLowerCase().trim()).filter(Boolean));
  const out: BleepWindow[] = [];
  for (const seg of segments) {
    let words = seg.words ?? [];
    if (words.length === 0) {
      const toks = seg.text.split(/\s+/).filter(Boolean);
      const step = (seg.end_sec - seg.start_sec) / Math.max(toks.length, 1);
      words = toks.map((t, i) => ({ word: t, start: seg.start_sec + i * step, end: seg.start_sec + (i + 1) * step }));
    }
    for (const wd of words) {
      const clean = wd.word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
      if (clean && bad.has(clean)) {
        out.push({
          start_sec: Math.max(0, Number((wd.start - padSec).toFixed(3))),
          end_sec: Number((wd.end + padSec).toFixed(3)),
          word: clean,
          trackKind: seg.trackKind,
        });
      }
    }
  }
  return out.sort((a, b) => a.start_sec - b.start_sec);
}

export interface AutoBleepArgsInput {
  inputPath: string;
  outputPath: string;
  bleepWindows: BleepWindow[];
  profanityWords?: string[];
  audioTrackCount: number;
  includeDiscordConsent?: boolean;
}

export interface AutoBleepPlan {
  ok: boolean;
  error?: string;
  args: string[];
  filterComplex: string;
  processedTracks: number[];
  untouchedTracks: number[];
}

/** 0-based audio stream indexes: 0=Track1 mix, 1=Track2 Game, 2=Track3 Discord, 3=Track4 Mic. */
export function buildAutoBleepFfmpegArgs(input: AutoBleepArgsInput): AutoBleepPlan {
  const count = Math.floor(input.audioTrackCount);
  const processed: number[] = [];
  const empty = (error: string): AutoBleepPlan => ({
    ok: false,
    error,
    args: [],
    filterComplex: '',
    processedTracks: [],
    untouchedTracks: [],
  });
  if (count < 4) return empty('Clip has no Track 4 Mic stream (needs 4 audio tracks).');
  const byTrack = new Map<number, BleepWindow[]>();
  const mixWindows: BleepWindow[] = [];
  for (const w of input.bleepWindows) {
    if (w.end_sec <= w.start_sec) continue;
    const idx = w.trackKind === 'mic' ? 3 : 2;
    if (idx === 2 && input.includeDiscordConsent !== true) continue;
    byTrack.set(idx, [...(byTrack.get(idx) ?? []), w]);
    mixWindows.push(w);
  }
  if (byTrack.size === 0) return empty('No bleep windows to apply.');
  // Track 1 (index 0) is the default master mix containing mic + Discord — must also be bleeped so profanity does not leak on playback (P1-4)
  byTrack.set(0, mixWindows);

  const filters: string[] = [];
  const fmt = (n: number) => n.toFixed(3);
  for (const [idx, wins] of [...byTrack.entries()].sort((a, b) => a[0] - b[0])) {
    const enable = wins.map((w) => `between(t,${fmt(w.start_sec)},${fmt(w.end_sec)})`).join('+');
    const maxEnd = Math.max(...wins.map((w) => w.end_sec)) + 1;
    filters.push(`[0:a:${idx}]volume=enable='${enable}':volume=0[muted${idx}]`);
    filters.push(
      `aevalsrc='0.35*sin(2*PI*1000*t)*gt(${enable},0)':s=48000:d=${fmt(maxEnd)}[beep${idx}]`,
    );
    filters.push(`[muted${idx}][beep${idx}]amix=inputs=2:duration=first:normalize=0[bleeped${idx}]`);
    processed.push(idx);
  }

  const args = ['-y', '-hide_banner', '-i', input.inputPath, '-filter_complex', filters.join(';'), '-map', '0:v?', '-c:v', 'copy'];
  const untouched: number[] = [];
  for (let i = 0; i < count; i++) {
    if (processed.includes(i)) {
      args.push('-map', `[bleeped${i}]`, `-c:a:${i}`, 'aac', `-b:a:${i}`, '192k');
    } else {
      args.push('-map', `0:a:${i}`, `-c:a:${i}`, 'copy');
      untouched.push(i);
    }
  }
  args.push(input.outputPath);
  return {
    ok: true,
    args,
    filterComplex: filters.join(';'),
    processedTracks: processed,
    untouchedTracks: untouched,
  };
}
