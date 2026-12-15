# ZeroFrame Patch Update Logs & Release Process

This directory stores detailed per-version engineering patch logs for every ZeroFrame release.

## Patch Index

| Version | Date | Scope | Git Tags (`zeroframe` / `desktop-apps`) | Patch Log |
| :---: | :---: | :--- | :--- | :--- |
| **v7.4.2** | 2026-12-16 | Fix 1-Click PC FPS Optimizer (`reg.exe`, Modern Standby fallback, OW2/Val INI default ON, per-item isolation) + Header Version Pill & `Stream` Sub-Tab | `v7.4.2` / `zeroframe-v7.4.2` | [v7.4.2-optimizer-fixes-and-header-ux.md](./v7.4.2-optimizer-fixes-and-header-ux.md) |
| **v7.4.1** | 2026-12-15 | Pre-Release P0 Hotfix: UTF-8 OCR Stdout, Version-Gated Inno `--quit`, Match Indexer `idx-2` Reliability & OW2/THE FINALS Parser Wins | `v7.4.1` / `zeroframe-v7.4.1` | [v7.4.1-utf8-ocr-and-upgrade-hotfix.md](./v7.4.1-utf8-ocr-and-upgrade-hotfix.md) |
| **v7.4.0** | 2026-12-15 | Friends Beta GA & Stream Polish (`--quit` IPC Upgrades, Port Fallback, WebView2 Origin Lock, OBS Source Shutdown & Auto W/L Sync) | `v7.4.0` / `zeroframe-v7.4.0` | [v7.4.0-friends-beta-ga-and-stream-polish.md](./v7.4.0-friends-beta-ga-and-stream-polish.md) |
| **v7.3.0** | 2026-12-15 | Review Flow & Storage Accuracy (OLED `VideoTransport`, Keyframe Chapter Split, Full VOD Shortcuts, Inline Notes, 2 GB Cache LRU & Multi-Vendor Exports) | `v7.3.0` / `zeroframe-v7.3.0` | [v7.3.0-review-flow-and-storage-accuracy.md](./v7.3.0-review-flow-and-storage-accuracy.md) |
| **v7.2.0** | 2026-12-15 | Trust & Labels (Single-Source SemVer Gate, Crash-Proof OBS/Shutdown/Watchdog, Automatic Match Indexer, Fail-Closed SHA-256 Updater & Mic-Hype OFF Default) | `v7.2.0` / `zeroframe-v7.2.0` | [v7.2.0-trust-and-labels.md](./v7.2.0-trust-and-labels.md) |
| **v7.1.1** | 2026-12-15 | Phase 3 Production Hardening, Stream Token Redaction & Updated Friends Beta Bundle | `v7.1.1` / `zeroframe-v7.1.1` | [v7.1.1-phase3-hardening-and-friends-beta-package.md](./v7.1.1-phase3-hardening-and-friends-beta-package.md) |
| **v7.1.0** | 2026-12-15 | Opt-In `ZeroFrame Stream` First-Party Extension (Lazy 0% Overhead, Transparent OBS Overlay & QR LAN Phone Deck) | `v7.1.0` / `zeroframe-v7.1.0` | [v7.1.0-zeroframe-stream-first-party-extension.md](./v7.1.0-zeroframe-stream-first-party-extension.md) |
| **v7.0.0** | 2026-12-15 | Unified `Simple \| Detailed` Sessions, `★ Favorites`, Multi-Res Filmstrips, Scoped Reel Builder & Storage Safety | `v7.0.0` / `zeroframe-v7.0.0` | [v7.0.0-sessions-favorites-filmstrip-and-storage-safety.md](./v7.0.0-sessions-favorites-filmstrip-and-storage-safety.md) |
| **v6.10.0** | 2026-12-15 | Optional Per-Session `ntfy`/`Discord` Toggles (Launch Prompt, Header, Widget & Tray) + Beautified 3-Tab Normie-First Capture Console | `v6.10.0` / `zeroframe-v6.10.0` | [v6.10.0-session-alerts-and-beautified-capture-ui.md](./v6.10.0-session-alerts-and-beautified-capture-ui.md) |
| **v6.9.2** | 2026-12-15 | Fix 3m45s Mid-Match False Recording Stop & Premature Discord "Match Finished" Alerts in THE FINALS / Valorant | `v6.9.2` / `zeroframe-v6.9.1` | [v6.9.2-fix-mid-match-false-timeout.md](./v6.9.2-fix-mid-match-false-timeout.md) |
| **v6.9.1** | 2026-12-15 | Transparent Symbol-Only Crimson Aperture Icons + THE FINALS `EMBARKGAMEBOOT` Auto-Rebind, Track 2 Audio Fix & Faster OCR Lock-In | `v6.9.1` / `zeroframe-v6.9.1` | [v6.9.1-transparent-logo-and-the-finals-live-polish.md](./v6.9.1-transparent-logo-and-the-finals-live-polish.md) |
| **v6.9.0** | 2026-12-15 | Full THE FINALS Support (EAC-Safe WGC, OCR Classifier, 11-Arena Catalog, Tail Events) + Zero-Restart OBS Live Scene Provisioning & Valorant Window Auto-Bind | `v6.9.0` / `zeroframe-v6.9.0` | [v6.9.0-the-finals-and-obs-live-provisioning.md](./v6.9.0-the-finals-and-obs-live-provisioning.md) |
| **v6.8.0** | 2026-12-14 | Deterministic Auto PC FPS Optimizer (Multi-GPU OBS + Rollback), Guided OBS & RTSS Setup Wizard & SHA-256 Auto-Updater | `v6.8.0` / `zeroframe-v6.8.0` | [v6.8.0-auto-fps-optimizer-guided-obs-rtss-updater.md](./v6.8.0-auto-fps-optimizer-guided-obs-rtss-updater.md) |
| **v6.7.1** | 2026-12-14 | 1-Click `ntfy.sh` Topic Generator, Discord `<@ID>` Ping + Inline 30s Setup Guide & `v6.7.1` Public Friends Beta Release | `v6.7.1` / `zeroframe-v6.7.1` | [v6.7.1-friend-alert-setup-ux-and-dist.md](./v6.7.1-friend-alert-setup-ux-and-dist.md) |
| **v6.7.0** | 2026-12-14 | 100% Read-Only Match Found & Queue Alerts (Local Chime, Opt-In Auto-Focus, `ntfy.sh`, Discord Webhook + Live OW2 Inactivity Countdown) | `v6.7.0` / `zeroframe-v6.7.0` | [v6.7.0-read-only-match-found-and-queue-alerts.md](./v6.7.0-read-only-match-found-and-queue-alerts.md) |
| **v6.6.0** | 2026-12-14 | Zero-Dependency Friends Beta Packaging (Self-Contained Installer + Portable ZIP), First-Run Preflight & Redacted Diagnostics ZIP | `v6.6.0` / `zeroframe-v6.6.0` | [v6.6.0-friends-beta-packaging-preflight-diagnostics.md](./v6.6.0-friends-beta-packaging-preflight-diagnostics.md) |
| **v6.5.6** | 2026-12-14 | Widget Recording Status & Clips Count in All 3 Modes + Native DIB Taskbar Icon Fix | `v6.5.6` / `zeroframe-v6.5.6` | [v6.5.6-widget-all-modes-and-taskbar-icon.md](./v6.5.6-widget-all-modes-and-taskbar-icon.md) |
| **v6.5.5** | 2026-12-14 | In-Game-Only Widget, 3-Tier Telemetry Impact Config & Multi-Select Bulk Delete / Auto-Rename | `v6.5.5` / `zeroframe-v6.5.5` | [v6.5.5-ingame-widget-config-and-bulk-actions.md](./v6.5.5-ingame-widget-config-and-bulk-actions.md) |
| **v6.5.4** | 2026-12-14 | Crimson Aperture Brand Logo (Studio + Native `.ico`) & Layer-1 Direct Match/Clip Delete | `v6.5.4` / `zeroframe-v6.5.4` | [v6.5.4-crimson-aperture-brand-logo.md](./v6.5.4-crimson-aperture-brand-logo.md) |
| **v6.5.3** | 2026-12-14 | Block Off-Game Mic-Hype Clipping (3-Layer Controller + Desktop Guard) | `v6.5.3` / `zeroframe-v6.5.3` | [v6.5.3-block-offgame-hype-clips.md](./v6.5.3-block-offgame-hype-clips.md) |
| **v6.5.2** | 2026-12-14 | OLED Pitch Black Theme Profiles, 300% Transport Volume Boost, Clip Rename/Delete & Decluttered 2-Line Sidebar | `v6.5.2` / `zeroframe-v6.5.0` | [v6.5.2-oled-themes-volume-boost-and-decluttered-sidebar.md](./v6.5.2-oled-themes-volume-boost-and-decluttered-sidebar.md) |
| **v6.5.1** | 2026-12-14 | Uniform 3-Row Match Sidebar, Focused Match Drill-Down View, `Multi` Label Fix & H.264 Proxy Fallback | `v6.5.1` / `zeroframe-v6.5.0` | [v6.5.1-uniform-sidebar-focus-and-proxy-fallback.md](./v6.5.1-uniform-sidebar-focus-and-proxy-fallback.md) |
| **v6.5.0** | 2026-12-14 | Smart Event Clips (OW2 Kills/Deaths/POTG/Win-Loss + Valorant Offline Scanner), Idle Analysis Scheduler & Studio Review Controls | `v6.5.0` / `zeroframe-v6.5.0` | [v6.5.0-smart-event-clips-and-idle-scheduler.md](./v6.5.0-smart-event-clips-and-idle-scheduler.md) |
| **v6.4.0** | 2026-12-14 | Full Valorant WGC Parity, Studio v6 UX Polish, Config Audit & SemVer Governance | `v6.4.0` / `zeroframe-v6.4.0` | [v6.4.0-valorant-parity-and-studio-v6.md](./v6.4.0-valorant-parity-and-studio-v6.md) |
| **v6.3.0** | 2026-12-14 | Joint Max-FPS Backend Overhaul, Mode-Aware OCR, Decoupled Desktop Telemetry & Game Boost | included in `v6.4.0` / `zeroframe-v6.4.0` | [v6.3.0-max-fps-backend.md](./v6.3.0-max-fps-backend.md) |
| **v6.2.0** | 2026-12-14 | Match-Parent Library, Studio v6 Astra Console, Opaque 2nd-Monitor Widget & PerfLogger Baseline | `v6.2.0` / `zeroframe-v6.2.0` | Baseline commit (`a88e9ff` / `13aba3b`) |

---

## Mandatory Release & Version Control Workflow (Moving Forward)

Every meaningful feature set or bug-fix batch MUST follow these steps before closing:

1. **Choose SemVer Bump (`MAJOR.MINOR.PATCH`):**
   - `PATCH` (`x.y.Z`): bug fixes, performance/latency tuning, security hardening, test additions.
   - `MINOR` (`x.Y.0`): backward-compatible new features (new games, endpoints, UI views, telemetry capabilities).
   - `MAJOR` (`X.0.0`): breaking schema, API, or desktop architecture changes.
2. **Sync Version Metadata Across All 3 Targets:**
   - `zeroframe/controller/package.json` (`"version"`)
   - `zeroframe/studio/package.json` (`"version"`)
   - `zeroframe/controller/src/routes/system.ts` (`/api/health` `version`) & `src/index.ts` banner
   - `desktop-apps/ZeroFrameDesktop/ZeroFrame.csproj` (`<Version>`, `<AssemblyVersion>`, `<FileVersion>`, `<InformationalVersion>`)
3. **Update Changelogs & Write Patch Update Log:**
   - Add an entry to `zeroframe/CHANGELOG.md` (and `desktop-apps/CHANGELOG.md` if C# desktop code changed).
   - Create `zeroframe/docs/patches/vX.Y.Z-<short-slug>.md` with Summary, Root Causes / Motivation, File-Level Changes, Verification Results, and Rollback/Compatibility notes, and add it to the table above.
4. **Run Verification Gate (ONLY when no game is running):**
   - `zeroframe/controller`: `npm run build; npm test` (`0` failures)
   - `zeroframe/studio`: `npm run build` (`tsc --noEmit && vite build`, `0` errors)
   - `desktop-apps/ZeroFrameDesktop`: `dotnet publish -c Release -r win-x64 --self-contained false -p:PublishSingleFile=true -o G:\dev\projects\t3\x1-local-repair\release\ZeroFrame`
5. **Commit & Tag Each Git Repository Separately:**
   - `zeroframe`: `git commit -m "release(vX.Y.Z): <summary>"` + `git tag -a vX.Y.Z -m "ZeroFrame vX.Y.Z"`
   - `desktop-apps` (if changed): `git commit -m "feat(zeroframe): vX.Y.Z <summary>"` + `git tag -a zeroframe-vX.Y.Z -m "ZeroFrameDesktop vX.Y.Z"`
