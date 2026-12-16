# ZeroFrame — Player Checklist & Spatial Wayfinder Guide

> **Zero-jargon handbook for every feature in ZeroFrame (`v7.5.0-stable` & `v7.6.0-canary.3`).**
> Every feature lives inside its natural workspace — nothing is buried in sub-menus, and you can jump to anything in under 1 second with **`Ctrl+K`** (**`Find feature…`**).

![ZeroFrame Sessions Workspace](./screenshots/01-sessions-overview.png)

---

## Quick Orientation: The 5 Workspaces & Header Wayfinder

| Surface | What Lives There |
|---|---|
| **`Sessions`** *(Default)* | Match list (`Simple` / `Detailed`), live OLED video player, `Draw (D)` Telestrator + Coach Tags, Focused Match `Death Reel` & `Analyze`, Precision Timeline, `★ Favorite Moment`, `Quick Trim 15s`, `Recap`, and instant Export Footer (`Discord <10 MB` / `Shorts 9:16 +HUD`). |
| **`Reel Builder`** | Multi-clip montage workspace scoped to **This Match**, **This Game**, **This Day**, or **★ Favorites Only**, with SQLite-persisted drafts, crossfades, and per-track audio mix. |
| **`Capture`** | Game profile switcher (`Overwatch 2`, `Valorant`, `THE FINALS`), capture mode (`Full Match`, `Replay Buffer`, `Dual`, `Smart Events`), 4-track audio meters, per-session phone/Discord alerts, and 2nd-monitor companion widget. |
| **`Stream`** *(Opt-in, Default OFF)* | Transparent `1920×1080` OBS Browser Source overlay, scene switcher (`STARTING` / `LIVE` / `BRB` / `ENDING`), one-click macros, and optional QR-paired LAN Phone Deck. |
| **`Settings`** | Guided 4-Step OBS & RTSS Setup Wizard, Preflight Diagnostics, Alerts (`ntfy.sh` + Discord Webhook), opt-in **PC Optimizer**, Storage Quota & 1-click Online SQLite Backups. |
| **Top Header** | **`Find feature… (Ctrl+K)`** Wayfinder Palette, **Tilt Stop-Loss** loss-streak pill, **Alerts** quick status, **OLED Theme** swatch, **`Setup Guide`** re-launcher, and live **OBS Status**. |

![Wayfinder Feature Palette (Ctrl+K)](./screenshots/02-wayfinder-palette.png)

---

## Checklist A — First-Time Setup (2 Minutes)

Do this once after installing `ZeroFrame-Setup.exe` (or extracting the Portable ZIP). No Node.js, Python, or `.NET` install is required.

- [ ] **1. Launch ZeroFrame** — Windows Defender SmartScreen may prompt on unsigned Friends Beta builds (*More info → Run anyway*).
- [ ] **2. Enable OBS WebSocket v5** — Open **OBS Studio → Tools → WebSocket Server Settings**, check **Enable WebSocket server**, keep port **`4455`** (set or copy password if used), and click **Apply**.
- [ ] **3. Run the Guided Setup Wizard** — Click **`Setup Guide`** in the top header (or go to **`Settings → OBS & Setup`**):
  - [ ] Confirm OBS connection turns green (`OBS Ready`).
  - [ ] Click **`Install ZeroFrame OBS Scenes`** to auto-create GPU-matched encoder settings (`NVENC` / `AMD AMF` / `Intel QuickSync`) and clean capture scenes (**WGC** for Valorant & THE FINALS; stock **Game Capture** for Overwatch 2).
  - [ ] Confirm your monitor resolution (`1080p` / `1440p QHD` / `4K`) is matched automatically without forcing 1080p zoom.
- [ ] **4. Verify 4-Track Audio Routing** — In **`Capture`**, confirm your 4 isolated audio tracks register signal:
  - `Track 1` Full Mix · `Track 2` Game · `Track 3` Discord *(mute comms in 1 click!)* · `Track 4` Mic.
- [ ] **5. *(Optional)* Set Up Match Found & AFK Phone Alerts** — Go to **`Settings → Alerts (ntfy & Discord)`**:
  - [ ] Enter a private **`ntfy.sh`** topic (subscribe on the free `ntfy` mobile app) and/or a **Discord Webhook URL** + your Discord User ID (`<@USER_ID>`).
  - [ ] Click **`Send Test Ping`** to confirm delivery.
- [ ] **6. *(Optional)* Run PC Optimizer Check** — Go to **`Settings → PC Optimizer`** (defaults **OFF**; opt-in only) to audit Game Mode, HAGS, power plan, and RTSS frame-cap recommendations before applying anything.

![Settings & 4-Step Guided OBS/RTSS Setup Wizard](./screenshots/11-settings-workspace.png)

---

## Checklist B — Before Every Gaming Session (15 Seconds)

- [ ] **1. Pick your Capture Mode** in **`Capture`**:
  - **`Full Match Session`** — Records the entire match start-to-finish (best for VOD review, Death Reels, and full highlight timelines).
  - **`Replay Buffer`** — Keeps a rolling ring buffer in RAM; press **`F8`** after a play to save only the last clip.
  - **`Dual Mode`** — Both continuous match capture and instant `F8` replay saves.
- [ ] **2. Toggle Session Notifications** *(optional)* — Enable **`Phone Push (ntfy.sh)`** and/or **`Discord Webhook`** in **`Capture → Session Notifications`** to get Match Found pings and ticking OW2 AFK countdown warnings while tabbed out or away from your desk.
- [ ] **3. Check OBS status** — Top-right badge should read **`OBS Ready`** (or **`Standby (0% GPU)`** while no game is running).
- [ ] **4. Close or minimize the Studio window to the system tray** — Closing the window **disposes WebView2 completely (`0 MB` UI footprint)** while the lightweight tray daemon keeps listening for **`F8`** / **`F9`** / **`F10`**.
- [ ] **5. Know your 3 in-game hotkeys**:
  - **`F8`** — Save Replay / Drop Instant Highlight Marker
  - **`F9`** — Mark Laugh / Hype / Comms Moment
  - **`F10`** — Manual Start / Stop Recording override

![Capture Console & Session Controls](./screenshots/09-capture-console.png)

---

## Checklist C — Post-Match VOD Review & Clipping

After your match finishes (ZeroFrame only runs heavy scans/thumbnails while **no game is running**):

- [ ] **1. Open `Sessions`** — Browse matches grouped by date and game. Toggle **`Simple | Detailed`** in the sidebar top bar (`Simple` keeps the list clean; `Detailed` reveals map/mode/marker badges and bulk select).
- [ ] **2. Label or Focus a Match** — Click **`✦`** (*Label Library*) to run idle-only map & WIN/LOSS OCR labeling, or click any match row to enter **Focused Match** view.
- [ ] **3. Jump Through Highlights** — Use the timeline pins (`Kill`, `Multi`, `Clutch`, `Death`, `Laugh`) or click **`<`** / **`>`** and **`Next Kill`** / **`Next Death`** above the filmstrip.
- [ ] **4. Star Your Keepers (`★ Favorite Moment`)** — Click **`★ Favorite Moment`** (or star a clip in the player header). Gold `★` favorites are **protected from storage quota cleanup and rescans**.
- [ ] **5. Mark Mistakes with `Draw (D)` Telestrator & Coach Tags**:
  - [ ] Press **`D`** (or click **`Draw`** in the player bar) to open the floating bottom-center toolbar without covering the game HUD.
  - [ ] Sketch **Arrow**, **Circle** (aspect-correct), **Freehand**, or **Text** directly over the video frame.
  - [ ] Click a 1-tap Coach Tag pill (**`+ Overpeek`**, **`+ Good Entry`**, **`+ Bad Timing`**, **`+ Missed Trade`**, **`+ Utility`**, **`+ Comms`**) to stamp the exact timestamp onto the clip.

![VOD Telestrator Draw Mode & Coach Tags](./screenshots/03-telestrator-draw-mode.png)

- [ ] **6. Review Every Death in One Video (`Death Reel`)**:
  - [ ] Inside a **Focused Match**, click **`Death Reel (N)`**.
  - [ ] Inspect the auto-detected thumbnails (kill-cam echoes within 15s and same-second kill/death overlaps are filtered automatically; click **`Show N filtered`** if you want to inspect filtered lobby hits).
  - [ ] Uncheck any menu or non-death hits, confirm the `90s cap` (or check **`Allow >90s reel`**), and click **`Render Latest …`**.
  - [ ] Click **`Watch Preview`** inline, **`Copy file`**, or **`Reveal`** in Explorer once rendered.

![Match Death Reel Picker Modal](./screenshots/04-death-reel-picker.png)

- [ ] **7. Check Tilt Stop-Loss & Weekly Recap**:
  - [ ] Click the top-header **Tilt Pill** (e.g. **`3L · Stop Queueing`**) to inspect per-game win/loss streak status and decide whether to take a break.
  - [ ] Click **`Recap`** in the Sessions sidebar header for an honest local-only session rollup (W-L record, labeled-match coverage, game breakdown, and opt-in Discord share card).

![Tilt Stop-Loss Popover](./screenshots/06-tilt-popover.png)
![Weekly Session Recap Modal](./screenshots/07-weekly-recap.png)

---

## Checklist D — Exporting & Sharing

### 1. Instant Discord Clip (`<10 MB` — Paste with `Ctrl+V`)
- [ ] Press **`I`** and **`O`** on the timeline (or click **`Quick Trim 15s`**) to set your exact window.
- [ ] Pick your isolated audio mix (**`Game+Mic`**, **`Game Only`** to mute Discord comms, or **`Full Mix`**).
- [ ] Keep preset on **`Discord <10 MB`** (or **`Discord <25 MB`** for Nitro) and click **`Export & copy <10 MB`**.
- [ ] Switch to Discord and press **`Ctrl+V`** — the rendered MP4 is already on your Windows clipboard!

### 2. Vertical `Shorts 9:16 +HUD` (YouTube Shorts / TikTok / Reels)
- [ ] In the Sessions Export Footer, switch the preset dropdown to **`Shorts 9:16`**.
- [ ] Keep **`+HUD ON`** enabled to composite a crisp `1080×1920` vertical frame: centered crosshair action + unobstructed top objective banner + top-right killfeed (with RTSS overlay stripped cleanly) + bottom-left hero/HP strip.
- [ ] Click **`Export 9:16 +HUD`**, then click **`Preview`** right in the footer to verify framing inline before uploading.

![Shorts 9:16 +HUD Export Footer](./screenshots/05-shorts-9x16-hud-footer.png)

*Real rendered `1080×1920` Overwatch 2 `+HUD` vertical frame:*

<img src="./screenshots/05b-shorts-9x16-hud-ow2-output.png" alt="Rendered 1080x1920 Overwatch 2 Shorts +HUD Output" width="320" />

### 3. Multi-Clip Montage (`Reel Builder`)
- [ ] From the Export Footer, click **`Build Reel ▾`** and pick a scope (**This Match**, **This Game**, **This Day**, or **★ Favorites Only**) — or switch to **`Reel Builder`** in the top nav.
- [ ] Reorder or trim clips, toggle **Smooth Crossfade (`0.4s`)**, select your isolated audio mix, and click **`Compile N-Moment Reel`**. Drafts auto-save to local SQLite.

![Scoped Multi-Clip Reel Builder](./screenshots/08-reel-builder.png)

---

## Checklist E — Optional `ZeroFrame Stream` Broadcast Suite (Default OFF)

ZeroFrame Stream is **lazy-loaded and defaults OFF** (0% CPU/RAM overhead unless you explicitly opt in).

- [ ] **1. Enable `ZeroFrame Stream`** — Toggle it on in **`Settings`** (or open the **`Stream`** workspace).
- [ ] **2. Add the Transparent OBS Browser Source** — Click **`Add / Update OBS Browser Source`** (or copy the `1920×1080` URL into OBS as a Browser Source; background is true transparent `rgba(0,0,0,0)`).
- [ ] **3. Switch Scenes & Macros** — Trigger **`STARTING`**, **`LIVE`**, **`BRB`**, **`ENDING`**, or one-click audio/overlay macros directly from the Stream console.
- [ ] **4. *(Optional)* Pair Your Phone as a Macro Deck** — Toggle **Phone Deck** on, scan the local LAN QR code from your phone on the same Wi-Fi, and tap macros from your desk. Rotate/revoke the token anytime in 1 click.

![ZeroFrame Stream Workspace](./screenshots/10-stream-workspace.png)

---

## Checklist F — Storage Safety, Backups & Support

- [ ] **Review Storage Cap** — Bottom-left bar shows live disk usage (e.g. `17.3 / 30 GB`). Quota cleanup defaults to **Preview-Only** so changing settings never unexpectedly deletes VODs.
- [ ] **Protected Tiers** — `★ Favorites`, Pinned clips, Replays, and Reel Builder Drafts are never auto-pruned.
- [ ] **1-Click Online SQLite Backup** — In **`Settings → Storage, Audio & Support`**, create a WAL-safe online snapshot of your database anytime (your clips and DB live in `%LOCALAPPDATA%\ZeroFrame` and survive upgrades/uninstalls).
- [ ] **Canary Safety Guarantee** — When testing `ZeroFrame-Canary` (`v7.6.0-canary.x`), Canary runs in **`Canary · Read-Only`** mode on port `4412` with an isolated data directory (`%LOCALAPPDATA%\ZeroFrame-Canary`), never touches OBS/hotkeys, and never deletes or modifies your stable library.

---

## Complete Spatial Wayfinder Feature Map

Press **`Ctrl+K`** (or click **`Find feature…`** in the top header) from anywhere in ZeroFrame to search and jump straight to any of these features:

| Feature | Spatial Home | Shortcut / Trigger | What It Does |
|---|---|---|---|
| **Wayfinder Feature Palette** | Top Header (`Find feature…`) | `Ctrl+K` / `Cmd+K` | Instant searchable directory of every feature; jumps directly to its workspace and focuses the control. |
| **VOD Telestrator (`Draw`)** | `Sessions › Player Bar` | `D` | Aspect-correct Arrow, Circle, Freehand & Text drawing on paused/playing frames with undo/clear. |
| **Coach Tags (1-Tap Stamps)** | `Sessions › Player Bar (Draw)` | `D` → preset pill | Stamps timestamped coaching tags (`Overpeek`, `Good Entry`, `Bad Timing`, `Missed Trade`, `Utility`, `Comms`) onto clips. |
| **Match Death Reel Picker** | `Sessions › Focused Match` | Click match → `Death Reel` | Curated picker of every match death (`8s pre-death + 0.5× slow-mo + freeze card`), echo-filtered, `90s` default cap, inline preview. |
| **Quick Trim 15s** | `Sessions › Timeline Bar` | `Quick Trim 15s` button | Snaps `I`/`O` trim handles to a 15-second window centered around the playhead. |
| **`★ Favorite Moment`** | `Sessions › Timeline Bar` | `★ Favorite Moment` / `★` | Marks the active moment/clip as a gold favorite — protected from storage caps and rescans. |
| **Smart Match Analysis** | `Sessions › Focused Match` | `Analyze` / `Scan Kills` / `Audio Scan` | Idle-only local OCR + audio highlight scan for kills, multi-kills, deaths, clutches, and laugh/rage peaks. |
| **Discord `<10 MB` Export** | `Sessions › Export Footer` | `Export & copy <10 MB` | Bitrate-sized MP4 export copied straight to your Windows clipboard for instant `Ctrl+V` in Discord. |
| **Vertical `Shorts 9:16 +HUD`** | `Sessions › Export Footer` | Preset `Shorts 9:16` + `+HUD ON` | `1080×1920` vertical export with HUD-aware killfeed & health-bar composition and inline `Preview`. |
| **Scoped Reel Builder** | `Top Nav › Reel Builder` / `Build Reel ▾` | `Build Reel` dropdown | Multi-clip montage builder scoped by Match, Game, Day, or Favorites with persistent SQLite drafts. |
| **Tilt Stop-Loss Indicator** | `Top Header` (Loss Streak Pill) | Click streak pill | Tracks per-game consecutive losses and warns when to stop queueing (`Calm` / `Caution` / `Stop Queueing`). |
| **Weekly Session Recap** | `Sessions › Sidebar Header` | `Recap` button | Local-only match rollup (W-L, labeled coverage, top game) with opt-in Discord share card. |
| **4-Track Isolated Audio Mix** | `Sessions › Export Footer` & `Capture` | Mix selector / meters | Separates Game, Discord Comms, and Mic so you can mute comms on any export without re-recording. |
| **Match Found & AFK Alerts** | `Capture` & `Settings › Alerts` | Session toggles / test ping | Read-only local chime + `ntfy.sh` phone push + Discord webhook pings with live OW2 AFK countdowns. |
| **2nd-Monitor Companion Widget** | `Capture › Companion Widget` | Toggle in Capture | Lightweight always-on-top status pill for a second monitor (never injects into game windows). |
| **Guided OBS & RTSS Wizard** | `Top Header › Setup Guide` / `Settings` | `Setup Guide` button | 4-step interactive setup for OBS WebSocket v5, GPU-matched profiles, resolution scaling, and RTSS. |
| **PC FPS Optimizer** *(Opt-in)* | `Settings › PC Optimizer` | Opt-in toggle (Default OFF) | Audits Windows Game Mode, power plan, HAGS, and background bloat with preview-before-apply safety. |
| **`ZeroFrame Stream`** *(Opt-in)* | `Top Nav › Stream` | Opt-in toggle (Default OFF) | Transparent `1920×1080` OBS Browser Source overlay, scene switcher, macros, and QR LAN Phone Deck. |
| **Storage Quota & SQLite Backup** | `Sidebar Footer` & `Settings › Storage` | Click storage bar | Preview-first disk cap enforcement, protected tiers, offline folder scan, and 1-click online DB snapshots. |

---

## Complete Keyboard Shortcut Cheat Sheet

### Global In-Game Hotkeys *(Work while Studio is closed in tray)*
| Key | Action |
|---|---|
| **`F8`** | Save Replay Buffer / Drop Highlight Marker |
| **`F9`** | Mark Funny / Hype / Comms Moment |
| **`F10`** | Manual Recording Start / Stop Toggle |

### Studio VOD & Timeline Shortcuts *(Press **`?`** anytime in Studio)*
| Key | Action |
|---|---|
| **`Ctrl+K`** | Open **Wayfinder Feature Palette** (`Find feature…`) |
| **`D`** | Toggle **Telestrator Draw Mode** & Coach Tags |
| **`Space`** or **`K`** | Play / Pause |
| **`J`** / **`L`** | Step backward / forward (`5 s`) |
| **`,`** / **`.`** | Frame-step backward / forward (paused) |
| **`[` / `]`** | Playback speed slower / faster (`0.25×` – `2×`) |
| **`I`** / **`O`** | Set Trim **In** / **Out** at playhead |
| **`R`** | Toggle **`Loop I→O`** |
| **`F`** | Fullscreen player |
| **`M`** | Mute / Unmute audio |
| **`?`** | Open in-app keyboard shortcut cheatsheet |
