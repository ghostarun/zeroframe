import type { OcrHudLine } from './matchDetector.js';

export type MatchOutcome = 'victory' | 'defeat' | 'draw';

/** End words of every game language, without accents: en, fr, de, es, pt, it, pl, tr, ru, ja, zh, ko. */
const ENGLISH_OUTCOMES: Record<MatchOutcome, string[]> = {
  victory: ['VICTORY'],
  defeat: ['DEFEATED', 'DEFEAT'],
  draw: ['DRAW'],
};
const LOCALIZED_OUTCOMES: Record<MatchOutcome, string[]> = {
  victory: ['VICTOIRE', 'SIEG', 'VICTORIA', 'VITORIA', 'VITTORIA', 'ZWYCIESTWO', 'ZAFER', 'ПОБЕДА', '勝利', '胜利', '승리'],
  defeat: ['DEFAITE', 'NIEDERLAGE', 'DERROTA', 'SCONFITTA', 'PORAZKA', 'YENILGI', 'ПОРАЖЕНИЕ', '敗北', '戰敗', '失败', '패배'],
  draw: ['EGALITE', 'UNENTSCHIEDEN', 'EMPATE', 'PAREGGIO', 'REMIS', 'BERABERE', 'НИЧЬЯ', '引き分け', '平手', '平局', '무승부'],
};
const OUTCOME_OF_WORD = new Map<string, MatchOutcome>();
for (const table of [ENGLISH_OUTCOMES, LOCALIZED_OUTCOMES]) {
  for (const [outcome, words] of Object.entries(table)) {
    for (const w of words) OUTCOME_OF_WORD.set(foldForWords(w), outcome as MatchOutcome);
  }
}

/** Accents off, and no spaces between Asian characters, where text recognition likes to put them. */
export function foldForWords(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/(?<=[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af])\s+(?=[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af])/g, '');
}

const NO_WORD = '[^\\p{L}\\p{N}]*';
const OUTCOME_WORD = `(${[...OUTCOME_OF_WORD.keys()].join('|')})`;
const LOCALIZED_END_RE = new RegExp(
  `(?<!\\p{L})(?:${Object.values(LOCALIZED_OUTCOMES).flat().map(foldForWords).join('|')})(?!\\p{L})`,
  'iu',
);
/** The word alone, or the word with the score next to it ("VICTORY 13-9", "DEFEAT! | 0-3"). */
const BANNER_RE = new RegExp(`^${NO_WORD}${OUTCOME_WORD}${NO_WORD}(?:\\d{1,2}\\s*[-–—|]\\s*\\d{1,2}${NO_WORD})?$`, 'iu');
/** Subtitle of the announcer. Overwatch's own banner is slanted and often unreadable, this line is not. */
const ANNOUNCER_RE = new RegExp(`(?<!\\p{L})ATHENA[^\\p{L}]{0,4}${OUTCOME_WORD}(?!\\p{L})`, 'iu');
/** Header of the page after the match: "DEFEAT / ILIOS". */
const HEADER_RE = new RegExp(`^${NO_WORD}${OUTCOME_WORD}\\s*[/|]\\s*\\p{L}`, 'iu');
const SCORE_RE = /(?<![\d:.,/])(\d{1,2})\s*[-–—|]\s*(\d{1,2})(?![\d:.,/])/;
const THE_FINALS_WIN_RE = /\b(?:WINNERS?|TOURNAMENT\s+WIN|YOU\s+WIN)\b/i;

/** "A MOMENT AGO - 7:34" */
const JUST_NOW_RE = /\bMOMENTS?\s+AGO\b\W*(?:(\d{1,2})\s*[:.]\s*(\d{2}))?/i;

/** Chat and voice lines are about 2 % of the picture high; "ROUND 1 COMPLETE" and the big banners are 5 % and more. */
const CHAT_MAX_H_PCT = 5;

/** Chat and voice lines: bottom left. A team mate typing "victory" is not the end of the match. */
export function isChatArea(line: OcrHudLine): boolean {
  return line.xPct <= 35 && line.yPct >= 45 && !(line.hPct !== undefined && line.hPct >= CHAT_MAX_H_PCT);
}

function toOutcome(word: string): MatchOutcome {
  return OUTCOME_OF_WORD.get(word.toUpperCase()) ?? 'defeat';
}

/** End word of a game that is not set to English. The caller checks that the line is as large as a banner. */
export function hasLocalizedEndWord(text: string): boolean {
  return LOCALIZED_END_RE.test(foldForWords(text));
}

/** Lists of finished matches (Overwatch HISTORY, VALORANT career): results, scores and maps of other matches. */
export function isMatchHistoryPage(lines: OcrHudLine[]): boolean {
  const text = lines.map((l) => l.text).join(' | ');
  if (/\bMATCH\s+HISTORY\b/i.test(text)) return true;
  if (/\bGAME\s+REPORTS\b/i.test(text) && /\b(?:REPLAYS|HIGHLIGHTS|HISTORY)\b/i.test(text)) return true;
  if ((text.match(/\b(?:MOMENTS?|MINUTES?|HOURS?|DAYS?|WEEKS?)\s+AGO\b/gi) ?? []).length >= 2) return true;
  // Several result cells below each other.
  const cells = lines.filter((l) => BANNER_RE.test(foldForWords(l.text.trim())));
  return cells.length >= 3;
}

/**
 * Result of THIS match, read only from its own end screen: the banner, the announcer's subtitle or the header of
 * the page after it. Chat, the kill feed and lists of older matches never count.
 */
export function readMatchOutcome(game: string, lines: OcrHudLine[]): MatchOutcome | null {
  if (!lines.length || isMatchHistoryPage(lines)) return null;
  for (const l of lines) {
    const text = foldForWords(l.text.trim());
    if (/\bROUND\b/i.test(text)) continue;
    const announcer = game === 'overwatch2' ? ANNOUNCER_RE.exec(text) : null;
    if (announcer && l.xPct > 20) return toOutcome(announcer[1]!);
    if (isChatArea(l)) continue;
    const header = l.yPct < 25 && l.xPct <= 40 ? HEADER_RE.exec(text) : null;
    if (header) return toOutcome(header[1]!);
    // The kill feed is top right; a player can be called "Victory".
    if (l.xPct >= 68 && l.yPct <= 40) continue;
    if (l.yPct > 80) continue;
    // Real banners are large. Small text with the same word is a button, a label or a name.
    if (l.hPct !== undefined && l.hPct < 3) continue;
    const banner = BANNER_RE.exec(text);
    if (banner) return toOutcome(banner[1]!);
    if (game === 'the_finals' && THE_FINALS_WIN_RE.test(text)) return 'victory';
  }
  return null;
}

/** Final score from the match's own end screen, own team first. */
export function readFinalScore(game: string, lines: OcrHudLine[]): string | null {
  if (!lines.length || isMatchHistoryPage(lines)) return null;
  const max = game === 'overwatch2' ? 10 : game === 'valorant' ? 40 : 99;
  const valid = (a: number, b: number): string | null => (a <= max && b <= max ? `${a}-${b}` : null);

  // Overwatch: "0 | 3" above the words FINAL SCORE.
  const caption = lines.find((l) => /\bFINAL\s+SCORE\b/i.test(l.text) && !isChatArea(l));
  if (caption) {
    const above = lines.filter(
      (l) => l.yPct < caption.yPct && l.yPct >= caption.yPct - 28 && l.xPct >= 35 && l.xPct <= 62 && /^[\d\s|:Il!-]+$/.test(l.text.trim()),
    );
    const digits = above
      .sort((a, b) => a.xPct - b.xPct)
      .flatMap((l) => l.text.match(/\d{1,2}/g) ?? [])
      .map(Number);
    if (digits.length === 2) return valid(digits[0]!, digits[1]!);
  }

  const outcome = lines.find((l) => !isChatArea(l) && BANNER_RE.test(foldForWords(l.text.trim())) && (l.hPct === undefined || l.hPct >= 3));
  if (!outcome) return null;
  const beside = SCORE_RE.exec(outcome.text);
  if (beside) return valid(Number(beside[1]), Number(beside[2]));
  // VALORANT: 13  VICTORY  9 on one row.
  const row = lines.filter((l) => l !== outcome && Math.abs(l.yPct - outcome.yPct) <= 5 && /^\d{1,2}$/.test(l.text.trim()));
  const left = row.filter((l) => l.xPct < outcome.xPct && l.xPct >= outcome.xPct - 30).sort((a, b) => b.xPct - a.xPct)[0];
  const right = row.filter((l) => l.xPct > outcome.xPct && l.xPct <= outcome.xPct + 40).sort((a, b) => a.xPct - b.xPct)[0];
  if (left && right) return valid(Number(left.text), Number(right.text));
  // A separate "13 - 9" close to the banner.
  for (const l of lines) {
    if (l === outcome || isChatArea(l) || l.xPct < 25 || l.xPct > 70 || Math.abs(l.yPct - outcome.yPct) > 25) continue;
    const m = /^\W*(\d{1,2})\s*[-–—|]\s*(\d{1,2})\W*$/.exec(l.text.trim());
    if (m) return valid(Number(m[1]), Number(m[2]));
  }
  return null;
}

export interface HistoryRow {
  result: MatchOutcome;
  score: string | null;
  /** Text left of the row, holds the map name. */
  mapText: string | null;
  durationSec: number | null;
}

/**
 * Overwatch's HISTORY page right after a match: the row "A MOMENT AGO" is the match that just ended. Use it only for
 * frames well after the match began, so it cannot be the match before.
 */
export function readJustFinishedHistoryRow(lines: OcrHudLine[]): HistoryRow | null {
  if (!isMatchHistoryPage(lines)) return null;
  const when = lines.find((l) => JUST_NOW_RE.test(l.text));
  if (!when) return null;
  const row = lines.filter((l) => l !== when && Math.abs(l.yPct - when.yPct) <= 2.5);
  const cell = row.find((l) => l.xPct > when.xPct && BANNER_RE.test(foldForWords(l.text.trim())));
  const word = cell ? BANNER_RE.exec(foldForWords(cell.text.trim())) : null;
  if (!cell || !word) return null;
  const score = SCORE_RE.exec(cell.text);
  const time = JUST_NOW_RE.exec(when.text)!;
  const map = row.filter((l) => l.xPct < 50 && /[A-Z]{3}/i.test(l.text)).sort((a, b) => a.xPct - b.xPct)[0];
  return {
    result: toOutcome(word[1]!),
    score: score ? `${Number(score[1])}-${Number(score[2])}` : null,
    mapText: map?.text.trim() ?? null,
    durationSec: time[1] ? Number(time[1]) * 60 + Number(time[2]) : null,
  };
}
