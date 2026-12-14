# ZeroFrame — Friends Beta Setup Guide (Windows 11)

Welcome to the **ZeroFrame Friends Beta** (`v6.7.1`) — a lightweight, zero-FPS-tax clipper and clip studio built for **Overwatch 2** and **Valorant**.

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
- **`ZeroFrame-Setup-v6.7.1.exe`** *(Recommended — normal Windows installer with Start Menu & Desktop shortcuts)*, **or**
- **`ZeroFrame-Portable-v6.7.1-win-x64.zip`** *(No install — unzip anywhere and double-click `ZeroFrame.exe`)*

### Note on Windows SmartScreen
Because this is a private Friends Beta build (not yet purchased with an enterprise code-signing certificate), Windows Defender SmartScreen may pop up a blue **"Windows protected your PC"** warning the first time you run the installer:
1. Click **More info**.
2. Click **Run anyway**.

*(Optional — verify your download hash)*: If `SHA256SUMS.txt` was shared alongside the download, you can confirm the file wasn't tampered with by comparing its SHA-256 hash.

### Running `ZeroFrame-Setup-v6.7.1.exe`
1. Double-click **`ZeroFrame-Setup-v6.7.1.exe`**.
2. Click **Next → Install** (installs cleanly under your user account — no admin UAC required!).
3. Leave **Launch ZeroFrame** checked and click **Finish**.

---

## Step 2 — 3-Step OBS Connection (Takes ~30 Seconds)

ZeroFrame talks to your normal **OBS Studio** locally over `127.0.0.1` (your PC only — nothing leaves your machine).

1. **Open OBS Studio.**
2. In OBS's top menu bar, click **Tools → WebSocket Server Settings**.
3. Check **Enable WebSocket server**, leave the port at **`4455`** (uncheck *Enable Authentication* for local-only use, or paste your password in ZeroFrame if you prefer one), and click **OK**.
4. Now switch back to **ZeroFrame** → open the **Capture** tab at the top:
   - Look at the **First-Run Setup Preflight** card.
   - Click the orange **`Install ZeroFrame OBS Scenes`** button (1 click!).
   - This installs the optimized `ZeroFrame-Competitive` NVENC profile plus three ready-to-go scene collections:
     - **`ZeroFrame-OW2`** (Overwatch 2)
     - **`ZeroFrame-Valorant`** (**Vanguard-Safe WGC Window Capture** — zero hooks!)
     - **`ZeroFrame-Master`** (Unified OW2 + Valorant scenes so switching games never reloads OBS)
5. Restart OBS once (or switch **Profile → `ZeroFrame-Competitive`** and **Scene Collection → `ZeroFrame-Master`** in OBS), then click **Reconnect OBS** in ZeroFrame.

When the top-right status pill turns green (**`Ready`**) and the Preflight card says **`Setup Preflight · Ready to Play`**, you are 100% done with setup!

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
