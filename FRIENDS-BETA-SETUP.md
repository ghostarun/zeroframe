# ZeroFrame — Friends Beta Setup Guide (Windows 11)

Welcome to the **ZeroFrame Friends Beta** (`v6.8.0`) — a lightweight, zero-FPS-tax clipper and clip studio built for **Overwatch 2** and **Valorant**.

**No coding tools, no terminal commands, no Python, no Node.js, and no `.NET` install required.** Everything ZeroFrame needs is bundled inside the installer (or Portable ZIP).

> **Riot Vanguard & Anti-Cheat Safe:** ZeroFrame uses **stock OBS Studio + Windows Graphics Capture (WGC)** only. It never injects DLLs into your game, never reads game memory, and never touches Riot Vanguard.

---

## What You Need Before Starting

1. **Windows 11 (64-bit)**
2. **OBS Studio 30+** — if you don't have OBS yet, download it free from [obsproject.com](https://obsproject.com/).
3. *(Already pre-installed on Windows 11)* **Microsoft Edge WebView2 Runtime** — the installer checks for it automatically.

---

## Step 1 — Download & Run the Installer

You received either:
- **`ZeroFrame-Setup-v6.8.0.exe`** *(Recommended — normal Windows installer with Start Menu & Desktop shortcuts)*, **or**
- **`ZeroFrame-Portable-v6.8.0-win-x64.zip`** *(No install — unzip anywhere and double-click `ZeroFrame.exe`)*

### Note on Windows SmartScreen
Because this is a private Friends Beta build (not yet purchased with an enterprise code-signing certificate), Windows Defender SmartScreen may pop up a blue **"Windows protected your PC"** warning the first time you run the installer:
1. Click **More info**.
2. Click **Run anyway**.

*(Optional — verify your download hash)*: If `SHA256SUMS.txt` was shared alongside the download, you can confirm the file wasn't tampered with by comparing its SHA-256 hash.

### Running `ZeroFrame-Setup-v6.8.0.exe`
1. Double-click **`ZeroFrame-Setup-v6.8.0.exe`**.
2. Click **Next → Install** (installs cleanly under your user account — no admin UAC required!).
3. Leave **Launch ZeroFrame** checked and click **Finish**.

---

## Step 2 — Guided OBS & Optional RTSS Setup (Built Right Into ZeroFrame)

Open **ZeroFrame → Capture** and follow the **Guided OBS & RTSS Setup Wizard** at the top:

1. **Launch / Install OBS Studio:** ZeroFrame detects if OBS is installed; click **`Launch OBS Studio`** (or **`Download OBS Studio`** if you don't have it yet).
2. **Enable OBS WebSocket v5 (30 seconds):** In OBS, open **Tools → WebSocket Server Settings**, check **Enable WebSocket server** (Port `4455`), click **OK**, and click **`Connect OBS`** in ZeroFrame (paste your OBS password inline if you enabled auth).
3. **1-Click Auto GPU Profile & Scenes:** ZeroFrame automatically detects whether you have an **NVIDIA (NVENC)**, **AMD Radeon (AMF)**, or **Intel (QuickSync)** GPU and installs `ZeroFrame-Competitive` + `ZeroFrame-OW2` + `ZeroFrame-Valorant` (**Vanguard-Safe WGC**) + `ZeroFrame-Master` in 1 click!
4. **Optional — RTSS (for Live 1% Low FPS & Drop Autopsy):** You do **not** need RTSS to clip or record! Only install/launch RTSS if you want live hardware FPS & 1% lows on the 2nd-monitor widget (set **Start with Windows: ON**, **Application detection level: Low**, **Show Own Statistics: OFF**).

### Bonus — 1-Click Auto PC FPS Optimizer (Zero LLM · 100% Reversible)
Right below the setup wizard, the **Auto PC FPS Optimizer** checks your PC automatically (GameDVR, Game Mode, Desktop Power Plan, Mouse Acceleration, GPU-matched OBS encoder, competing overlays like Overwolf / NVIDIA Overlay / Discord Clips, and optional OW2/Valorant INI alignment). Click **`1-Click Apply Safe Fixes`** — ZeroFrame backs up your original settings first so **`Undo All`** restores everything in 1 click!

### Staying Up to Date
Click **`Check Updates`** inside the setup card anytime — ZeroFrame checks GitHub Releases, verifies the SHA-256 checksum automatically, and launches the new installer in 1 click.

---

## Step 3 — Play & Clip (Zero FPS Tax)

1. **Close or minimize the ZeroFrame Studio window before queueing** (or click **`Minimize to tray ↘`**).
   - ZeroFrame completely unloads its UI window when minimized to the tray so **0 MB of browser/GPU memory** stays open while you play.
   - The tiny tray icon stays active in the bottom-right Windows system tray.
2. **Pick your game** (`Overwatch 2` or `Valorant (WGC)`) and capture mode in Capture:
   - **Full match:** Automatically detects live matches (skips menus, queue, and Practice Range) and saves clean match recordings into your library.
   - **Replay buffer:** Keeps a rolling 2-minute buffer in RAM and only writes to disk when you press **`F8`**.
3. **Global Hotkeys (work in-game without alt-tabbing):**
   - **`F8`** — Instant Replay Clip (saves the last 2 minutes)
   - **`F9`** — Toggle manual recording ON / OFF
   - **`F10`** — Drop a timestamped highlight bookmark
4. **Optional 2nd-Monitor Widget:**
   - Only appears automatically while a game is running (`Only show while gaming` is ON by default).
   - Choose between **Zero Impact** (shows recording status & clip count only, zero FPS polling/logs), **Live Metrics**, or **Monitor & Store** in **Capture → 2nd-Monitor Widget & Telemetry**.
5. **After your match:**
   - Click the ZeroFrame tray icon to open **Studio**.
   - Browse your matches by map & game, trim clips, mute Discord comms independently (4-track audio!), boost quiet clip audio up to 300%, build a highlight reel, or click **Copy File** to paste an `<10 MB` `.mp4` straight into Discord (`Ctrl+V`).

> **Note on Auto Game Boost:** Off by default on fresh installs so ZeroFrame never touches other apps unless you opt in via **Right-click Tray Icon → Auto Game Boost (Optional Max-FPS)**.

---

## Step 4 (Optional) — Match Found, Phone & Discord Alerts (1 Minute)

Want your phone or Discord to buzz when Overwatch 2 or Valorant finds a match (or if OW2 shows an inactivity warning banner with a live kickout countdown)? Everything is **100% read-only OCR** (zero game/input injection) and lives inside **ZeroFrame → Capture → Match Found & Queue Alerts**:

- **Local Windows Chime:** Works immediately with 1 toggle — plays even if your game is muted while watching a movie!
- **Auto-Focus Game Window (opt-in):** Restores Overwatch 2 / Valorant when alt-tabbed on Match Found.
- **Phone Push via `ntfy.sh` (30 seconds):**
  1. Click the orange **`1-Click Generate Topic`** button inside ZeroFrame.
  2. Install the free **ntfy** app on iOS/Android, tap **`+`**, and paste the private topic name ZeroFrame generated.
  3. Click **`Test ntfy Alert`** to feel your phone buzz!
- **Discord Channel Ping (30 seconds):**
  1. In your Discord server channel, click **⚙ Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL**, paste into ZeroFrame, and click **Save Webhook**.
  2. To make Discord **actually tag & ping you**, type `\@yourname` in Discord (pick yourself & send) — Discord prints `<@123456789...>`. Paste that into ZeroFrame's **Discord Ping** box, click **Save Ping**, and click **Test Webhook**!

---

## Sending a Bug or FPS Report in Discord (1-Click Diagnostics ZIP)

If something feels off, OBS won't connect, or you see an FPS dip, you **never** need to hunt for log files:

- **In Studio:** Open the **Capture** tab and click **`Export Diagnostics ZIP`** on the Preflight card.
- **Or from the Windows System Tray:** Right-click the ZeroFrame icon → **`Export Diagnostics ZIP (Support)`**.

ZeroFrame automatically:
1. Collects app/OBS status, GPU/driver & OS version, controller logs, and FPS logs.
2. **Redacts your Windows username, folder paths, OBS password, and any tokens/webhooks** (`<REDACTED>`).
3. **Never** includes your video clips or audio.
4. Opens Windows Explorer with the `.zip` highlighted — just drag-and-drop it into our Discord channel!

---

## Clean Uninstall

1. Quit ZeroFrame from the system tray (**Right-click ZeroFrame tray icon → Quit ZeroFrame**).
2. Open **Windows Settings → Apps → Installed apps**, find **ZeroFrame**, and click **Uninstall** (or simply delete the folder if you used the Portable ZIP).
3. **Your clips and match library are preserved safely** in `Videos\ZeroFrame` and `%LOCALAPPDATA%\ZeroFrame`. Delete those folders only if you want to remove all saved clips and settings completely.
