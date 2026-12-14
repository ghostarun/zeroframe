# Changelog — ZeroFrame

All notable changes to **ZeroFrame** (`zeroframe/controller`, `zeroframe/studio`, `zeroframe/scripts`, and OBS capture profiles) are documented in this file.

This project follows [Semantic Versioning](https://semver.org/) (`MAJOR.MINOR.PATCH`) and [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Detailed per-release engineering patch notes live under [`docs/patches/`](./docs/patches/README.md). Native Windows tray/widget changes are tracked in [`desktop-apps/CHANGELOG.md`](../desktop-apps/CHANGELOG.md) under matching `zeroframe-vX.Y.Z` tags.

---

## [Unreleased]

- Controlled 60s PresentMon `REC OFF` vs `REC ON` A/B FPS benchmark on Overwatch 2 and Valorant.
- Optional medium-term migration of `ow2-ocr-worker.ps1` to an in-memory .NET WinRT helper.

---

## [6.4.0] — 2026-12-14

**Patch log:** [`docs/patches/v6.4.0-valorant-parity-and-studio-v6.md`](./docs/patches/v6.4.0-valorant-parity-and-studio-v6.md) · **Git tags:** `zeroframe` `v6.4.0` / `desktop-apps` `zeroframe-v6.4.0`

### Added
- **Valorant Full Parity (100% Riot Vanguard-Safe WGC):**
  - Pure-OCR Valorant HUD classifier (`classifyValorantHudLines`, `classifyHudLinesForGame`) in `controller/src/services/matchDetector.ts` operating strictly on OBS `Valorant WGC Capture` frames (zero DLL injection, zero memory reading): skips Main Menu/Lobby/Queue and **The Range**, starts recording on Agent Select / live rounds, and stops cleanly on `VICTORY` / `DEFEAT` / `DRAW`.
  - Complete Valorant map & mode catalog (`VALORANT_MAP_CATALOG`: 12 Standard maps + 5 Team Deathmatch maps) with fuzzy OCR extraction (`extractValorantMatchMeta`, `lookupCanonicalMapForGame`) in `controller/src/services/matchLibrary.ts`, exposed via `GET /api/matches/catalog` and `PATCH /api/matches/:id`.
  - Automatic post-exit Audio Emotion DSP (`Laugh` / `Rage` / `Hype`) scanning on Valorant matches in `controller/src/context.ts`.
  - One-click OBS profile installer (`POST /api/system/install-obs-profile`) now installs `ZeroFrame-OW2.json`, `ZeroFrame-Valorant.json`, and unified `ZeroFrame-Master.json` together.
  - Read-only `GET /api/system/game-config-audit` inspecting Overwatch 2 `Settings_v0.ini` (including OneDrive-redirected Documents) and Valorant `GameUserSettings.ini` for FPS/capture conflicts without modifying game files.
- **Studio UI v6 Enhancements (`zeroframe/studio`):**
  - Multi-game `MatchSidebar` (`OW2` / `VAL` badges, dynamic OW2 vs Valorant inline map & mode editor, conditional `All Games / OW2 / Valorant` filter strip).
  - `CaptureGuardView` game profile switcher (`Overwatch 2` vs `Valorant (WGC)`), **Max-FPS: pause OCR mid-match** toggle (`maxFpsSuspendOcrInMatch`), live OCR probe latency badge (`mode · ms`), read-only Game Config Audit card, and Valorant WGC scene readiness indicator.
- **Versioning & Release Governance:** Synchronized `6.4.0` across `controller/package.json`, `studio/package.json`, `/api/health`, startup banner, and `ZeroFrame.csproj`; established `CHANGELOG.md` and `docs/patches/`.

### Changed
- **Reel Builder UX Polish (`studio/src/components/ReelBuilderView.tsx`, `App.tsx`):**
  - Auto-defaults reel scope to `'all'` when the currently selected match has `0` highlights.
  - Keeps `ReelBuilderView` mounted across tab switches so curated moments, trim nudges, presets, and compiled exports are preserved (pausing preview audio when leaving the tab).
- **GameBoost Vanguard Safety (`desktop-apps/ZeroFrameDesktop/GameBoostService.cs`):** Added `vgtray` and `vgc` to `ProtectedProcesses` and skipped throttling `RiotClient*` whenever Valorant is active.

### Verification
- `controller`: `tsc` clean + **`47/47` unit tests PASS** (`0` failures).
- `studio`: `tsc --noEmit && vite build` clean (`0` errors).
- `ZeroFrameDesktop`: `dotnet publish` clean → `release/ZeroFrame/ZeroFrame.exe` (`6.4.0.0`).

---

## [6.3.0] — 2026-12-14

**Patch log:** [`docs/patches/v6.3.0-max-fps-backend.md`](./docs/patches/v6.3.0-max-fps-backend.md) · **Included in Git tag:** `v6.4.0`

### Changed
- **OBS WebSocket RPC Storm Eliminated (>99% fewer RPCs):** `ObsWebsocketBackend` now serves event-backed cached snapshots (`RecordStateChanged`, `StreamStateChanged`, `ReplayBufferStateChanged`, `InputMuteStateChanged`, `InputCreated`/`Removed`/`NameChanged`) with deduplicated 45s reconciliation, 5s `GetStats` cadence, and active-capture-only WASAPI bounce logging.
- **Lightweight Desktop Widget Endpoint:** Added `GET /api/widget-status` with gameplay TTL-cached storage and clip summary (zero `listClips(50)` SQLite scans or heavy scanner/fpsGuard payloads per poll).
- **Mode-Aware OCR Pipeline (~88% fewer in-match pixels):**
  - `scripts/ow2-ocr-worker.ps1`: sets `BelowNormal` priority + last-core affinity (top 2 logical CPUs on ≥6-thread systems), crops targeted HUD strips via `BitmapTransform.Bounds` (`match` at 1× native, `pre` at 2× targeted strips, `full1x` safety net) with full-frame coordinate remapping and `reqId` / `pid` / `ocrMs` instrumentation.
  - `controller/src/services/matchDetector.ts`: sets `PRIORITY_BELOW_NORMAL` from Node, async `fs.promises.writeFile`, discards stale timed-out responses via `reqId`, tunes cadence (Practice Range `3s → 10s`, Menu/Queue `3s → 5s`, In-Match `14s`), adds optional `maxFpsSuspendOcrInMatch`, and fixes no-HUD failsafe to true monotonic `180s` (was ~6 min).
- **Zero-Spawn In-Game Process Watcher:** `controller/src/services/gameWatcher.ts` extracts the game PID once via `parseTasklistCsvWithPids` and checks `process.kill(pid, 0)` while active (0 `tasklist.exe` spawns mid-match), treating enumeration errors as `null` (unknown) instead of empty lists.
- **Deferred Mid-Match `ffprobe` & Streaming `PresentMon`:** Defers `ffprobe` on 5-min splits while a game is active (flushed on `game.exited`), blocks `FpsGuardService` from spawning `nvidia-smi` / CIM while gaming (preserving `null` for unsupported `-` counters and `'N/A'` / `'Insufficient data'` initial grade), and replaces 900ms full-CSV reparse/sort in `presentMonSidecar.ts` with incremental line ingestion + single completion sort.

### Fixed
- Eliminated `MonitorWidget` / `PerfLogger` visibility coupling bug via decoupled `TelemetryService.cs` + `SharedRtssReader` (`desktop-apps`).
- Upgraded `PerfLogger.cs` with 5s pre-drop ring buffer, rolling tracked-process CPU attribution, `Stopwatch`-timed drop deltas without `<40 MB` blind spot, and 30s gameplay write buffering.
- Migrated WinMM `MicHypeMonitor` from `CALLBACK_FUNCTION` to deadlock-safe `CALLBACK_EVENT` + dedicated `BelowNormal` thread.

---

## [6.2.0] — 2026-12-14

**Git tag:** `v6.2.0` (`a88e9ff`) · **Baseline Verified Live**

### Added
- Match-Parent → Expandable Clip-Child SQLite hierarchy (`matches` table, 31-map OW2 catalog, 25s segment clustering, 30s `finalizing` grace window).
- Studio UI v6 Astra Matte Charcoal Console (`MatchSidebar`, `AudioRack` 4-track isolated stem audition, `PrecisionTimeline`, `ReelBuilderView`, `CaptureGuardView`).
- Audio Emotion DSP (`audioEmotionScanner.ts`) + native WinMM `MicHypeMonitor` (`Laugh` / `Rage` / `Hype`).
- Idle-only guards (`202 DEFERRED_GAME_ACTIVE`) on `/thumb`, `/filmstrip`, `/proxy`, `/stream` MKV remux, and `/waveform`.
- Solid opaque `DISPLAY2` 2nd-monitor widget + native C# `PerfLogger` + Focus-Steal autopsy (`42/42` controller tests PASS).
