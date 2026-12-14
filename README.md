# ZeroFrame — 320 Hz Competitive Capture & On-Demand Clip Studio

**ZeroFrame** is a local-first, zero-in-game-overhead Windows capture controller and Outplayed-style post-match Clip Studio engineered for **320 Hz competitive play** (Overwatch 2, Valorant, Marvel Rivals) on RTX 40/50-series GPUs.

### Architecture (Hybrid Option B)
- **Zero-Fork Stock Portable OBS (`obs-websocket` v5):** Pure NVENC hardware capture with preview disabled and zero overlays.
- **4-Track Isolated Audio (48 kHz):**
  - `Track 1`: Playable Mix (Game + Discord + Mic)
  - `Track 2`: Game Only (WASAPI Process Loopback)
  - `Track 3`: Discord Comms (1-Click Privacy Mute in Clip Studio)
  - `Track 4`: Microphone Only
- **Two Explicit Modes (`F10` toggle):**
  1. **Competitive Replay (`competitive_replay`):** 120s RAM Replay Buffer only — **zero continuous SSD writes**.
  2. **Full-Match Intelligence (`full_match`):** Shared-encoder 5-minute crash-safe MKV segments + 120s Replay Buffer + automatic storage quota purge (pinned clips always protected).
- **On-Demand Clip Studio (`0 MB` UI RAM while gaming):** Served by the lightweight controller daemon (`http://127.0.0.1:4410`) **only** when you open the browser tab after matches.
- **Idle-Only Post-Match OW2 Auto-Scanner:** Refuses to run whenever `Overwatch.exe`, `VALORANT-Win64-Shipping.exe`, or `Marvel-Win64-Shipping.exe` is active (`DEFERRED_GAME_ACTIVE`).

---

## 1. Phase 0 — 320 Hz PresentMon Benchmark Gate (`T0–T12`)

Before trusting any capture configuration on a 320 Hz monitor (`3.125 ms` frame budget; `6.25 ms` half-refresh lock trap), verify your capture path with headless Intel PresentMon:

```powershell
# 1) Check/install Portable OBS, FFmpeg, and Intel PresentMon (non-invasive, portable under zeroframe\vendor\)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\zeroframe\scripts\setup-zeroframe-deps.ps1 -DryRun
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\zeroframe\scripts\setup-zeroframe-deps.ps1

# 2) Run the Phase 0 alternating PresentMon benchmark matrix (T1 baseline vs T2 Discord Clips vs T6 OBS Game Capture vs T7 WGC vs T9 4-Track)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\zeroframe\scripts\run-benchmark.ps1 -Game Overwatch2 -Runs 5
```

- Every verdict report (`benchmark-verdict.json`) is automatically loaded inside the **320 Hz Lab** tab of Clip Studio.
- Competitive pass gates: **Avg FPS loss ≤ 2%**, **1% Low loss ≤ 3%**, **0.1% Low loss ≤ 5%**, **0 repeatable new >20 ms stalls**, and **zero 6.25 ms half-refresh locks**.

---

## 2. Stock Portable OBS Setup

`setup-zeroframe-deps.ps1` unpacks official Portable OBS into `zeroframe\vendor\obs-portable\` and seeds:
- **Profiles:** `ZeroFrame-Competitive`, `ZeroFrame-Stream`, `ZeroFrame-LAN-SRT`
- **Scene Collections:** `ZeroFrame-OW2` (Game Capture / WGC selectable) and `ZeroFrame-Valorant` (**WGC-only Vanguard-safe**, zero DLL hook)
- **Localhost-only `obs-websocket` v5** on `ws://127.0.0.1:4455` with a random password saved in `zeroframe\config\obs-ws.json` (paste into **Settings** tab if rotating)

If Portable OBS is offline, the controller cleanly falls back to `MockCaptureBackend` so you can still browse, trim, export, and evaluate Clip Studio anytime.

---

## 3. 1-Click ZeroFrame Launcher & Hotkeys

```powershell
# Standard launch: builds controller + studio if needed, starts daemon on :4410, opens Clip Studio
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\zeroframe\start-zeroframe.ps1

# Full competitive gaming session: Portable OBS + Controller + Global Hotkeys & Adaptive Mic-Hype (headless, zero browser RAM)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\zeroframe\start-zeroframe.ps1 -LaunchObs -WithHotkeys -Headless

# Immediate UI evaluation with pre-tagged Overwatch 2 & Valorant demo clips
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\zeroframe\start-zeroframe.ps1 -SeedDemo -Backend mock
```

### Global Hotkeys (Zero Focus Stealing via `hotkey-hype-bridge.ps1`)
| Hotkey | Action | Endpoint |
|---|---|---|
| **`F8`** | Save 120s Replay Buffer (waits for actual `ReplayBufferSaved`) | `POST /api/capture/save-replay` |
| **`F9`** | Add Durable Timestamped Bookmark & Pin Active Clip | `POST /api/capture/bookmark` |
| **`F10`** | Toggle Competitive Replay ↔ Full-Match MKV Mode | `POST /api/capture/mode` |
| **Mic Hype** | Adaptive rolling 20s baseline, `+12 dB`, `120 ms` min, `8 s` cooldown, `+8 s` aftermath save | `POST /api/capture/hype-event` |

### Clip Studio In-Browser Shortcuts
- `Space` — Play / Pause
- `J` / `L` — Seek `-5s` / `+5s`
- `I` / `O` — Set Trim In / Out handle at playhead
- Click any **Event Pin** (`Kill`, `Multikill`, `Death`, `Hype`, `Bookmark`) — Jump **3 seconds before** the play
- **Copy File** on any export — Copies the exported `.mp4` directly to the Windows Clipboard for instant `Ctrl+V` into Discord!

---

## Directory Layout
```text
zeroframe/
├── API_SPEC.md                 # Exact v1 HTTP + SSE API contract
├── start-zeroframe.ps1         # 1-click PowerShell 5.1 launcher
├── bench/                      # Phase 0 PresentMon 320 Hz analyzer + demo verdict report
├── controller/                 # Lightweight Node/Express/SQLite daemon (:4410)
├── profiles/                   # Seeded Portable OBS profiles & OW2/Valorant scenes
├── scanner/                    # Idle-only post-match OW2 killfeed auto-tagger (Python)
├── scripts/                    # setup-zeroframe-deps.ps1, run-benchmark.ps1, hotkey-hype-bridge.ps1
└── studio/                     # On-demand React + Vite Outplayed-style Clip Studio
```
