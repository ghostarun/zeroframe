import assert from 'node:assert/strict';
import http from 'node:http';
import { after, describe, it } from 'node:test';
import express from 'express';
import { ZeroFrameDB } from '../src/db.js';
import type { ControllerContext } from '../src/context.js';
import { createLibraryRouter } from '../src/routes/library.js';
import { browseLibrary } from '../src/services/libraryBrowse.js';
import {
  SMART_FILTER_ORDER,
  evaluateItemRecommendation,
} from '../src/services/libraryRecommendations.js';

const GB = 1024 * 1024 * 1024;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW_MS = Date.parse('2026-12-22T00:00:00.000Z');
const isoAgo = (ms: number): string => new Date(NOW_MS - ms).toISOString();

const openDbs: ZeroFrameDB[] = [];
function makeDb(): ZeroFrameDB {
  const db = new ZeroFrameDB(':memory:');
  openDbs.push(db);
  return db;
}

after(() => {
  for (const db of openDbs) {
    if (db.isOpen()) db.close();
  }
});

/**
 * Seeds a realistic mixed library where the 3 most recent matches are automatically protected
 * as `recent`, and older matches exercise every recommendation verdict & smart filter.
 */
function seedFixtureLibrary(): ZeroFrameDB {
  const db = makeDb();
  const raw = db.getRawDatabase();

  // --- 3 most recent matches (indices 0, 1, 2 by ended_at/started_at DESC) ---
  // M1: Recent VALORANT match on Corrode playing Waylay (5h ago)
  db.createMatch({
    id: 'm_recent_val',
    game: 'valorant',
    map_name: 'Corrode',
    game_mode: 'competitive',
    started_at: isoAgo(5 * HOUR),
    ended_at: isoAgo(4 * HOUR),
    duration_sec: 2100,
    status: 'completed',
  });
  db.updateMatchMeta('m_recent_val', { heroOrAgent: 'Waylay' });
  db.createClip({
    id: 'c_recent_val_1',
    match_id: 'm_recent_val',
    title: 'VAL Corrode Part 1',
    game: 'valorant',
    source_type: 'segment',
    file_path: 'C:\\clips\\val_corrode_1.mkv',
    duration_sec: 1200,
    size_bytes: Math.round(0.6 * GB),
    reviewed: false,
    tags: ['clutch-night', 'waylay'],
    created_at: isoAgo(5 * HOUR),
  });
  db.createClip({
    id: 'c_recent_val_2',
    match_id: 'm_recent_val',
    title: 'VAL Corrode Part 2',
    game: 'valorant',
    source_type: 'segment',
    file_path: 'C:\\clips\\val_corrode_2.mkv',
    duration_sec: 900,
    size_bytes: Math.round(0.5 * GB),
    reviewed: false,
    tags: ['ranked'],
    created_at: isoAgo(5 * HOUR - 900_000),
  });
  db.createMarker({
    id: 'mk_recent_1',
    clip_id: 'c_recent_val_1',
    match_id: 'm_recent_val',
    timestamp_sec: 120,
    kind: 'ace',
    label: 'Waylay Ace',
    source: 'manual',
    review_state: 'accepted',
  });

  // M2: Recent Overwatch 2 match (10h ago)
  db.createMatch({
    id: 'm_recent_ow2',
    game: 'overwatch2',
    map_name: "King's Row",
    game_mode: 'hybrid',
    started_at: isoAgo(10 * HOUR),
    ended_at: isoAgo(9.5 * HOUR),
    duration_sec: 900,
    status: 'completed',
  });
  db.updateMatchMeta('m_recent_ow2', { heroOrAgent: 'Tracer' });
  db.createClip({
    id: 'c_recent_ow2',
    match_id: 'm_recent_ow2',
    title: 'OW2 Kings Row',
    game: 'overwatch2',
    source_type: 'segment',
    file_path: 'C:\\clips\\ow2_kr.mkv',
    duration_sec: 900,
    size_bytes: Math.round(0.8 * GB),
    reviewed: true,
    created_at: isoAgo(10 * HOUR),
  });

  // M3: Recent THE FINALS match (20h ago)
  db.createMatch({
    id: 'm_recent_finals',
    game: 'the_finals',
    map_name: 'Seoul',
    game_mode: 'quick_cash',
    started_at: isoAgo(20 * HOUR),
    ended_at: isoAgo(19.5 * HOUR),
    duration_sec: 720,
    status: 'completed',
  });
  db.createClip({
    id: 'c_recent_finals',
    match_id: 'm_recent_finals',
    title: 'THE FINALS Seoul',
    game: 'the_finals',
    source_type: 'segment',
    file_path: 'C:\\clips\\tf_seoul.mkv',
    duration_sec: 720,
    size_bytes: Math.round(0.7 * GB),
    reviewed: true,
    created_at: isoAgo(20 * HOUR),
  });

  // --- Older matches (NOT in latest 3) ---

  // M4: Broken frozen login-splash capture (37 min @ 0.9 Mbps, 5 days ago, reviewed)
  const brokenDurationSec = 37 * 60; // 2220s
  const brokenSizeBytes = Math.round((0.9 * 1_000_000 * brokenDurationSec) / 8); // ~249.75 MB
  db.createMatch({
    id: 'm_broken',
    game: 'overwatch2',
    map_name: 'Dorado',
    game_mode: 'escort',
    started_at: isoAgo(5 * DAY),
    ended_at: isoAgo(5 * DAY - brokenDurationSec * 1000),
    duration_sec: brokenDurationSec,
    status: 'completed',
  });
  db.createClip({
    id: 'c_broken',
    match_id: 'm_broken',
    title: 'Frozen Login Splash',
    game: 'overwatch2',
    source_type: 'segment',
    file_path: 'C:\\clips\\ow2_broken.mkv',
    duration_sec: brokenDurationSec,
    size_bytes: brokenSizeBytes,
    reviewed: true,
    created_at: isoAgo(5 * DAY),
  });

  // M5: Safe-to-free old reviewed unprotected match (10 days ago, 1.5 GB, 0 highlights, 0 favs)
  db.createMatch({
    id: 'm_safe_delete',
    game: 'valorant',
    map_name: 'Ascent',
    game_mode: 'unrated',
    started_at: isoAgo(10 * DAY),
    ended_at: isoAgo(10 * DAY - 1800_000),
    duration_sec: 1800,
    status: 'completed',
  });
  db.createClip({
    id: 'c_safe_delete',
    match_id: 'm_safe_delete',
    title: 'Old Ascent Match',
    game: 'valorant',
    source_type: 'segment',
    file_path: 'C:\\clips\\val_ascent_old.mkv',
    duration_sec: 1800,
    size_bytes: Math.round(1.5 * GB),
    reviewed: true,
    created_at: isoAgo(10 * DAY),
  });

  // M6: Unanalyzed old match (12 days ago, 2.0 GB, unreviewed, 0 markers) -> analyse_first & huge_no_highlights & old_unreviewed
  db.createMatch({
    id: 'm_unscanned',
    game: 'overwatch2',
    map_name: 'Ilios',
    game_mode: 'control',
    started_at: isoAgo(12 * DAY),
    ended_at: isoAgo(12 * DAY - 1200_000),
    duration_sec: 1200,
    status: 'completed',
  });
  db.createClip({
    id: 'c_unscanned',
    match_id: 'm_unscanned',
    title: 'Unscanned Ilios',
    game: 'overwatch2',
    source_type: 'segment',
    file_path: 'C:\\clips\\ow2_ilios.mkv',
    duration_sec: 1200,
    size_bytes: Math.round(2.0 * GB),
    reviewed: false,
    created_at: isoAgo(12 * DAY),
  });

  // M7: Huge match with favorite & trusted highlights (8 days ago, 2.4 GB) -> trim
  db.createMatch({
    id: 'm_trim',
    game: 'valorant',
    map_name: 'Corrode',
    game_mode: 'competitive',
    started_at: isoAgo(8 * DAY),
    ended_at: isoAgo(8 * DAY - 1500_000),
    duration_sec: 1500,
    status: 'completed',
  });
  db.updateMatchMeta('m_trim', { heroOrAgent: 'Jett' });
  db.createClip({
    id: 'c_trim',
    match_id: 'm_trim',
    title: 'Corrode Big Carry',
    game: 'valorant',
    source_type: 'segment',
    file_path: 'C:\\clips\\val_corrode_big.mkv',
    duration_sec: 1500,
    size_bytes: Math.round(2.4 * GB),
    reviewed: true,
    created_at: isoAgo(8 * DAY),
  });
  db.createFavorite({
    id: 'fav_trim_1',
    clip_id: 'c_trim',
    target_type: 'moment',
    start_ms: 100_000,
    end_ms: 130_000,
    label: 'Insane 4K',
  });
  db.createMarker({
    id: 'mk_trim_1',
    clip_id: 'c_trim',
    match_id: 'm_trim',
    timestamp_sec: 110,
    kind: 'multikill',
    label: '4K',
    source: 'valorant_scanner',
    review_state: 'accepted',
  });
  db.createMarker({
    id: 'mk_trim_2',
    clip_id: 'c_trim',
    match_id: 'm_trim',
    timestamp_sec: 420,
    kind: 'clutch',
    label: '1v3 Clutch',
    source: 'valorant_scanner',
    review_state: 'accepted',
  });
  db.createMarker({
    id: 'mk_trim_3',
    clip_id: 'c_trim',
    match_id: 'm_trim',
    timestamp_sec: 900,
    kind: 'kill',
    label: 'Op pick',
    source: 'valorant_scanner',
    review_state: 'accepted',
  });

  // M8: Unreviewed match with suggested candidate markers (4 days ago, 0.9 GB) -> review
  db.createMatch({
    id: 'm_review',
    game: 'the_finals',
    map_name: 'Monaco',
    game_mode: 'world_tour',
    started_at: isoAgo(4 * DAY),
    ended_at: isoAgo(4 * DAY - 900_000),
    duration_sec: 900,
    status: 'completed',
  });
  db.createClip({
    id: 'c_review',
    match_id: 'm_review',
    title: 'Monaco Cashout',
    game: 'the_finals',
    source_type: 'segment',
    file_path: 'C:\\clips\\tf_monaco.mkv',
    duration_sec: 900,
    size_bytes: Math.round(0.9 * GB),
    reviewed: false,
    created_at: isoAgo(4 * DAY),
  });
  db.createMarker({
    id: 'mk_rev_1',
    clip_id: 'c_review',
    match_id: 'm_review',
    timestamp_sec: 200,
    kind: 'hype',
    label: 'Loud steal',
    source: 'hype_audio',
    review_state: 'suggested',
  });
  db.createMarker({
    id: 'mk_rev_2',
    clip_id: 'c_review',
    match_id: 'm_review',
    timestamp_sec: 550,
    kind: 'laugh',
    label: 'Funny wipe',
    source: 'hype_audio',
    review_state: 'suggested',
  });

  // M9: Pinned old match (15 days ago, Marvel Rivals -> game bucket 'other') -> keep
  db.createMatch({
    id: 'm_pinned_other',
    game: 'marvel_rivals',
    map_name: 'Tokyo 2099',
    game_mode: 'convoy',
    started_at: isoAgo(15 * DAY),
    ended_at: isoAgo(15 * DAY - 600_000),
    duration_sec: 600,
    status: 'completed',
  });
  db.createClip({
    id: 'c_pinned_other',
    match_id: 'm_pinned_other',
    title: 'Marvel Rivals Keep',
    game: 'marvel_rivals',
    source_type: 'segment',
    file_path: 'C:\\clips\\mr_tokyo.mkv',
    duration_sec: 600,
    size_bytes: Math.round(0.6 * GB),
    pinned: true,
    reviewed: true,
    tags: ['montage'],
    created_at: isoAgo(15 * DAY),
  });

  // Standalone F8 Replay clip -> always kind: 'replay', key: 'clip:<id>', protected: true
  db.createClip({
    id: 'c_replay_1',
    title: 'F8 Waylay Flick',
    game: 'valorant',
    source_type: 'replay',
    file_path: 'C:\\clips\\replay_waylay.mkv',
    duration_sec: 120,
    size_bytes: Math.round(0.15 * GB),
    reviewed: false,
    tags: ['waylay', 'replay'],
    created_at: isoAgo(3 * DAY),
  });

  // Export clip -> must NOT appear in browseLibrary
  db.createClip({
    id: 'c_export_1',
    title: 'Discord Export',
    game: 'valorant',
    source_type: 'export',
    file_path: 'C:\\clips\\export_discord.mp4',
    duration_sec: 30,
    size_bytes: 10_000_000,
    reviewed: true,
    created_at: isoAgo(1 * DAY),
  });

  // Mark one old match as belonging to a reel_draft to ensure 'reel' protection works too
  raw
    .prepare(`INSERT INTO reel_drafts (id, title, scope_json, updated_at) VALUES (?, ?, ?, ?)`)
    .run('draft_1', 'Test Reel', '{}', isoAgo(1 * DAY));
  raw
    .prepare(
      `INSERT INTO reel_items (id, draft_id, clip_id, start_ms, end_ms, ordinal, label, source_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('ri_1', 'draft_1', 'c_pinned_other', 0, 10000, 0, 'Intro', 'custom');

  // v9.0.0: "reviewed" in the library means watched by the player; the scanner's own flag no longer counts.
  for (const clip of db.listClips({ limit: 500 })) if (clip.reviewed) db.updateClip(clip.id, { viewed: true });

  return db;
}

describe('v8.9.0 libraryRecommendations', () => {
  it('evaluates recommendation verdicts with strict first-match-wins priority', () => {
    const base = {
      kind: 'match' as const,
      durationSec: 1800,
      sizeBytes: Math.round(1.5 * GB),
      bitrateMbps: 7.0,
      createdAt: isoAgo(10 * DAY),
      pinned: false,
      reviewed: true,
      protected: false,
      protectionReasons: [] as string[],
      isRecentMatch: false,
      inReel: false,
      analyzed: true,
      highlightCount: 0,
      favoriteCount: 0,
      candidateMarkerCount: 0,
    };

    // 1. keep — replay / pinned / in reel / recent
    const replayRec = evaluateItemRecommendation({ ...base, kind: 'replay', protected: true }, NOW_MS);
    assert.equal(replayRec.verdict, 'keep');
    assert.equal(replayRec.label, 'Saved clip · Protected');
    assert.equal(replayRec.reclaimableBytes, 0);

    const pinnedRec = evaluateItemRecommendation(
      { ...base, pinned: true, protected: true, bitrateMbps: 0.9, protectionReasons: ['pinned'] },
      NOW_MS,
    );
    assert.equal(pinnedRec.verdict, 'keep');
    assert.equal(pinnedRec.label, 'Pinned · Keep');

    const recentRec = evaluateItemRecommendation(
      { ...base, isRecentMatch: true, protected: true, protectionReasons: ['recent'] },
      NOW_MS,
    );
    assert.equal(recentRec.verdict, 'keep');
    assert.equal(recentRec.label, 'Recent match · Keep');

    const reelRec = evaluateItemRecommendation(
      { ...base, inReel: true, protected: true, protectionReasons: ['reel'] },
      NOW_MS,
    );
    assert.equal(reelRec.verdict, 'keep');
    assert.equal(reelRec.label, 'In Reel · Keep');

    // 2. delete_broken — 37 min @ 0.9 Mbps
    const brokenSize = Math.round((0.9 * 1_000_000 * 2220) / 8);
    const brokenRec = evaluateItemRecommendation(
      { ...base, durationSec: 2220, sizeBytes: brokenSize, bitrateMbps: 0.9 },
      NOW_MS,
    );
    assert.equal(brokenRec.verdict, 'delete_broken');
    assert.equal(brokenRec.label, 'Very low bitrate · Check before deleting');
    assert.equal(brokenRec.reclaimableBytes, brokenSize);

    // 3. analyse_first
    const analyseRec = evaluateItemRecommendation({ ...base, reviewed: false, analyzed: false }, NOW_MS);
    assert.equal(analyseRec.verdict, 'analyse_first');
    assert.equal(analyseRec.label, 'Not scanned yet · Scan before deciding');

    // 4. trim — > 1.2 GB with favorites or trusted highlights (beats favorited keep!)
    const trimRec = evaluateItemRecommendation(
      {
        ...base,
        sizeBytes: Math.round(2.4 * GB),
        favoriteCount: 1,
        highlightCount: 3,
        protected: true,
        protectionReasons: ['favorite'],
      },
      NOW_MS,
    );
    assert.equal(trimRec.verdict, 'trim');
    assert.match(trimRec.label, /^Has highlights · Trim & save ~\d+\.\d+ GB$/);
    assert.ok(trimRec.reclaimableBytes > 0 && trimRec.reclaimableBytes < Math.round(2.4 * GB));

    // 5. review — unreviewed match with candidate markers
    const reviewRec = evaluateItemRecommendation(
      { ...base, sizeBytes: Math.round(0.8 * GB), reviewed: false, candidateMarkerCount: 4 },
      NOW_MS,
    );
    assert.equal(reviewRec.verdict, 'review');
    assert.equal(reviewRec.label, '4 markers · Quick review');

    // 6. delete — passes every Safe-to-Free rule
    const deleteRec = evaluateItemRecommendation(base, NOW_MS);
    assert.equal(deleteRec.verdict, 'delete');
    assert.equal(deleteRec.label, '30 min · 1.5 GB · 0 favorites · Safe to delete');
    assert.equal(deleteRec.reclaimableBytes, base.sizeBytes);
  });
});

describe('v8.9.0 browseLibrary', () => {
  it('groups match segments into 1 match item and exposes standalone F8 replays separately', () => {
    const db = seedFixtureLibrary();
    const res = browseLibrary(db, { nowMs: NOW_MS });

    // 9 matches + 1 standalone replay = 10 items (export excluded)
    assert.equal(res.total, 10);
    assert.equal(res.items.length, 10);
    assert.equal(res.facets.byType.match, 9);
    assert.equal(res.facets.byType.replay, 1);

    const recentVal = res.items.find((i) => i.key === 'match:m_recent_val');
    assert.ok(recentVal);
    assert.equal(recentVal.kind, 'match');
    assert.equal(recentVal.heroClipId, 'c_recent_val_1');
    assert.equal(recentVal.thumbUrl, '/api/clips/c_recent_val_1/thumb?t=120&pick=1');
    assert.equal(recentVal.durationSec, 2100);
    assert.equal(recentVal.sizeBytes, Math.round(0.6 * GB) + Math.round(0.5 * GB));
    assert.equal(recentVal.highlightCount, 1);
    assert.equal(recentVal.recommendation.verdict, 'keep');
    assert.equal(recentVal.recommendation.label, 'Recent match · Keep');

    const replay = res.items.find((i) => i.key === 'clip:c_replay_1');
    assert.ok(replay);
    assert.equal(replay.kind, 'replay');
    assert.equal(replay.protected, true);
    assert.ok(replay.protectionReasons.includes('replay'));
    assert.equal(replay.recommendation.verdict, 'keep');
    assert.equal(replay.recommendation.label, 'Saved clip · Protected');
    assert.equal(replay.thumbUrl, '/api/clips/c_replay_1/thumb?t=10');

    // Exports never appear
    assert.equal(res.items.find((i) => i.id === 'c_export_1'), undefined);
  });

  it('supports sorting (largest, newest, highlights, unreviewed) and deterministic pagination', () => {
    const db = seedFixtureLibrary();

    const largest = browseLibrary(db, { sort: 'largest', nowMs: NOW_MS });
    assert.equal(largest.items[0]?.id, 'm_trim'); // 2.4 GB
    assert.equal(largest.items[1]?.id, 'm_unscanned'); // 2.0 GB
    assert.equal(largest.items[2]?.id, 'm_safe_delete'); // 1.5 GB
    for (let i = 1; i < largest.items.length; i++) {
      assert.ok(largest.items[i - 1]!.sizeBytes >= largest.items[i]!.sizeBytes);
    }

    const newest = browseLibrary(db, { sort: 'newest', nowMs: NOW_MS });
    assert.equal(newest.items[0]?.id, 'm_recent_val');
    assert.equal(newest.items[1]?.id, 'm_recent_ow2');
    assert.equal(newest.items[2]?.id, 'm_recent_finals');

    const highlights = browseLibrary(db, { sort: 'highlights', nowMs: NOW_MS });
    assert.equal(highlights.items[0]?.id, 'm_trim'); // 3 trusted highlights
    assert.equal(highlights.items[0]?.highlightCount, 3);
    assert.equal(highlights.items[1]?.id, 'm_recent_val'); // 1 trusted highlight

    const unreviewed = browseLibrary(db, { sort: 'unreviewed', nowMs: NOW_MS });
    const firstReviewedIdx = unreviewed.items.findIndex((i) => i.reviewed);
    assert.ok(firstReviewedIdx > 0);
    assert.ok(unreviewed.items.slice(0, firstReviewedIdx).every((i) => !i.reviewed));
    assert.ok(unreviewed.items.slice(firstReviewedIdx).every((i) => i.reviewed));

    const page1 = browseLibrary(db, { sort: 'largest', offset: 0, limit: 3, nowMs: NOW_MS });
    const page2 = browseLibrary(db, { sort: 'largest', offset: 3, limit: 3, nowMs: NOW_MS });
    assert.equal(page1.items.length, 3);
    assert.equal(page1.total, 10);
    assert.equal(page1.hasMore, true);
    assert.deepEqual(
      page1.items.map((i) => i.key),
      largest.items.slice(0, 3).map((i) => i.key),
    );
    assert.deepEqual(
      page2.items.map((i) => i.key),
      largest.items.slice(3, 6).map((i) => i.key),
    );
  });

  it('searches across heroOrAgent (Waylay), mapName (Corrode), tags, and game', () => {
    const db = seedFixtureLibrary();

    const waylay = browseLibrary(db, { q: 'Waylay', nowMs: NOW_MS });
    // Matches both m_recent_val (heroOrAgent='Waylay' + tag) and c_replay_1 (title + tag)
    assert.deepEqual(
      waylay.items.map((i) => i.key).sort(),
      ['clip:c_replay_1', 'match:m_recent_val'],
    );

    const corrode = browseLibrary(db, { q: 'Corrode', nowMs: NOW_MS });
    assert.deepEqual(
      corrode.items.map((i) => i.key).sort(),
      ['match:m_recent_val', 'match:m_trim'],
    );

    const byTag = browseLibrary(db, { q: 'montage', nowMs: NOW_MS });
    assert.deepEqual(
      byTag.items.map((i) => i.key),
      ['match:m_pinned_other'],
    );
  });

  it('applies multi-facet filters (game, type, protection, review, range, minBytes)', () => {
    const db = seedFixtureLibrary();

    const valAndOther = browseLibrary(db, { game: 'valorant,other', nowMs: NOW_MS });
    assert.equal(valAndOther.facets.byGame.overwatch2, 0);
    assert.equal(valAndOther.facets.byGame.the_finals, 0);
    assert.equal(valAndOther.facets.byGame.valorant + valAndOther.facets.byGame.other, valAndOther.total);
    assert.ok(valAndOther.items.some((i) => i.id === 'm_pinned_other'));

    const bigReclaimable = browseLibrary(db, {
      type: 'match',
      protection: 'reclaimable',
      minBytes: GB,
      nowMs: NOW_MS,
    });
    assert.deepEqual(
      bigReclaimable.items.map((i) => i.id).sort(),
      ['m_safe_delete', 'm_unscanned'],
    );

    const last24h = browseLibrary(db, { range: '24h', nowMs: NOW_MS });
    assert.deepEqual(
      last24h.items.map((i) => i.id).sort(),
      ['m_recent_finals', 'm_recent_ow2', 'm_recent_val'],
    );

    const reviewedOnly = browseLibrary(db, { review: 'reviewed', nowMs: NOW_MS });
    assert.ok(reviewedOnly.items.every((i) => i.reviewed));
    assert.equal(reviewedOnly.facets.byReview.unreviewed, 0);
    assert.equal(reviewedOnly.facets.byReview.reviewed, reviewedOnly.total);
  });

  it('computes smart filter chip totals and facets that exactly match filtered item counts and bytes', () => {
    const db = seedFixtureLibrary();
    const unfiltered = browseLibrary(db, { nowMs: NOW_MS });

    // Every facet group sums to exact `total`
    const sumVals = (obj: Record<string, number>) => Object.values(obj).reduce((a, b) => a + b, 0);
    assert.equal(sumVals(unfiltered.facets.byGame), unfiltered.total);
    assert.equal(sumVals(unfiltered.facets.byType), unfiltered.total);
    assert.equal(sumVals(unfiltered.facets.byProtection), unfiltered.total);
    assert.equal(sumVals(unfiltered.facets.byReview), unfiltered.total);

    // Every smart chip matches the exact result of filtering by that smart chip
    assert.equal(unfiltered.smart.length, SMART_FILTER_ORDER.length);
    for (const chip of unfiltered.smart) {
      const filtered = browseLibrary(db, { smart: chip.id, nowMs: NOW_MS });
      assert.equal(filtered.total, chip.count, `count mismatch for ${chip.id}`);
      assert.equal(filtered.totalBytes, chip.bytes, `bytes mismatch for ${chip.id}`);
      assert.equal(
        filtered.items.reduce((s, i) => s + i.sizeBytes, 0),
        chip.bytes,
        `item sum mismatch for ${chip.id}`,
      );
    }

    const chipById = new Map(unfiltered.smart.map((c) => [c.id, c]));
    assert.equal(chipById.get('broken_captures')?.count, 1);
    assert.equal(chipById.get('safe_to_free')?.count, 2); // m_broken + m_safe_delete
    assert.equal(chipById.get('huge_no_highlights')?.count, 2); // m_safe_delete (1.5 GB) + m_unscanned (2.0 GB)
    assert.equal(chipById.get('protected_keepsakes')?.count, 6); // 3 recent + m_trim (fav) + m_pinned_other (pin/reel) + c_replay_1

    // Same invariant holds with base filters active
    const valBase = browseLibrary(db, { game: 'valorant', nowMs: NOW_MS });
    for (const chip of valBase.smart) {
      const filtered = browseLibrary(db, { game: 'valorant', smart: chip.id, nowMs: NOW_MS });
      assert.equal(filtered.total, chip.count, `valorant count mismatch for ${chip.id}`);
      assert.equal(filtered.totalBytes, chip.bytes, `valorant bytes mismatch for ${chip.id}`);
    }
  });

  it('fires exact recommendation verdicts on seeded DB records', () => {
    const db = seedFixtureLibrary();
    const res = browseLibrary(db, { nowMs: NOW_MS });
    const byKey = new Map(res.items.map((i) => [i.key, i]));

    assert.equal(byKey.get('match:m_broken')?.recommendation.verdict, 'delete_broken');
    assert.equal(byKey.get('match:m_broken')?.bitrateMbps, 0.9);
    assert.equal(byKey.get('match:m_pinned_other')?.recommendation.verdict, 'keep');
    assert.equal(byKey.get('match:m_pinned_other')?.recommendation.label, 'Pinned · Keep');
    assert.equal(byKey.get('match:m_recent_val')?.recommendation.verdict, 'keep');
    assert.equal(byKey.get('match:m_recent_val')?.recommendation.label, 'Recent match · Keep');
    assert.equal(byKey.get('match:m_unscanned')?.recommendation.verdict, 'analyse_first');
    assert.equal(byKey.get('match:m_trim')?.recommendation.verdict, 'trim');
    assert.equal(byKey.get('match:m_review')?.recommendation.verdict, 'review');
    assert.equal(byKey.get('match:m_review')?.recommendation.label, '2 markers · Quick review');
    assert.equal(byKey.get('match:m_safe_delete')?.recommendation.verdict, 'delete');
    assert.equal(
      byKey.get('match:m_safe_delete')?.recommendation.label,
      '30 min · 1.5 GB · 0 favorites · Safe to delete',
    );
  });
});

describe('v8.9.0 GET /api/library/browse route', () => {
  it('mounts cleanly and serves filtered browse JSON', async () => {
    const db = seedFixtureLibrary();
    const app = express();
    app.use('/api/library', createLibraryRouter({ db } as ControllerContext));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const res = await fetch(
        `http://127.0.0.1:${addr.port}/api/library/browse?q=Corrode&sort=largest&limit=5`,
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        total: number;
        items: Array<{ key: string }>;
        smart: Array<{ id: string }>;
        facets: { byType: { match: number; replay: number } };
      };
      assert.equal(body.total, 2);
      assert.deepEqual(
        body.items.map((i) => i.key),
        ['match:m_trim', 'match:m_recent_val'],
      );
      assert.equal(body.smart.length, SMART_FILTER_ORDER.length);
      assert.equal(body.facets.byType.match, 2);
      assert.equal(body.facets.byType.replay, 0);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
