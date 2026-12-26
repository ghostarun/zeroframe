# ZeroFrame Controller API Specification (`v1`)

- **Base URL:** `http://127.0.0.1:4410`
- **Transport:** JSON over HTTP/1.1 + Server-Sent Events (`GET /api/events`)
- **Static UI Hosting:** Serves built Clip Studio from `zeroframe/studio/dist` at `/` (on-demand; stays closed while gaming).
- **Capture Engine Abstraction:** All endpoints talk to the swappable `CaptureBackend` interface (`obs` via stock Portable OBS + `obs-websocket` v5, or `mock` fallback when OBS is offline).

---

## Common Enums & Models

### Capture Modes (`CaptureMode`)
- `"competitive_replay"` — 120 s RAM Replay Buffer only, zero continuous disk writes.
- `"full_match"` — Shared-encoder segmented MKV recording (5-min segments) + 120 s Replay Buffer + configurable storage quota auto-purge (preserves pinned/manual clips).

### Games (`GameId`)
- `"overwatch2"` — Default capture: `"game_capture"` (selectable `"wgc"`), OBS profile `ZeroFrame-OW2`, process `Overwatch.exe`
- `"valorant"` — Default capture: `"wgc"` (Vanguard safety; zero DLL hook), OBS profile `ZeroFrame-Valorant`, process `VALORANT-Win64-Shipping.exe`
- `"marvel_rivals"` — Default capture: `"wgc"` (selectable `"game_capture"`), OBS profile `ZeroFrame-MarvelRivals`, process `Marvel-Win64-Shipping.exe`
- `"aaa_generic"` — Default capture: `"wgc"` (selectable `"game_capture"`), OBS profile `ZeroFrame-AAA`

### 4-Track Audio Map
| Track | Stream Index | Name | Role |
|---:|---:|---|---|
| 1 | `0:a:0` | `Track 1 Mix` | Game + Discord + Mic (immediately playable) |
| 2 | `0:a:1` | `Track 2 Game` | Isolated WASAPI Process Loopback (Game) |
| 3 | `0:a:2` | `Track 3 Discord` | Isolated WASAPI Process Loopback (Discord) |
| 4 | `0:a:3` | `Track 4 Mic` | Isolated Microphone Input |

### Session
```json
{
  "id": "sess_abc123",
  "game": "overwatch2",
  "mode": "full_match",
  "started_at": "2026-12-12T10:00:00.000Z",
  "ended_at": null,
  "status": "active",
  "obs_profile": "ZeroFrame-OW2",
  "segment_count": 3,
  "total_bytes": 1824522240,
  "scan_status": "idle"
}
```
`status`: `"active" | "completed" | "aborted"`
`scan_status`: `"idle" | "queued" | "running" | "completed" | "deferred_game_active" | "failed"`

### Clip
```json
{
  "id": "clip_abc123",
  "session_id": "sess_abc123",
  "title": "OW2 3K Push on King's Row",
  "game": "overwatch2",
  "source_type": "replay",
  "file_path": "C:\\Users\\you\\Videos\\ZeroFrame\\Replay_2026-12-12_10-14-00.mkv",
  "duration_sec": 120,
  "width": 1920,
  "height": 1080,
  "fps": 60,
  "codec": "hevc",
  "audio_tracks": [
    { "track": 1, "name": "Mix", "channels": 2, "sampleRate": 48000, "bitrateKbps": 160 },
    { "track": 2, "name": "Game", "channels": 2, "sampleRate": 48000, "bitrateKbps": 160 },
    { "track": 3, "name": "Discord", "channels": 2, "sampleRate": 48000, "bitrateKbps": 160 },
    { "track": 4, "name": "Mic", "channels": 1, "sampleRate": 48000, "bitrateKbps": 160 }
  ],
  "size_bytes": 314572800,
  "pinned": true,
  "reviewed": false,
  "created_at": "2026-12-12T10:14:00.000Z",
  "markers": []
}
```
`source_type`: `"replay" | "segment" | "export"`

### Marker
```json
{
  "id": "mrk_abc123",
  "clip_id": "clip_abc123",
  "session_id": "sess_abc123",
  "timestamp_sec": 42.5,
  "kind": "multikill",
  "label": "3K Triple Kill",
  "confidence": 0.94,
  "source": "ow2_scanner",
  "created_at": "2026-12-12T10:16:00.000Z"
}
```
`kind`: `"kill" | "multikill" | "death" | "hype" | "bookmark"`
`source`: `"manual" | "hype_audio" | "ow2_scanner"`

### Export Record
```json
{
  "id": "exp_abc123",
  "clip_id": "clip_abc123",
  "preset": "discord_10mb",
  "output_path": "C:\\Users\\you\\Videos\\ZeroFrame\\exports\\clip_abc123_discord_10mb.mp4",
  "status": "completed",
  "target_mb": 10,
  "actual_mb": 9.42,
  "video_kbps": 1184,
  "resolution": "1280x720",
  "fps": 30,
  "audio_mix": {
    "mode": "custom",
    "tracks": {
      "game": { "enabled": true, "gain": 1.0 },
      "discord": { "enabled": false, "gain": 0.0 },
      "mic": { "enabled": true, "gain": 1.15 }
    }
  },
  "ffmpeg_args": ["-ss", "10", "..."],
  "created_at": "2026-12-12T10:20:00.000Z",
  "error": null
}
```
`preset`: `"fast_trim" | "exact_trim" | "discord_10mb" | "discord_25mb" | "discord_50mb" | "shorts_9x16"`

---

## Endpoints

### System & Health

#### `GET /api/health`
Returns lightweight daemon health and memory footprint.
```json
{
  "ok": true,
  "service": "zeroframe-controller",
  "version": "1.0.0",
  "uptimeSec": 142.3,
  "memoryRssMb": 34.2,
  "timestamp": "2026-12-12T10:15:00.000Z"
}
```

#### `GET /api/status`
Returns full capture backend state, active mode, active game profile, 4-track audio health, disk quota usage, hype coordinator state, and live post-match scanner state.
```json
{
  "backend": {
    "backendType": "obs",
    "connected": true,
    "mode": "competitive_replay",
    "game": "overwatch2",
    "captureMethod": "game_capture",
    "obsProfile": "ZeroFrame-OW2",
    "replayBufferActive": true,
    "replaySeconds": 120,
    "recordingActive": false,
    "streamingActive": false,
    "streamTarget": null,
    "lastSaveDurationMs": 412,
    "activeSessionId": "sess_abc123"
  },
  "audioHealth": {
    "sampleRateHz": 48000,
    "overallStatus": "healthy",
    "tracks": [
      { "track": 1, "name": "Track 1 Mix", "sourceName": "Mix (Tracks 2-4)", "status": "ok", "muted": false, "peakDb": -14.2, "warnings": [] },
      { "track": 2, "name": "Track 2 Game", "sourceName": "Game Audio (WASAPI)", "status": "ok", "muted": false, "peakDb": -16.8, "warnings": [] },
      { "track": 3, "name": "Track 3 Discord", "sourceName": "Discord (WASAPI)", "status": "ok", "muted": false, "peakDb": -22.1, "warnings": [] },
      { "track": 4, "name": "Track 4 Mic", "sourceName": "Microphone", "status": "ok", "muted": false, "peakDb": -19.4, "warnings": [] }
    ],
    "warnings": []
  },
  "storage": {
    "clipsDir": "C:\\Users\\you\\Videos\\ZeroFrame",
    "usedBytes": 1824522240,
    "usedGb": 1.7,
    "maxStorageGb": 30,
    "usagePercent": 5.66,
    "pinnedCount": 3,
    "segmentCount": 4,
    "purgeableSegmentCount": 2
  },
  "scanner": {
    "running": false,
    "idleOnlyEnforced": true,
    "activeClipId": null,
    "lastStatus": "idle",
    "lastSummary": null
  },
  "hype": {
    "pendingAftermathSave": false,
    "inCooldown": false,
    "mergedCount": 0,
    "lastTriggeredAt": null
  }
}
```

#### `GET /api/events` (Server-Sent Events)
Streams real-time controller events as `event: <type>\ndata: <json>\n\n`:
- `connected` — initial handshake payload
- `status.changed` — mode, game profile, connection, or stream change
- `replay.saving` — immediate hotkey feedback (`<100 ms`)
- `replay.saved` — async `ReplayBufferSaved` completion with clip metadata & `saveDurationMs`
- `bookmark.created` — bookmark added with the shortcut or in Studio
- `hype.detected` / `hype.merged` / `hype.cooldown_suppressed`
- `audio.health` — 4-track audio warning/recovery
- `quota.purged` — unpinned segments auto-purged to stay within `maxStorageGb`
- `scanner.started` / `scanner.deferred` / `scanner.completed` / `scanner.failed`
- `export.created` / `export.completed` / `export.failed`
- `settings.updated`

---

### Capture Control

#### `POST /api/capture/mode`
Switches between `"competitive_replay"` and `"full_match"`.
- **Body:** `{ "mode": "competitive_replay" | "full_match" }` (or `{ "toggle": true }` for the capture mode shortcut)
- **Response `200`:** `{ "mode": "...", "status": { ...CaptureStatus }, "session": { ...Session } }`

#### `POST /api/capture/save-replay`
Triggers async replay buffer save and waits for actual `ReplayBufferSaved` completion (never treats command-ack as saved file).
- **Body (optional):** `{ "reason": "manual_f8", "title": "Optional Title", "pin": true, "trimSec": 60 }`
- **Response `200`:** `{ "clip": { ...Clip }, "saveDurationMs": 320, "feedbackMs": 12 }`

#### `POST /api/capture/bookmark`
Adds a durable timestamped `bookmark` marker (and optionally triggers a replay save / pins active segment).
- **Body (optional):** `{ "clipId": "clip_...", "timestampSec": 45.2, "label": "Bookmark", "saveReplay": false }`
- **Response `201`:** `{ "marker": { ...Marker }, "clip": { ...Clip | null } }`

#### `POST /api/capture/hype-event`
Receives adaptive mic RMS hype spikes from `hotkey-hype-bridge.ps1` (or tests). Enforces `hypeCooldownSec` (default `8s`), merges overlapping spikes, and schedules a delayed `+hypeAftermathSec` (default `8s`) replay save so pre-event play + aftermath are captured.
- **Body:** `{ "peakDb": -8.5, "baselineDb": -24.0, "deltaDb": 15.5, "durationMs": 240, "source": "mic_hype", "game": "overwatch2" }`
- **Response `202`:** `{ "accepted": true, "action": "scheduled" | "merged" | "cooldown_suppressed", "aftermathSec": 8, "cooldownRemainingSec": 0 }`

#### `POST /api/capture/game-profile`
Activates game-specific capture policy (e.g. Valorant -> WGC default for Vanguard safety).
- **Body:** `{ "game": "overwatch2" | "valorant" | "marvel_rivals" | "aaa_generic", "captureMethod": "game_capture" | "wgc" }` (`captureMethod` optional)
- **Response `200`:** `{ "policy": { ...GameProfilePolicy }, "status": { ...CaptureStatus } }`

#### `POST /api/capture/stream/start`
Starts live streaming (`twitch`, `youtube`, or `lan_srt`) while keeping local replay independently usable.
- **Body (optional):** `{ "target": "twitch" | "youtube" | "lan_srt", "sharedEncoder": false, "bitrateKbps": 6000, "srtHost": "192.168.1.50", "srtPort": 9998 }`
- **Response `200`:** `{ "status": { ...CaptureStatus } }`

#### `POST /api/capture/stream/stop`
Stops active stream without interrupting replay buffer or full-match recording.
- **Response `200`:** `{ "status": { ...CaptureStatus } }`

---

### Sessions, Clips, Markers & Scanner

#### `GET /api/sessions`
Lists capture sessions ordered newest-first. Optional query: `?game=overwatch2&limit=50`.
- **Response `200`:** `{ "sessions": [ ...Session ] }`

#### `GET /api/clips`
Lists clips with attached `markers` array. Optional query: `?game=...&sessionId=...&sourceType=replay|segment|export&pinned=true|false`.
- **Response `200`:** `{ "clips": [ ...Clip ] }`

#### `GET /api/clips/:id`
Returns a single clip with its `markers` and `exports`.
- **Response `200`:** `{ "clip": { ...Clip }, "markers": [ ...Marker ], "exports": [ ...ExportRecord ] }`

#### `DELETE /api/clips/:id`
Deletes clip metadata (and optionally file on disk with `?deleteFile=true`).
- **Response `200`:** `{ "deleted": true, "id": "clip_..." }`

#### `GET /api/clips/:id/stream`
Streams the clip media file with full HTTP `Range` support (`206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`, `Content-Length`) for instant timeline scrubbing in Clip Studio.

#### `GET /api/clips/:id/markers`
Lists all markers for a clip ordered by `timestamp_sec ASC`.

#### `POST /api/clips/:id/markers`
Creates a marker on a clip.
- **Body:** `{ "timestampSec": 38.4, "kind": "kill" | "multikill" | "death" | "hype" | "bookmark", "label": "Clutch 3K", "confidence": 1.0, "source": "manual" }`
- **Response `201`:** `{ "marker": { ...Marker } }`

#### `DELETE /api/clips/:id/markers/:markerId`
Deletes a specific marker.
- **Response `200`:** `{ "deleted": true, "id": "mrk_..." }`

#### `PATCH /api/clips/:id/pin` (also `POST /api/clips/:id/pin`)
Toggles or explicitly sets `pinned` (pinned clips are ALWAYS protected from storage quota auto-purge).
- **Body (optional):** `{ "pinned": true }` (omitting toggles current value)
- **Response `200`:** `{ "clip": { ...Clip } }`

#### `POST /api/clips/:id/scan`
Triggers the **idle-only** post-match OW2 Killfeed Auto-Tagger (`zeroframe/scanner/ow2_killfeed_scanner.py --idle-only`). If a protected game (`Overwatch.exe`, `VALORANT-Win64-Shipping.exe`, `Marvel-Win64-Shipping.exe`) is running, the scanner refuses to run and returns `status: "DEFERRED_GAME_ACTIVE"`.
- **Response `200` / `202`:** `{ "status": "COMPLETED" | "DEFERRED_GAME_ACTIVE" | "FAILED", "clipId": "...", "markersAdded": 4, "activeGames": [], "detail": "..." }`

#### `GET /api/clips/:id/thumb`
One frame as JPEG. Query: `t` (second), `w` (120 to 2560, default 320), `pick=1` (look near `t` for a bright, sharp picture).
Up to `w=640` it is a quick keyframe. Above that it is the exact frame (the keyframe with `pick=1`, or when decoding takes over 5 s), scaled with Lanczos and never wider than the recording.
`202` while a game runs and the picture was not made before.

### Clips Shelf (v10)

One list of what is worth watching: moments found in recordings, spans the player kept, and saved replay files. Reading never writes and never starts FFmpeg.

```ts
type ShelfClip = {
  id: string;             // 'k:<favoriteId>' kept span, 'n:<momentId>' found moment, 'f:<clipId>' replay or added file
  kind: 'span' | 'file';
  state: 'new' | 'kept';  // files are always kept
  death: boolean;
  matchId: string | null; clipId: string;
  startSec: number; endSec: number;   // inside the recording
  matchOffsetSec: number; // where the recording starts inside its match; negative when the match starts later in the recording
  hits: number[];         // seconds of the kills or other events; two in the same second are one entry
  markerIds: string[];
  autoLabel: string; name: string | null; note: string; tags: string[]; pinned: boolean; score: number;
  game: string; mapName: string | null; hero: string | null; result: string | null;
  playedAt: string; createdAt: string; mediaAvailable: boolean;
  exports: { id: string; preset: string; outputPath: string; actualMb: number | null; createdAt: string }[];
};
```

- Events up to 10 s apart are one moment (45 s at most). Deaths and the play of the game stand alone. Dismissed, rejected and untrusted marks are left out.
- A kept span is a row in `favorites`: stars of older versions are kept clips, and cleanup protects them the same way.
- Found moments keep their id after a restart and after the match is read again.
- Errors: `{ error, code }`, `error` is a sentence for people.

#### `GET /api/shelf?matchId=&state=new|kept|all&deaths=1&limit=`
`{ clips }`, newest match first. Deaths nobody kept are only listed with `deaths=1`.

#### `GET /api/shelf/counts`
`{ byMatch: { [matchId]: { new, kept } }, newTotal, keptTotal }`, equal to the list without `deaths=1`.

#### `POST /api/shelf/keep`
`{ items: [{ id } | { clipId, startSec, endSec, label?, name?, note?, tags?, markerIds? }] }` -> `{ clips }`. All or nothing.

#### `PATCH /api/shelf/:id`
`{ name?, note?, tags?, pinned?, startSec?, endSec? }` -> `{ clip }`. `409 not_kept` for a found moment, `409 same_range` when another kept span has exactly this range.

#### `POST /api/shelf/unkeep`
`{ ids }` -> `{ clips, undo }`. Found moments go back to `new`; a cut made by hand is removed.

#### `POST /api/shelf/drop`
`{ ids }` -> `{ undo }`. Found moments are dismissed, kept spans removed. The recording is never touched. `f:` files go to the deleted folder (`403 canary_read_only` in a read-only library, `409 file_locked` while in use).

#### `POST /api/shelf/undo`
`{ undo }` -> `{ undone: true }`. Puts back exactly what `drop` or `unkeep` changed, with notes and tags. Works once, for the last 100 changes.

#### `POST /api/shelf/autoname`
`{ ids }` -> `{ clips }`. Names kept clips by moment, map and hero ("Triple kill on Ilios as Ana"). Found moments are left out.

SSE: `shelf.updated` `{ change, ids }` after every change.

### Background Pictures (v10)

Stored in the state folder of ZeroFrame, so they also work in a read-only library.

#### `GET /api/look/backgrounds`
`{ items: [{ id, width, height, bytes, createdAt }], rules: { minWidth, minHeight, maxBytes, types, maxItems } }`

#### `POST /api/look/backgrounds`
The picture as raw body with `Content-Type: image/*`. Type and size are read from its bytes. `201 { item }` or `400 { error, code: 'too_small' | 'too_big' | 'wrong_type' | 'broken' | 'too_many' }`. A side longer than 16384 pixels is `too_big`.

#### `GET /api/look/backgrounds/:id/image`
The picture, cached for a year.

#### `DELETE /api/look/backgrounds/:id`
`{ deleted: true, id }`

---

### Exports & Smart Bitrate Planner

#### `POST /api/exports/plan` (and `GET /api/exports/plan`)
Pure-math preview of Discord Smart Size bitrate, audio budget, container overhead (4%), and automatic resolution/FPS step-down recommendation (`1080p60` -> `720p60` -> `1080p30` -> `720p30` -> `480p30`).
- **Body (or query params):**
```json
{
  "durationSec": 60,
  "targetMb": 10,
  "audioKbps": 128,
  "sourceWidth": 1920,
  "sourceHeight": 1080,
  "sourceFps": 60
}
```
- **Response `200`:**
```json
{
  "durationSec": 60,
  "targetMb": 10,
  "theoreticalTotalKbps": 1333,
  "containerOverheadPct": 4,
  "usableTotalKbps": 1280,
  "audioKbps": 96,
  "videoKbps": 1184,
  "recommendedWidth": 1280,
  "recommendedHeight": 720,
  "recommendedFps": 30,
  "bitsPerPixel": 0.0428,
  "estimatedFinalMb": 9.6,
  "steppedDown": true,
  "qualityRating": "crisp",
  "rationale": "60s at 10 MB yields 1.33 Mbps theoretical (1184 kbps video after audio & 4% container overhead); stepped down from 1920x1080@60 to 1280x720@30 for crisp gameplay clarity."
}
```

#### `GET /api/exports`
Lists all export jobs ordered newest-first. Optional query: `?clipId=...`.

#### `POST /api/exports`
Creates (and executes if FFmpeg is installed, or returns exact FFmpeg plan + clean `ffmpeg_missing` notice if not) an export job.
- **Body:**
```json
{
  "clipId": "clip_abc123",
  "preset": "discord_10mb",
  "startSec": 12.5,
  "endSec": 42.5,
  "targetMb": 10,
  "killfeedZoom": false,
  "audioMix": {
    "mode": "custom",
    "tracks": {
      "game": { "enabled": true, "gain": 1.0 },
      "discord": { "enabled": false, "gain": 0.0 },
      "mic": { "enabled": true, "gain": 1.2 }
    }
  }
}
```
- **Response `201`:** `{ "export": { ...ExportRecord }, "plan": { ...SmartEncodePlan | null }, "ffmpegAvailable": true }`

#### `POST /api/exports/:id/copy-clipboard`
Copies the exported file path to the Windows Clipboard via PowerShell `Set-Clipboard -Path ...` so Tarun can press `Ctrl+V` directly in Discord!
- **Response `200`:** `{ "copied": true, "outputPath": "..." }`

---

### Benchmarks, Settings & Dev Utilities

#### `GET /api/benchmarks`
Reads all Phase 0 320 Hz PresentMon benchmark verdicts from:
- `zeroframe/bench/runs/*/benchmark-verdict.json`
- `zeroframe/bench/demo-report/benchmark-verdict.json`
- **Response `200`:** `{ "verdicts": [ { "id": "demo-report", "sourcePath": "...", "isDemo": true, "data": { ... } } ] }`

#### `GET /api/settings`
Returns all key/value settings as a typed object.

#### `PUT /api/settings` (and `PATCH /api/settings`)
Updates one or more settings and triggers storage quota re-check if `maxStorageGb` changed.
- **Body:** `{ "maxStorageGb": 30, "hypeThresholdDb": 12, "replaySeconds": 120, ... }`
- **Response `200`:** `{ "settings": { ...ZeroFrameSettings } }`

#### `POST /api/dev/seed-demo`
Seeds realistic Overwatch 2 & Valorant demo sessions, clips, multi-kill / hype / bookmark markers, and sample exports for immediate Clip Studio evaluation. Idempotent unless `?force=true`.
- **Response `200`:** `{ "seeded": true, "counts": { "sessions": 2, "clips": 4, "markers": 9, "exports": 2 } }`
