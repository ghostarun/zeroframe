# ZeroFrame — Zero-FPS-Tax Gaming Clipper & Studio (OW2 & Valorant)

**ZeroFrame** is a local-first Windows 11 capture companion and clip studio built for **Overwatch 2** and **Valorant** — engineered for **zero in-game FPS tax**, **Riot Vanguard safety (WGC-only)**, **4-track isolated audio**, and **instant Discord clip exports**.

> **Friends Beta Players:** Read the quick, no-jargon [**FRIENDS-BETA-SETUP.md**](./FRIENDS-BETA-SETUP.md) guide — zero terminal commands, zero Node/Python/`.NET` installs needed!

---

## Why ZeroFrame?

- **Zero-Dependency Windows Installer & Portable ZIP:** Self-contained `.NET 11` desktop app + bundled portable `node.exe` + bundled `ffmpeg.exe` / `ffprobe.exe` + multi-GPU OBS scene profiles (`NVIDIA NVENC` / `AMD AMF` / `Intel QuickSync`). Just run `ZeroFrame-Setup-v6.8.0.exe`.
- **Guided OBS/RTSS Setup, Deterministic Auto PC FPS Optimizer & 1-Click Auto-Updater:** Built-in step-by-step OBS WebSocket + optional RTSS wizard, rule-based zero-LLM PC FPS optimizer with full backup/rollback & overlay conflict scanner, and SHA-256 verified in-app updates.
- **0 MB UI Footprint While Gaming:** Closing or minimizing the Studio window completely disposes WebView2 so **0 MB of Chromium/GPU RAM** runs during matches.
- **Riot Vanguard-Safe (WGC Only):** Uses stock **OBS Studio** (`obs-websocket` v5) with **Windows Graphics Capture** — zero DLL injection, zero game memory hooks, zero Riot lockfile sniffing.
- **4-Track Isolated Audio (48 kHz):**
  - `Track 1`: Full Playable Mix
  - `Track 2`: Game Audio Only
  - `Track 3`: Discord Comms *(1-click mute before posting clips!)*
  - `Track 4`: Microphone Only
- **Smart Auto-Match Library & Global Hotkeys:**
  - **`F8`** Save Instant Replay · **`F9`** Toggle Record · **`F10`** Drop Bookmark
  - Automatic match grouping by game & map (`Overwatch 2` & `Valorant`), optional vocal excitement markers (Laugh / Rage / Hype), bulk rename/delete, 300% Web Audio preview boost, and 1-click **Copy File** (`Ctrl+V` straight into Discord).
- **2nd-Monitor In-Game Widget:** Automatically appears only while a game is running, with 3 impact modes (**Zero Impact** recording & clips HUD, **Live Metrics**, or **Monitor & Store**).
- **1-Click Preflight & Redacted Diagnostics ZIP:** Built-in first-run setup checklist (OBS WebSocket v5, 1-click OBS scene installer, bundled FFmpeg, Windows OCR & display check) plus 1-click **Export Diagnostics ZIP** (auto-strips usernames & passwords) for easy Discord troubleshooting.

---

## Quick Start for Players (3 Minutes)

1. Download and run **`ZeroFrame-Setup-v6.8.0.exe`** (click *More info → Run anyway* if Windows SmartScreen prompts on this unsigned Friends Beta build).
2. In **OBS Studio**, open **Tools → WebSocket Server Settings** and check **Enable WebSocket server** (port `4455`).
3. Open **ZeroFrame → Capture** and click **`Install ZeroFrame OBS Scenes`** (1 click).
4. Minimize ZeroFrame to the tray, launch Overwatch 2 or Valorant, and hit **`F8`** anytime something crazy happens!

Full walkthrough, troubleshooting, and uninstall steps: [**FRIENDS-BETA-SETUP.md**](./FRIENDS-BETA-SETUP.md).

---

## For Developers & Contributors

### Architecture
- **Native Windows Tray, Hotkeys, Widget & PerfLogger:** `../desktop-apps/ZeroFrameDesktop/` (C# `.NET 11` WinForms + WebView2)
- **Local Capture Controller Daemon (`127.0.0.1:4410`):** `controller/` (TypeScript / Express 5 / built-in `node:sqlite`)
- **On-Demand Clip Studio UI:** `studio/` (React + Vite + OLED Pitch Black console)
- **Built-in Windows OCR Worker:** `scripts/ow2-ocr-worker.ps1` (WinRT `OcrEngine`, idle/cropped)
- **Optional Offline Event Scanners:** `scanner/` (`ow2_killfeed_scanner.py`, `valorant_event_scanner.py` — gracefully skipped when Python 3 is not installed)
- **OBS Profiles & Scenes:** `profiles/` (`ZeroFrame-Competitive`, `ZeroFrame-OW2.json`, `ZeroFrame-Valorant.json`, `ZeroFrame-Master.json`)

### Local Build & Test (Windows PowerShell 5.1)
```powershell
# Build & test controller (54 unit tests)
Set-Location .\controller; npm test

# Build Studio UI
Set-Location ..\studio; npm run build

# Build full Zero-Dependency Friends Beta Installer + Portable ZIP + SHA256SUMS.txt
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-friends-beta.ps1
```

### Changelog & Release Governance
- Release notes: [**CHANGELOG.md**](./CHANGELOG.md)
- Detailed engineering patch logs: [**docs/patches/README.md**](./docs/patches/README.md)
- HTTP + SSE contract: [**API_SPEC.md**](./API_SPEC.md)
