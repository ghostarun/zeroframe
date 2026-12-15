# ZeroFrame — Low-Overhead Gaming Clipper, VOD Studio & Optional Broadcast Suite

**ZeroFrame (`v7.5.0`)** is a local-first Windows 11 capture companion, clip studio, and optional broadcast extension built for **Overwatch 2**, **Valorant**, and **THE FINALS** — engineered for **low in-game overhead**, **Vanguard-safe WGC capture for Valorant & THE FINALS** (and stock OBS Game Capture for OW2), **4-track isolated audio**, and **instant Discord exports**.

> **Friends Beta Players:** Read [**FRIENDS-BETA-SETUP.md**](./FRIENDS-BETA-SETUP.md) — zero terminal commands, zero Node/Python/`.NET` installs needed!

---

## Highlights

- **Zero-Dependency Windows Installer & Portable ZIP:** Self-contained `.NET 11` desktop app + bundled portable `node.exe` + bundled `ffmpeg.exe` / `ffprobe.exe` + multi-GPU OBS scene profiles (`NVIDIA NVENC` / `AMD AMF` / `Intel QuickSync`). Run **`ZeroFrame-Setup-v7.5.0.exe`** or unzip **`ZeroFrame-Portable-v7.5.0-win-x64.zip`**.
- **Sessions `Simple | Detailed` Dual Modes, Automatic Match Indexer & Exclusive `★ Favorites`:** Clean `Simple` default with automatic idle-only map/result OCR labeling (`Label Library`), large OLED video player with up to **300% Web Audio boost** + VOD review shortcuts (`?` overlay: `J`/`K`/`L`, `,`/`.` frame-step, `[`/`]` speed, `R` `I→O` loop), Match Notes, zoom-aware multi-resolution video filmstrip (`1×`–`16×`), `Quick Trim 15s`, and gold `★` stars reserved exclusively for user-favorited clips & moments (protected from storage caps and rescans).
- **Connected Scoped Reel Builder & Persistent Drafts:** Launch directly from Sessions for **This Match**, **This Game**, **This Day**, or **★ Favorites Only**, with SQLite-persisted drafts and 1-click `<10 MB` / `<25 MB` Discord clipboard exports (`Ctrl+V`).
- **0 MB UI Footprint While Gaming & Honest Capture Methods:** Closing/minimizing Studio disposes WebView2 completely; uses stock **OBS Studio** (`obs-websocket` v5) with **WGC-only** capture for Valorant & THE FINALS and stock OBS Game Capture for Overwatch 2 (ZeroFrame itself never reads game memory; `GameBoost` & `ZeroFrame Stream` default **OFF**).
- **4-Track Isolated Audio (48 kHz):** `Track 1` Full Mix · `Track 2` Game · `Track 3` Discord *(mute comms in 1 click!)* · `Track 4` Mic.
- **Read-Only Match Found & AFK Countdown Alerts:** Local Windows chime + independent per-session **`ntfy.sh`** phone push & **Discord Webhook** pings with live ticking `<t:epoch:R>` OW2 inactivity kickout countdowns.
- **Smart Storage Safety & 1-Click Online SQLite Backups:** Preview-only quota by default (never auto-deletes on settings changes), protected tiers for `★ Favorites`/Pins/Replays/Drafts, non-destructive offline folder scan, and online WAL-safe SQLite snapshots.
- **Opt-In `ZeroFrame Stream` First-Party Extension (Default OFF · 0% Overhead):** Lazy-loaded transparent `1920×1080` OBS Browser Source overlay (`rgba(0,0,0,0)`), atomic declarative macros, bounded backpressure SSE hub, 140ms Web Audio cue deduplication, and opt-in QR-paired LAN Phone Macro Deck (`390×844`) with revocable macro-only tokens.

---

## Quick Start for Players (3 Minutes)

1. Download and run **`ZeroFrame-Setup-v7.5.0.exe`** (click *More info → Run anyway* if SmartScreen prompts on this unsigned Friends Beta build).
2. In **OBS Studio**, open **Tools → WebSocket Server Settings** and enable the WebSocket server (port `4455`).
3. Open **ZeroFrame → Capture** and click **`Install ZeroFrame OBS Scenes`**.
4. Minimize ZeroFrame to the tray, play OW2 / Valorant / THE FINALS, and press **`F8`** anytime!

Full walkthrough, optional alerts/stream setup, diagnostics, and uninstall steps: [**FRIENDS-BETA-SETUP.md**](./FRIENDS-BETA-SETUP.md).

---

## For Developers & Contributors

### Architecture
- **Native Windows Tray, Hotkeys, Widget & PerfLogger:** `../desktop-apps/ZeroFrameDesktop/` (C# `.NET 11` WinForms + WebView2)
- **Local Capture Controller Daemon (`127.0.0.1:4410`):** `controller/` (TypeScript / Express 5 / built-in `node:sqlite`)
- **Opt-In Lazy `ZeroFrame Stream` Extension:** `controller/src/stream/` + `studio/src/stream/` (dynamically loaded only when enabled)
- **On-Demand Clip Studio UI:** `studio/` (React + Vite + OLED Pitch Black console)
- **Built-in Windows OCR Worker:** `scripts/ow2-ocr-worker.ps1` (WinRT `OcrEngine`, idle/cropped)
- **OBS Profiles & Scenes:** `profiles/` (`ZeroFrame-Competitive`, `ZeroFrame-OW2.json`, `ZeroFrame-Valorant.json`, `ZeroFrame-TheFinals.json`, `ZeroFrame-Master.json`)

### Local Build & Test (Windows PowerShell 5.1)
```powershell
# Build & test controller (64 unit tests)
Set-Location .\controller; npm test

# Build Studio UI
Set-Location ..\studio; npm run build

# Build full Zero-Dependency Friends Beta Installer + Portable ZIP + SHA256SUMS.txt
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-friends-beta.ps1 -Version 7.1.1
```

### Changelog & Release Governance
- Release notes: [**CHANGELOG.md**](./CHANGELOG.md)
- Detailed engineering patch logs: [**docs/patches/README.md**](./docs/patches/README.md)
- HTTP + SSE contract: [**API_SPEC.md**](./API_SPEC.md)
