# ZeroFrame — Friends Beta Setup Guide (Windows 11)

Welcome to **ZeroFrame `v7.5.0`** — a low-overhead gaming clipper, VOD studio, and optional broadcast companion built for **Overwatch 2**, **Valorant**, and **THE FINALS**.

**No coding tools, no terminal commands, no Python, no Node.js, and no `.NET` install required.** Everything ZeroFrame needs is bundled inside the installer (or Portable ZIP).

> **Anti-Cheat Honesty (Riot Vanguard & EAC):** **Valorant** and **THE FINALS** use **stock OBS Studio + Windows Graphics Capture (WGC) only** (zero DLL injection). **Overwatch 2** uses stock OBS Game Capture hook by default (configurable to WGC in Capture settings). ZeroFrame itself never reads game memory and never touches anti-cheat services. Both **Auto Game Boost** and **ZeroFrame Stream** default to **OFF** on fresh installs.

---

## What You Need Before Starting

1. **Windows 11 (64-bit)**
2. **OBS Studio 30+** — if you don't have OBS yet, download it free from [obsproject.com](https://obsproject.com/).
3. *(Already pre-installed on Windows 11)* **Microsoft Edge WebView2 Runtime** — the installer checks for it automatically.

---

## Step 1 — Download & Install

You received either:
- **`ZeroFrame-Setup-v7.5.0.exe`** *(Recommended — normal Windows installer with Start Menu & Desktop shortcuts + seamless in-place upgrades)*, **or**
- **`ZeroFrame-Portable-v7.5.0-win-x64.zip`** *(No install — unzip anywhere and double-click `ZeroFrame.exe`)*

### Note on Windows SmartScreen
Because this is an unsigned Friends Beta build (before enterprise code-signing), Windows Defender SmartScreen may show a blue **"Windows protected your PC"** prompt the first time:
1. Click **More info**.
2. Click **Run anyway**.

*(Optional integrity check)*: Compare the file's SHA-256 hash against the included **`SHA256SUMS.txt`**.

### Running `ZeroFrame-Setup-v7.5.0.exe`
1. Double-click **`ZeroFrame-Setup-v7.5.0.exe`** (if a previous ZeroFrame is running in the tray, the installer automatically asks it to close cleanly before upgrading).
2. Click **Next → Install** (installs cleanly in your user folder — no admin UAC prompt required).
3. Leave **Launch ZeroFrame** checked and click **Finish**.

---

## Step 2 — 3-Step OBS WebSocket Setup (Built Into ZeroFrame)

Open **ZeroFrame → Capture → Setup, FPS & Alerts**:

1. **Open OBS Studio:** Click **`Launch OBS Studio`** (or download OBS if not installed).
2. **Turn on OBS WebSocket v5 (30 seconds):** In OBS, open **Tools → WebSocket Server Settings**, check **Enable WebSocket server** (Port `4455`), click **OK**, then click **`Connect OBS`** inside ZeroFrame (paste your OBS password if you enabled auth).
3. **1-Click Auto GPU Profile & Scenes:** ZeroFrame auto-detects **NVIDIA (NVENC)**, **AMD (AMF)**, or **Intel (QuickSync)** and installs `ZeroFrame-OW2`, `ZeroFrame-Valorant` (**Vanguard-Safe WGC**), `ZeroFrame-TheFinals` (**EAC-Safe WGC**), and `ZeroFrame-Master` in 1 click!

*(Optional)* **RTSS** is only needed if you want live hardware 1% Low FPS metrics on the 2nd-monitor widget — clipping & recording work 100% without it.

---

## Step 3 — Play, Star Favorites & Share to Discord

1. **Minimize to Tray before queueing** (ZeroFrame unloads its UI window completely so **0 MB of browser/GPU RAM** runs while gaming).
2. **Global Hotkeys (work in-game without alt-tabbing):**
   - **`F8`** — Instant Replay Clip (saves the last 2 minutes)
   - **`F9`** — Toggle manual recording ON / OFF
   - **`F10`** — Drop a timestamped highlight bookmark
3. **Review in Sessions (`Simple | Detailed`):**
   - **Simple Mode (default):** Clean match list (`All`, `★ Favorites`, `✦ Suggested`), automatic idle-only map/result labeling (`✨ Label Library`), large video player with up to **300% Web Audio boost**, VOD review shortcuts (press **`?`** anytime for `J`/`K`/`L`, `,`/`.` frame-step, `[`/`]` speed, `R` `I→O` loop), crisp zoomed timeline frames (`1×`–`16×`), **Quick Trim 15s**, Match Notes, and gold **`★ Favorite`** stars that belong exclusively to you (never auto-deleted by storage caps!).
   - **Detailed Mode:** Unlocks 4-track isolated audio mixing (mute Discord comms before posting!), search/sort, bulk auto-rename/delete, VOD splitting (`Split Here`), and manual scans.
4. **Build Reels & Export to Discord:**
   - Click **`Build Reel ▾`** directly in Sessions to assemble a reel for **This Match**, **This Game**, **This Day**, or **★ Favorites Only** — or click **`Export & copy <10 MB`** and press **`Ctrl+V`** straight into Discord!
5. **1-Click Library Backup:** Under **Capture → Pro & Diagnostics**, click **`Backup Library Now (SQLite)`** anytime to save an instant snapshot of your match library and favorites.

---

## Step 4 (Optional) — Match Found & AFK Kickout Alerts (`ntfy` + Discord)

100% read-only OCR (zero game/input injection) inside **Capture → Setup, FPS & Alerts**:
- **Local Windows Chime:** Plays even when your game is muted while alt-tabbed.
- **Phone Push (`ntfy.sh`):** Click **`1-Click Generate Topic`**, paste the topic into the free **ntfy** mobile app, and click **`Test ntfy Alert`**.
- **Discord Webhook + Live AFK Countdown:** Paste a Discord channel webhook URL + your `<@UserID>` (type `\@yourname` in Discord to copy it) for Match Found pings and urgent live ticking **`<t:epoch:R>`** OW2 inactivity kickout countdowns!
- Toggle **`ntfy`** and **`Discord`** independently per session from Studio's header pill, the 2nd-monitor widget, or the Windows System Tray menu without losing saved URLs.

---

## Step 5 (Optional) — `ZeroFrame Stream` Overlay & QR Phone Deck (Default OFF)

If you stream on Twitch/YouTube, open **Capture → Pro & Diagnostics → ZeroFrame Stream Extension** and flip the switch ON *(when OFF, 0% overhead — zero timers, zero ports, zero extra UI loaded)*:
1. **1-Click Transparent `1920×1080` OBS Overlay:** Click **`Add / Update OBS Browser Source (1920×1080)`** — ZeroFrame automatically adds a pure transparent (`rgba(0,0,0,0)`) broadcast overlay into your active OBS scene that reacts live when you save clips or fire macros.
2. **Optional QR-Paired Phone Macro Deck:** Turn on **Phone Deck LAN Access** and scan the QR code on your phone (same Wi-Fi or Tailscale) for a touch-friendly `390×844` macro & soundboard deck. Core ZeroFrame (`:4410`) stays strictly local-only; the phone deck uses a revocable macro-only token you can rotate or revoke in 1 click.

---

## Sending a Bug or FPS Report (1-Click Redacted Diagnostics ZIP)

Never hunt for log files manually:
- Click **`Export Diagnostics ZIP`** in **Capture**, **or**
- Right-click the ZeroFrame system tray icon → **`Export Diagnostics ZIP (Support)`**.

ZeroFrame automatically strips your Windows username, folder paths, OBS WebSocket password, Discord webhooks, `ntfy` URLs/tokens, and Stream LAN pairing tokens (`<REDACTED>`), never includes video files, and highlights the `.zip` in Explorer so you can drop it straight into Discord.

---

## Clean Uninstall

1. Quit ZeroFrame (**Right-click system tray icon → Quit ZeroFrame**).
2. Open **Windows Settings → Apps → Installed apps → ZeroFrame → Uninstall** (or delete the folder if using the Portable ZIP).
3. **Your clips and match library are preserved safely** in `Videos\ZeroFrame` and `%LOCALAPPDATA%\ZeroFrame`. Delete those folders only if you want to remove all recordings and settings permanently.
