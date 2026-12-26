# ZeroFrame 10.3.2 - Setup guide for friends (Windows 11)

ZeroFrame records your **Overwatch 2**, **Valorant** and **THE FINALS** matches through OBS Studio, finds the kills afterwards, and lets you watch, cut and share them.

You need no coding tools. Everything is inside the installer except OBS Studio.

**Why ZeroFrame?** It records the whole match and finds your kills afterwards, so you need no clip key. Your videos stay on your PC, without an account. And it shows you what recording costs in FPS, measured on your own PC. It was not measured against Medal or Outplayed yet, but you can do that yourself: FPS, Apps, tick them and start the test.

**How it records:** Overwatch 2 uses the Game Capture of OBS. OBS places a small capture module (a hook) in the game for this, as it does for every game recorded this way. Valorant and THE FINALS use Windows Graphics Capture, which records the game window without a hook. ZeroFrame does not read the memory of a game and does not touch anti-cheat services.

---

## 1. Install

You need Windows 11 (64-bit) and OBS Studio 30 or newer.

1. **Start `ZeroFrame-Setup-v10.3.2.exe`.** It is not signed, so Windows may say "Windows protected your PC". Click **More info**, then **Run anyway**. It installs into your user folder and asks for no administrator.
2. **No OBS on your PC?** Start `ZeroFrame-OBS-Addon-33.0.3.exe` as well. It fetches the official OBS (225 MB) into a folder of its own, and ZeroFrame finds it by itself. If you have OBS already, skip this.

An older ZeroFrame is updated. Your recordings, clips and settings stay.

No installer wanted: unzip `ZeroFrame-Portable-v10.3.2-win-x64.zip` anywhere and start `ZeroFrame.exe`.

To check the files, compare their SHA-256 with `SHA256SUMS.txt`.

---

## 2. Set up

Press **Finish setup** at the top of ZeroFrame. You find it again under **Settings, App, Setup guide**.

1. **Connect OBS.** Start OBS from here. If it does not connect, open **Tools, WebSocket Server Settings** in OBS, tick **Enable WebSocket server**, press **Apply**, then **Connect OBS** in ZeroFrame. It reads the password by itself.
2. **Set up OBS.** Adds a profile and scenes for your games, made for your graphics card and screen. Your own OBS profiles stay as they are.
3. **Check this PC** (optional). Shows Windows settings that cost FPS. Your settings are saved first, and **Undo All** puts them back.
4. **Ready to play.** Choose what to record and press **Test recording**. It records 8 seconds and says whether it worked.

| Choice | What is recorded |
|---|---|
| **Every match** (recommended) | Starts and stops by itself with each match |
| **Whole sessions** | One recording from game start to game exit |
| **Only clips** | Nothing until you press `F8`; each clip holds the last 2 minutes |

**FPS on the widget:** press **Allow FPS** on the widget once, say yes to Windows, then sign out of Windows once. No other program is needed.

**Your name:** enter it under **Settings, Clips, Your name in the game**, so your own kills can be told apart.

---

## 3. Play

Close the window and play. ZeroFrame keeps running next to the clock.

| Key | What it does |
|---|---|
| `F8` | Saves a clip, or marks the moment while a match is recorded |
| `Ctrl+F9` | Starts or stops a recording |
| `Ctrl+F10` | Sets a bookmark |

A game does not receive these keys. Change them under **Settings, App**. After an update your old keys stay.

**Other games:** press the recorder button at the top (it shows what ZeroFrame is doing), then **Record any app or screen**. You start and stop it yourself, and it is saved as one recording, not split into matches.

Results are read in 12 languages. Kills, deaths and stats need the game in English.

---

## 4. Watch and share

- **Home** plays good moments of your last matches.
- **Matches** has every match. Open one to see its moments. **K** keeps a clip, **E** opens Share, **?** shows all keys.
- **Review**, inside a match, goes through your deaths one by one. Press `1` to `8` for the reason, and it goes on to the next. **Your patterns** then shows what happens again and again, with every moment to watch.
- **Clips** has everything you kept.
- **Share** makes a file for Discord (up to 10 MB), an upright video, or full quality. Press **Copy**, then `Ctrl+V` in Discord.
- **Reel** makes one video out of several clips, with titles, music and slow motion.
- **FPS** shows what recording costs you, and what else on your PC costs FPS.
- **Squad** lets friends with ZeroFrame watch clips together. One of you starts a squad and sends the invite. The clips stay on the PC of whoever started it.

**Storage:** recordings are large. Set a limit under **Settings, Storage**. Old matches can be made small there instead of deleted.

**Alerts on your phone** when a match is found: **Settings, Alerts**. Keep the address private, because whoever knows it can read your alerts.

---

## If something does not work

- **Nothing is recorded:** press the recorder button at the top. It says what ZeroFrame is waiting for.
- **OBS does not connect:** check that OBS is open and its WebSocket server is on (step 1 of the setup).
- **Overwatch 2 or THE FINALS matches are not found:** add **English (United States)** in Windows under **Time & language, Language & region**. ZeroFrame reads the screen with it.
- **Still stuck:** right-click the ZeroFrame icon next to the clock, choose **Save a support file**, and send it. Passwords, private links and recordings are not in it.

## Remove it

Windows **Settings, Apps, Installed apps, ZeroFrame, Uninstall**. OBS from the add-on is listed there as **OBS for ZeroFrame**.

Your recordings and match list stay in `Videos\ZeroFrame` and `%LOCALAPPDATA%\ZeroFrame`. Delete those folders if you want them gone too.
