# ZeroFrame

A Windows 11 app that records your **Overwatch 2**, **Valorant** and **THE FINALS** matches through OBS Studio, finds the key moments, and lets you review, cut and share them. Your recordings and match list stay on your PC unless you share them.

**[Download the latest version](https://github.com/ghostarun/zeroframe/releases/latest)** · [Setup guide](./FRIENDS-BETA-SETUP.md) · [Changelog](./CHANGELOG.md)

## What it does

- **Records each match by itself**, whole sessions, or only clips you save with `F8`. Game, Discord and microphone go on separate tracks.
- **Finds moments** such as kills, deaths and Plays of the Game after the match, not while you play. Kills, deaths and stats need the game in English.
- **Review:** go through your deaths one by one, note why each happened, and see your patterns.
- **Reel:** one click makes a first highlight reel, which you can change before saving.
- **Share:** under 10 MB for Discord, vertical video, or full quality.
- **FPS:** your FPS with and without recording, and which background apps cost FPS.
- **Squad:** share clips with friends through a hub one of you hosts.

## How it captures

- **Overwatch 2** uses OBS Game Capture, which places a small OBS module (a hook) in the game.
- **Valorant** and **THE FINALS** use Windows Graphics Capture, without a hook.
- Matches are recognised by reading text on the screen, or Valorant's log file. ZeroFrame does not read or change game memory.

ZeroFrame is not made or approved by the makers of these games or of OBS.

## Install

Windows 11 (64-bit) and OBS Studio 30 or newer. If you have no OBS, the add-on on the release page downloads the official one. The installers are not code-signed, so Windows may warn you; compare your file with `SHA256SUMS.txt`. The full steps are in the [setup guide](./FRIENDS-BETA-SETUP.md).

## Build it yourself

You need Windows 11, Node.js 26, the .NET 11 SDK, FFmpeg and, for the installer, Inno Setup 6.

```powershell
# Controller: build and test
cd controller; npm ci; npm run build; npm test

# Studio
cd ..\studio; npm ci; npm run build

# Windows app
cd ..\desktop; dotnet build -c Release

# Installer and portable ZIP, into release\ZeroFrame-Dist
cd ..; .\scripts\build-friends-beta.ps1 -Version 10.3.2
```

| Folder | What is in it |
|---|---|
| `controller/` | Local service on `127.0.0.1:4410`: recording, match detection, library, exports (TypeScript, Node.js, SQLite) |
| `studio/` | The interface (React, Vite) |
| `desktop/` | Windows app: window, tray, widget, shortcuts, FPS reader, installers (C#, WebView2) |
| `profiles/` | OBS profiles and scenes |
| `scripts/` | Text recognition worker, setup and packaging |
| `scanner/`, `bench/` | Optional Python tools for kill feeds and frame times |
| `docs/patches/` | Notes on older versions |

The HTTP interface is described in [API_SPEC.md](./API_SPEC.md). Some older notes describe versions before 10 and may be out of date.

## License

[MIT](./LICENSE). The packages also contain other software, such as Node.js and FFmpeg, under their own licenses; see `THIRD-PARTY-NOTICES.txt` in the package.
