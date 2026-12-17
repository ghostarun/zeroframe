# ZeroFrame — Low-Overhead Gaming Clipper, VOD Studio & Optional Broadcast Suite

**ZeroFrame (`v8.0.0`)** is a local-first Windows 11 capture companion, VOD review studio, and optional broadcast suite built for **Overwatch 2**, **Valorant**, and **THE FINALS** — engineered for **0 MB UI footprint while gaming**, **Vanguard-safe WGC capture**, **4-track isolated audio**, **instant Discord & vertical Shorts exports**, and a **Browseable Feature Directory (`Ctrl+K`)** so every feature lives where you expect it.

> **Download latest Windows 11 Installer & Portable ZIP:** [**GitHub Releases (`v8.0.0`)**](https://github.com/ghostarun/zeroframe/releases/latest) · **Portfolio Hub:** [**ghostarun.github.io**](https://ghostarun.github.io)

> **New here or setting up for friends?**
> - **Interactive Visual Tour:** Open [**docs/ZEROFRAME-README-DECK.html**](./docs/ZEROFRAME-README-DECK.html)
> - **Step-by-Step Checklist & Spatial Wayfinder Guide:** Read [**docs/USER-CHECKLIST-AND-WAYFINDER-GUIDE.md**](./docs/USER-CHECKLIST-AND-WAYFINDER-GUIDE.md)
> - **Zero-Dev-Tools Friends Beta Install Guide:** Read [**FRIENDS-BETA-SETUP.md**](./FRIENDS-BETA-SETUP.md)

![ZeroFrame Sessions Workspace](./docs/screenshots/01-sessions-overview.png)

---

## Spatial Wayfinder — Where Everything Lives (Nothing Hidden)

Press **`Ctrl+K`** (or click **`Find feature…`** in the top header) from anywhere in ZeroFrame to jump directly to any workspace or control:

![Wayfinder Feature Palette (Ctrl+K)](./docs/screenshots/02-wayfinder-palette.png)

| Workspace / Zone | Features Inside | Quick Trigger |
|---|---|---|
| **Top Header** | **Wayfinder Palette**, **Tilt Stop-Loss** streak guard, **Alerts** pill, OLED theme swatches, **Guided Setup Wizard**, live **OBS Status** | `Ctrl+K` · Click Streak Pill · `Setup Guide` |
| **`Sessions`** | `Simple \| Detailed` match list, OLED player (`300%` Web Audio boost), **`Draw` Telestrator + Coach Tags**, Focused Match **`Death Reel`** & **`Analyze`**, Precision Filmstrip Timeline, **`★ Favorite Moment`**, **`Quick Trim 15s`**, **`Recap`**, **`Discord <10 MB`** & **`Shorts 9:16 +HUD`** exports | `D` · `I / O` · `R` · `, / .` · `?` |
| **`Clip Studio`** | Scoped multi-clip montage builder (**This Match**, **This Game**, **This Day**, **★ Favorites Only**) with SQLite drafts, crossfades, and isolated audio mix | `Build Reel ▾` or Top Nav |
| **`Capture`** | Game profiles (`OW2` / `Valorant` / `THE FINALS`), capture modes (`Full Match` / `Replay` / `Dual` / `Smart Events`), 4-track live audio meters, per-session phone/Discord alerts, 2nd-monitor widget | Top Nav · Global `F8` / `F9` / `F10` |
| **`Stream`** *(Opt-in, OFF)* | Lazy-loaded `1920×1080` transparent OBS Browser Source (`rgba(0,0,0,0)`), scene switcher, atomic macros, and revocable QR-paired LAN Phone Deck | Top Nav *(opt-in)* |
| **`Settings`** | 4-step Guided OBS & RTSS Wizard, Preflight Diagnostics, `ntfy.sh` + Discord Alerts, opt-in **PC Optimizer**, Preview-first Storage Quota & 1-click Online SQLite Backups | Top Nav |

---

## Feature Showcase

### 1. VOD Telestrator & 1-Tap Coach Tags (`D`)
Press **`D`** right inside the Sessions video player to sketch aspect-correct **Arrows**, **Circles**, **Freehand**, or **Text** directly on gameplay frames and stamp 1-tap Coach Tags (`+ Overpeek`, `+ Good Entry`, `+ Bad Timing`, `+ Missed Trade`, `+ Utility`, `+ Comms`). The floating toolbar sits cleanly at bottom-center without covering your top game HUD.

![VOD Telestrator Draw Mode](./docs/screenshots/03-telestrator-draw-mode.png)

---

### 2. Match Death Reel Picker (Auto-Curated VOD Review)
Click any match to enter **Focused Match** view and open **`Death Reel`** to inspect every death with real thumbnails, automatic 15-second kill-cam echo & same-second kill/death overlap filtering, a collapsible `Show N filtered` lobby drawer, and an explicit `90s` default cap. Renders `8s pre-death + 0.5× slow-mo impact + freeze card` via idle-only FFmpeg (`0%` FPS impact while gaming) with inline preview and clipboard copy.

![Match Death Reel Picker](./docs/screenshots/04-death-reel-picker.png)

---

### 3. Instant Discord `<10 MB` & Vertical `Shorts 9:16 +HUD`
Trim with **`I` / `O`** or **`Quick Trim 15s`**, mute Discord comms in 1 click using 4-track isolated audio (`Track 1` Mix · `Track 2` Game · `Track 3` Discord · `Track 4` Mic), and export either:
- **`Discord <10 MB`** — sized to upload without Nitro and copied straight to your clipboard (`Ctrl+V` in Discord).
- **`Shorts 9:16` + `+HUD ON`** — composites a clean `1080×1920` vertical Short with centered crosshair, unobstructed top banner, top-right killfeed (RTSS strip excluded), and bottom-left hero/HP strip, with an inline **Preview** player.

![Shorts 9:16 +HUD Export Footer](./docs/screenshots/05-shorts-9x16-hud-footer.png)

*Sample real `1080×1920` Overwatch 2 `+HUD` render:*

<img src="./docs/screenshots/05b-shorts-9x16-hud-ow2-output.png" alt="Rendered 1080x1920 Overwatch 2 Shorts +HUD Output" width="300" />

---

### 4. Tilt Stop-Loss & Honest Local Weekly Recap
- **Tilt Stop-Loss:** Tracks consecutive losses per game right in the top header (`Calm` / `Tilt Caution` / `Stop Queueing`) so you know when to step away.
- **Weekly Session Recap:** Local-only match summary showing verified W-L record, labeled match coverage, and most-played game — never inventing unverified stats — with an opt-in Discord share card.

| Tilt Stop-Loss Popover | Weekly Session Recap |
|---|---|
| ![Tilt Stop-Loss Popover](./docs/screenshots/06-tilt-popover.png) | ![Weekly Session Recap](./docs/screenshots/07-weekly-recap.png) |

---

### 5. Scoped Multi-Clip Reel Builder
Launch directly from any match, game, day, or **`★ Favorites Only`** to stitch multiple moments into one reel with smooth `0.4s` crossfades, per-track audio mix, and SQLite-persisted drafts.

![Scoped Multi-Clip Reel Builder](./docs/screenshots/08-reel-builder.png)

---

### 6. Capture Console, Opt-In `ZeroFrame Stream` & Guided Setup
- **Capture Console:** Switch game profiles (`Overwatch 2` stock OBS Game Capture · `Valorant` & `THE FINALS` Vanguard-safe WGC), pick capture style, monitor 4-track audio levels, and toggle per-session `ntfy.sh` phone push / Discord webhook Match Found & OW2 AFK countdown alerts.
- **`ZeroFrame Stream` *(Opt-In · Default OFF)*:** Lazy-loaded `1920×1080` transparent OBS Browser Source overlay, scene switcher, macros, and optional QR-paired LAN Phone Deck.
- **Guided Setup & PC Optimizer *(Opt-In · Default OFF)*:** 4-step OBS WebSocket & resolution-matched profile wizard, Preflight diagnostics, preview-first storage quota, and 1-click WAL-safe SQLite backups.

| Capture Console | Optional `ZeroFrame Stream` | Settings & Guided Setup |
|---|---|---|
| ![Capture Console](./docs/screenshots/09-capture-console.png) | ![ZeroFrame Stream](./docs/screenshots/10-stream-workspace.png) | ![Settings & Setup Wizard](./docs/screenshots/11-settings-workspace.png) |

---

## Quick Start for Players (2 Minutes)

1. Run **`ZeroFrame-Setup.exe`** (or extract **`ZeroFrame-Portable-win-x64.zip`**) — bundles self-contained `.NET 11`, portable `node.exe`, `ffmpeg.exe`/`ffprobe.exe`, and multi-GPU OBS profiles.
2. In **OBS Studio**, open **Tools → WebSocket Server Settings** and enable the WebSocket server (port `4455`).
3. Open **ZeroFrame → `Setup Guide`** (top header) and click **`Install ZeroFrame OBS Scenes`**.
4. Close/minimize ZeroFrame to the system tray (`0 MB` WebView2 footprint while gaming), launch OW2 / Valorant / THE FINALS, and press **`F8`** anytime!

Full player checklists & shortcut reference: [**docs/USER-CHECKLIST-AND-WAYFINDER-GUIDE.md**](./docs/USER-CHECKLIST-AND-WAYFINDER-GUIDE.md) · Friends setup & troubleshooting: [**FRIENDS-BETA-SETUP.md**](./FRIENDS-BETA-SETUP.md).

---

## For Developers & Contributors

### Architecture
- **Native Windows Tray, Hotkeys, Widget & PerfLogger:** `../desktop-apps/ZeroFrameDesktop/` (C# `.NET 11` WinForms + WebView2; Canary runs isolated & hotkey-disabled)
- **Local Capture Controller Daemon (`127.0.0.1:4410`, Canary `127.0.0.1:4412`):** `controller/` (TypeScript / Express 5 / built-in `node:sqlite`)
- **Native VOD Coaching & Export Modules:** `controller/src/lab/` (Telestrator, Coach Tags, Death Reel, Tilt Guard, Weekly Recap, Vertical `+HUD` Shorts)
- **Opt-In Lazy `ZeroFrame Stream` Extension:** `controller/src/stream/` + `studio/src/stream/` (dynamically loaded only when enabled)
- **On-Demand Clip Studio UI:** `studio/` (React + Vite + OLED Pitch Black console + `Ctrl+K` Wayfinder)
- **Built-in Windows OCR Worker:** `scripts/ow2-ocr-worker.ps1` (WinRT `OcrEngine`, idle-only & cropped)
- **OBS Profiles & Scenes:** `profiles/` (`ZeroFrame-Competitive`, `ZeroFrame-OW2.json`, `ZeroFrame-Valorant.json`, `ZeroFrame-TheFinals.json`, `ZeroFrame-Master.json`)

### Local Build & Test (Windows PowerShell 5.1)
```powershell
# Build & test controller (128 unit tests)
Set-Location .\controller; npm test

# Build Studio UI
Set-Location ..\studio; npm run build

# Build full Zero-Dependency Installer + Portable ZIP + SHA256SUMS.txt
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-friends-beta.ps1 -Version 8.0.0
```

### Folder Structure
```text
zeroframe/
├── controller/        # Node.js + TypeScript + SQLite capture, OCR, alerts & Stream extension
├── studio/            # React + Vite + TypeScript OLED VOD review & Clip Studio UI
├── profiles/          # OBS scenes & capture profiles (OW2, Valorant, THE FINALS)
├── scripts/           # WinRT OCR worker, benchmark runner & installer builder
├── scanner/           # Optional Python killfeed/HUD analyzer
├── bench/             # PresentMon & frame-time analysis harness
└── docs/              # Wayfinder guide, visual deck, screenshots & patch logs
```

### Release Governance & Docs
- **Download Latest Release:** [**GitHub Releases**](https://github.com/ghostarun/zeroframe/releases/latest)
- **Native Windows Tray & Widget Host:** [**ghostarun/x1-desktop-apps**](https://github.com/ghostarun/x1-desktop-apps)
- **Player Checklist & Wayfinder Guide:** [**docs/USER-CHECKLIST-AND-WAYFINDER-GUIDE.md**](./docs/USER-CHECKLIST-AND-WAYFINDER-GUIDE.md)
- **Interactive Visual README Deck:** [**docs/ZEROFRAME-README-DECK.html**](./docs/ZEROFRAME-README-DECK.html)
- **Friends Beta Setup Guide:** [**FRIENDS-BETA-SETUP.md**](./FRIENDS-BETA-SETUP.md)
- **Release Notes:** [**CHANGELOG.md**](./CHANGELOG.md)
- **Detailed Patch Logs:** [**docs/patches/README.md**](./docs/patches/README.md)
- **HTTP + SSE Contract:** [**API_SPEC.md**](./API_SPEC.md)

### License
Released under the [MIT License](./LICENSE).
