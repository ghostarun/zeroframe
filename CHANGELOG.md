# Changelog — ZeroFrame

All notable changes to **ZeroFrame** (`zeroframe/controller`, `zeroframe/studio`, `zeroframe/scripts`, and OBS capture profiles) are documented in this file.

This project follows [Semantic Versioning](https://semver.org/) (`MAJOR.MINOR.PATCH`) and [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Detailed per-release engineering patch notes live under [`docs/patches/`](./docs/patches/README.md). Native Windows tray/widget changes are tracked in [`desktop-apps/CHANGELOG.md`](../desktop-apps/CHANGELOG.md) under matching `zeroframe-vX.Y.Z` tags.

---

## [Unreleased]

- **v7.0b–d (Planned):** Structured `Library/<Game>/<YYYY>/<MM>/<DD>/` organizer, 7-day `.trash` retention, and opt-in Offline AI Model Pack (RapidOCR ONNX, YOLOX-Nano HUD detectors, Silero VAD + YAMNet calibrated audio classifier).
- **Public Signing & Velopack:** Enterprise Authenticode/Trusted Signing + Velopack delta auto-updates (readiness documented in `docs/patches/v7.1.1-phase3-hardening-and-friends-beta-package.md`).

---

## [10.3.2] — 2026-12-26

### Changed

- In a game, the list of running programs now comes from the ZeroFrame window program instead of the Windows tool tasklist: about 6 ms of processor time instead of 250 ms. When that fails, tasklist is used as before.
- ZeroFrame no longer opens the game every few seconds to see whether it still runs. It looks in that list.

---

## [10.3.1] — 2026-12-26

### Fixed

- A match could stay unread for good (no kills, no deaths, parts not joined) when ZeroFrame restarted while a game was open. Matches lost that way in the last 14 days are read after all.
- Without a picture from the game, ZeroFrame could think its text reader was broken and record a black screen until the game was closed.

---

## [10.3.0] — 2026-12-26

### Added

- **Review**, a new tab in each match. Every death with a picture; one key (1 to 8) says why, and the next one plays. Your own reason and a note are possible too, also for moments that are not a death. Deaths ZeroFrame missed can be added, wrong ones taken out.
- **Your patterns:** the reasons counted over 7 days, 30 days or all matches, and the map and hero where they happen most. One click plays all moments of a reason in a row, out of all matches. In Review, on Home and in the search (Ctrl+K).
- The timeline shows which deaths are reviewed, and your notes.

### Fixed

- Notes and drawings stay at their moment when the start of a recording is cut off or its parts are joined. Before, they stayed behind.
- Notes no longer cover the video all the time, only at their moment and while you draw.

---

## [10.2.0] — 2026-12-26

### Added

- **Reel is a new page.** One click makes a first reel: best of last night, of the week, multikills, Plays of the Game, clips you kept, laughs, deaths, or one game. You watch the whole reel at once, before any file is made, and change it while you watch: length, cut, order, title, your own music, which sound, fades. Each clip can be trimmed, moved, slowed down or shown again in slow motion. Undo with Ctrl+Z. The reel you are working on is still there after a restart.
- **FPS starts with an overview:** your FPS with and without recording, per game, as a picture you can copy, and the one thing to do next.
- **Medal and Outplayed** can be compared on your own PC in FPS, Apps.
- **Squad** shares the moments ZeroFrame found, up to ten at once. Before, you had to look for them in a whole match. In Clips, Share has your squad too while you are in one.
- **Allow FPS** on the widget: on a new PC, Windows asks once before a program may read the FPS.
- **OBS for ZeroFrame**, a small separate installer for PCs without OBS. It fetches the official OBS and keeps it in a folder of its own.

### Changed

- **Home, Matches and Clips are ready before you open them.** After a match, in the queue or after the game, ZeroFrame makes the small pictures of all matches and the moving pictures of the newest ones. Nothing is made while you play. Home only shows matches that are ready, and goes on to the next one by itself.
- **The FPS come from Windows itself.** RivaTuner (RTSS) is no longer needed.
- The setup steps on the FPS page are gone.

### Fixed

- The Windows FPS reader never delivered a number: it compared two different clocks and threw every frame away.
- Home stood still whenever another window had the keyboard, and stayed still when its video was not ready at the first try.
- The pictures along a match took up to 20 seconds, because the whole recording was read for them. They take about one second.
- Opening a match first copied the whole recording. Recordings now play at once.
- A recording without a picture says "Recorded black" instead of showing a black box.
- Pictures that were not ready stayed black boxes. They now show a calm placeholder and come by themselves.

---
## [10.1.0] — 2026-12-25

### Added

- **Archive:** old matches can be made small instead of deleted. The video is encoded again as H.265 (less than half the size on real matches; zipping a recording saves nothing). Tick matches and press Archive, use the menu of a match, or let ZeroFrame do it after 7 to 90 days (off by default).
- Every archived match shows its clips with name and picture, its result, stats and notes, and can be watched or brought back. The pictures stay visible while the drive with the archive is not connected.
- Each match has its own folder with a normal MP4 and `Clips.html`, so it can be read without ZeroFrame. The folder can be on another drive.
- The original is deleted only after the small copy was read from start to end and has every picture and sound track. Archiving waits while a game is open.

- **Home plays the best moment** of the match behind the page, silent and in a loop. It stops while a game is open, while another window is in front, and with Movement off in the Look panel.

### Changed

- The app window has no Windows title bar and no line around it any more. The ZeroFrame header is the top of the window, with its own minimise, maximise and close buttons: drag it to move the window, double-click it to maximise. F11 is full screen.
- The widget has the new look: larger text, three main buttons (Record, Clip, Mark), everything else under More, and a red banner that says what is wrong and what to do.
- Originals that were trimmed or joined are kept for 30 days by default instead of for ever (Settings, Storage).

### Fixed

- ZeroFrame no longer switches the Overwatch capture off and on while the game is still starting, and no longer over and over when the picture is lost. It asks for a restart of the game instead.
- A recording that was deleted or moved outside ZeroFrame no longer counts as used space.

---
## [10.0.0] — 2026-12-25

### Added

- **A new design for the whole app:** Home, Matches, the match screen, Clips, FPS and Settings are new. Charcoal with the moving clip behind it is the default; the other colours are in the Look panel.
- **Your own background picture:** JPG, PNG or WebP, at least 1280 x 720, up to 12 pictures.
- **Clips:** ZeroFrame collects the moments it found in every match. Keep, drop, name, tag and note them, and find them again by word, date, map or hero.
- **Which app costs FPS?** The FPS log now has a row with the CPU and memory of each app every 5 seconds. A guided test of about 15 minutes measures the apps you choose.
- One search over clips, matches and settings (Ctrl K).

### Changed

- On the match screen J and L jump between kills. Shift+J and Shift+L jump 5 seconds.
- Settings has seven groups, and each option has one place.
- Reel and Squad keep their pages, in the new colours.

### Fixed

- **Deleting several matches or recordings at once erased the videos for good.** They now wait 7 days and can be brought back, like a single one.
- Home and Matches count the same wins and losses.
- The FPS text for AI chats showed the FPS lost to recording as a gain.

---

## [9.1.0] — 2026-12-25

### Added

- **New Squad page:** one player with every friend's view beside it, reactions, requests from friends and the matches you played together. A friend joins with one pasted invite.
- Clips recorded as MKV can be shared; ZeroFrame makes an MP4 for that while no game is open.

### Changed

- **Background work waits while you play:** exports, reels, conversions, match analysis, match pictures and update downloads stop or wait for any game, also one ZeroFrame does not know that fills the screen. Only a quick trim you start yourself still runs, because it just copies.
- Searching the clips folder, adding a video and training a screen profile are possible again when the game is closed.
- For 90 seconds after such an unknown program was in front, Studio shows no OBS or webcam preview.
- The widget reads the storage numbers once a minute during a game.
- Removing a friend from the squad ends all open invites. Friends who have not joined yet need a new one.
- Friends who watch or upload while you host and play get only a small part of your line. The rest goes on after the match.
- The FPS log asks RivaTuner first and looks through the running programs once per round.

### Fixed

- "Played together" was always empty, because friends never learned who was in a match.
- Friends' videos did not play in the Squad page.
- The FPS log could show the 60 FPS of OBS instead of the FPS of the game.
- The top bar broke in small windows.
- When ZeroFrame started in the middle of a game, background work could begin before it had seen the game.
- A minimised Studio could stay awake during a game when Windows refused to put it to sleep.
- With more than 1000 clips, older recordings were counted as unknown files.
## [9.0.2] — 2026-12-25

### Added

- **Competitive or quick play:** every match and saved clip in the library shows it, the new "Mode" filter sorts by it and the search finds it. You can correct it in the match editor.
- **Older matches** get it from their own videos while no game is running, as far as the videos show it. What you corrected stays.
- **FPS test** (button on the widget and in the tray menu): saves the recording, closes OBS and only logs the FPS of the game. Click it again, or close the game, and ZeroFrame records again. RivaTuner (RTSS) must run.
- **With and without recording side by side:** the check "Why do my FPS drop?" now labels both parts of the same game and compares them. It goes on when ZeroFrame restarts, and the FPS test starts it by itself.

### Fixed

- **Webcam off means off:** switching it off on the widget or in Studio ends the webcam recording at once, not after the match. Switching it on again brings back the way it was recorded before.
- The Play menu and chat no longer count as the type of a match.
- "FPS lost by recording" in the FPS check was always empty, and the 60 FPS of OBS could count as the FPS of the game.

## [9.0.1] — 2026-12-24

### Fixed

- **A recording you started yourself in OBS stays yours.** ZeroFrame no longer stops, moves, joins, cuts or automatically deletes it: not after a cancelled queue, a restart during the match, a failed start or while quitting.
- **Two matches directly after each other** no longer mix up their recordings when OBS is slow to close the first file.
- **After your own recording ends,** OBS gets the scene for the game again without restarting ZeroFrame.
- **Automatic deletion** (off unless you switch it on) removes the kept originals before it touches a match.
- **Cutting menus off a match** no longer cuts off a mark you accepted or corrected.

---

## [9.0.0] — 2026-12-24

### Recording

- **The right things are recorded.** Menus, the practice range, VALORANT's Range and queueing no longer start a recording. Overwatch 2 recordings can start at the map vote and hero bans.
- **Two matches in a row are two entries.** A match you rejoin after a game crash stays one entry.
- **If OBS stops during a match, the recording starts again,** however often it happens. Only you can end it.
- **If ZeroFrame itself crashes, it comes back** and carries on with the running match.
- **Quitting checks that OBS really stopped.** If it did not, ZeroFrame asks: try again, quit anyway, or cancel.
- **Your own OBS setup comes back** after every game, not only the first: scene, profile and both recording folders, also after a crash. ZeroFrame never stops a recording you started yourself in OBS.
- **Recordings go straight into your clips folder.**
- **OBS started after the game** records with the right scene from the first second.
- **A picture that stands still, a full drive, a hanging game check or a silent VALORANT log** is noticed and said plainly, or repaired.
- **Sleep and clock changes** no longer end or delay a recording.
- **Games of another signed-in Windows user** no longer start anything.
- **Switching "Get ready when a game starts" off and on** works again without a restart.
- **The test recording** no longer says "Recording works" for a black or silent video.
- **THE FINALS:** chat can no longer end a recording. **VALORANT:** you can leave out Deathmatch.
- **If matches cannot be recognised on a PC,** the whole session is recorded instead.

### Match details

- **Map, result, heroes and scoreboard** are read from the video after the match. What cannot be read stays empty.
- **Kills and deaths** are read from the kill feed. Kill cams, menus, hero selection, chat and the scoreboard no longer add false ones. Deaths after the last scoreboard are counted.
- **The final scoreboard** is read more reliably.
- **Your Play of the Game** is no longer cut off and is marked, even when a letter of your name is misread. Names in Korean, Japanese, Cyrillic and similar scripts work.
- **Older matches are read once more** while no game is open. Expect fewer kill and death marks on them: the missing ones were wrong. Marks you made or changed stay.
- **Match pictures** show the fight instead of a menu.
- **Your PC is left alone while you play.** Reading matches waits until the game is closed, except when you ask for it.

### Library and storage

- **Recently deleted:** a match deleted by mistake can be brought back for up to 7 days, unless the drive gets almost full. Chosen recordings in the Library go there too; deleting for good is a second choice.
- **Cleanup removes only what its preview showed.** A file added or changed afterwards stays, and a changed folder needs a new preview.
- **Replaced originals stay as long as you chose.** "For ever" now means for ever.
- **Your 3 newest matches and those from the last 48 hours** are never suggested for deletion.
- **Settings and Library show the same numbers** for protected and removable space.
- **A damaged library file** is noticed before anything is changed, and the last good copy is used. The damaged file is kept.
- **Joined matches** play and show their full length. A split can be undone.
- **A clip that comes back** has its drawings and notes again.

### Clips, reels and exports

- **Shorts are made about seven times faster.** Reels and Discord exports stay under the size limit.
- **Before an export you can read which sound goes out,** including voice chat.
- **Trim ranges are still there** when you come back to a clip, and F5 no longer throws away edits.

### Pages, widget and tray

- **One status everywhere,** in the same plain words. If ZeroFrame stops answering, every page turns grey instead of staying green, and so does the widget.
- **Setup guide** with one clear button per step.
- **No text below 11 px in Studio,** calmer pages, dialogs that say exactly what will be deleted, and "Large" text that is really larger.
- **Shortcuts can be changed,** and every hint shows your own keys. New installs use Ctrl+F9 and Ctrl+F10, because Overwatch 2 uses F9 and F10 itself. Yours stay as they are.

### PC tuning

- **Undo puts back exactly what ZeroFrame changed** in Windows, OBS and game files. Settings you changed later stay.
- **Game settings files are only changed after you agree.**

### Install, update and squad

- **An update never replaces files while a recording runs,** and a failed download says why and keeps your version.
- **If the usual port is taken, ZeroFrame picks a free one.**
- **The squad hub comes back by itself** after a restart and says when friends need a new link. A shared clip can be taken back.

### Known limits

- If OBS does not answer at the moment a game ends, your own scene may not come back by itself.
- Match details need a 16:9 recording and the game in English. There is no footage in other shapes to test with.
- On-screen multikill announcements are not read. Multikills are marked from kills close together.
- Eliminations can be too low when the last scoreboard was opened early in the match.
- If VALORANT stops writing its log in the middle of a match, the recording runs until the game closes, and later matches land in the same entry. No footage is lost.
- Version 9 was tested with recorded footage and a simulated OBS, not in a live match. The installer has not been run.

---

## [8.0.0 – 8.9.3] — December 2026 *(Summary; these versions had no entries here)*

- **8.0.0:** Squad Hub: host or join a private hub, share clips in the Locker Room, review clips together.
- **8.0.1:** Ultra-Light quality preset. Disconnects and crashes are labelled as such and never counted as a loss.
- **8.1.0:** Valorant matches, maps and modes are read from the log file of the game.
- **8.4.0:** Moved recordings are found again, replaced originals go to a recycle folder first, and Discord exports stay under the size limit or say that they cannot.
- **8.5.0:** Spoken feedback for start and end of a recording.
- **8.6.0:** Storage manager with a preview of every cleanup; Valorant agent from the game log.
- **8.7.0:** Overwatch 2 switches to Windows Graphics Capture when the picture stays frozen. Rejoining a Valorant match no longer ends the recording.
- **8.8.0:** Microphone cleanup for exports, webcam as a separate file, and match detection that can learn a changed game screen from screenshots.
- **8.9.0 – 8.9.3:** Library page, webcam overlay in exports, camera stays off when it is not used, and repairs for frozen Overwatch 2 captures.

---

## [7.6.0] — 2026-12-16 *(Release Candidate Branch `release/7.6.0` — Promotion Gate Hardening)*

**Audit basis:** Opus High `$critic` Promotion Gate Audit ([CRITIC-REVIEW-OPUS-HIGH-CANARY-PROMOTION-GATE.md]) · **Matching desktop host:** `desktop-apps` `release/7.6.0` (`ZeroFrameDesktop 7.6.0`)

### Fixed & Hardened (Opus High Promotion Gate P0–P3)
- **Clean Release Hygiene & Version Sync (`package.json`, `build-friends-beta.ps1`, `README.md`, `app.ts`, `labDb.ts`):**
  - Cut clean `release/7.6.0` branch synced to **`7.6.0`** across all manifests, installer scripts, and docs (`README.md`, `controller/package.json`, `studio/package.json`, `scripts/build-friends-beta.ps1`).
  - Stripped all ungraduated experimental modules (`sonar.ts`, `commsBrain.ts`, `routesCommsLedger.ts`, `reviewRoom.ts`) and the stubbed `aiAudioPack.ts` inspection shell (eliminating the sync 20 MB per-GET file hash stall and 9 ungraduated SQLite tables).
  - Replaced unversioned Lab table init with monotonic `PRAGMA user_version = 760` additive schema creation covering strictly the 5 graduated features (`lab_death_reels`, `lab_match_reels`, `lab_war_room_snapshots`, `lab_coach_annotations`, `lab_coach_tags`), and removed `branch: 'exp/hallucination'` from `/api/lab/manifest`.
- **Real Runtime Performance Fixes (`App.tsx`):**
  - Eliminated the 8-request SSE refresh storm by splitting `refreshSystem` into a 2-call fast path (`getStatus` + `getSettings`) for SSE events with single-flight coalescing + 750 ms trailing debounce, reserving heavy preflight/optimizer audits for initial boot, explicit refresh, or >60 s staleness.
  - Throttled `onTimeUpdate` React state commits during video playback to `≤ 5 Hz` (`200 ms`) while keeping `I→O` loop and audition end-checks frame-accurate.
- **Honest UX & Bug Fixes (`GameHubPanel.tsx`, `CaptureGuardView.tsx`, `StreamExtensionPanel.tsx`, `GuidedSetupAndOptimizer.tsx`, `studio.css`):**
  - Removed the fake `localStorage`-only FPS Guard schedule dropdown (now honestly labeled on-demand idle check).
  - Fixed `GameHubPanel` to isolate unknown games into an `'other'` bucket (never polluting Overwatch 2 FPS averages), sync selected hub with `activeGame`, exclude null/zero FPS from averages, fetch 60 FPS sessions, and display ONLY verified native `widgetTroubleshootResult` feedback from `ZeroFrame.exe`.
  - Fixed `CaptureGuardView` capture-mode split-brain (all 3 modes — `Continuous`, `Auto Match`, `Replay (F8)` — now visible in Capture), replaced static `"Anti-Cheat Safe · WGC"` badge with the real backend `captureMethod`, removed duplicate 2nd-monitor switches from Settings → Storage, fixed Wayfinder re-opening the same Settings tab via `settingsTabNonce`, surfaced Stream toggle errors, and hid `F8/F9/F10` shortcut hints in Canary.
  - Hardened `StreamExtensionPanel` with `/api/stream/events` live SSE sync, `try/catch` error banners on all actions, fresh-state score increments, and honest `"Overlay Screen & Score"` labeling.
  - Fixed Text Size scaling (`zoom` in WebView2 so all labels scale cleanly) and replaced flat-background `backdrop-filter` blur with honest zero-blur `Flat / Tinted / Elevated` card surface contrast.
- **Studio Smoke & Honesty Test Suite (`studio/scripts/smoke-test.mjs`):** Added 5 Vite SSR component smoke tests (`npm test`) verifying GameHub bucketing, fake-schedule removal, unconfigured alert honesty, 3-mode capture badges, Wayfinder directory tabs, and Stream mount safety.

---

## [7.6.0-canary.5] — 2026-12-16 *(Canary Branch `exp/hallucination` — Beginner Stream Console, Game Hubs, Studio Performance Budget & UI Overhaul)*

**Matching desktop host:** `desktop-apps` `exp/hallucination` (`ZeroFrameDesktop 7.6.0-canary.5`)

### Added & Improved
- **Beginner-Friendly Stream Tab Full Rework (`stream/StreamExtensionPanel.tsx`):** Rebuilt into a clear 3-step sequential streamer console (`1. Add Overlay to OBS → 2. Switch Scenes & Live Score → 3. Phone Remote`), interactive live mini-preview of the transparent overlay with 4 themes, collapsible 60-second Twitch/YouTube guide, `+1 Win` / `+1 Loss` score buttons, and collapsible Security & Pairing controls.
- **Game Hubs + Per-Game Match FPS History + Promoted FPS Guard (`components/GameHubPanel.tsx`, `CaptureGuardView.tsx`, `SetupWayfinderModal.tsx`):**
  - Unified **Overwatch 2**, **Valorant**, and **THE FINALS** into bespoke visual Game Hub cards with original vector crests, auto-detection status, anti-cheat capture badges, and **per-game match FPS history logs** (Avg FPS, 1% Low, Render Lag, Delta/Duration filtered per game).
  - Promoted **FPS Guard** out of the bottom fold with user-configurable idle maintenance schedules (`Before Ranked`, `Daily`, `Weekly`, `Manual`) and integrated an FPS Guard check directly into Step 3 of the Setup Wayfinder.
  - Added **2nd-Monitor Widget Self-Troubleshooter** (`Test Spawn Now`, `Snap to 2nd Monitor`, `Snap to Primary`, `Reset Defaults`, `Windows Displays` deep-link).
- **Sequential Visual Onboarding & OS Deep-Links (`GuidedSetupAndOptimizer.tsx`, `CaptureGuardView.tsx`):** Added colored numbered `1 → 2 → 3 → 4` progress rail with bright next-step CTAs, Windows 10/11 OS detection, direct `ms-settings:` links (`Game Mode`, `GPU Scheduling`, `Sound & Mic`, `Power Plan`, `Startup Apps`, `Display`), and deduplicated redundant controls across the 4 Settings tabs.
- **Honest `ntfy.sh` & Discord Alerts + Stop Persistent Startup Prompt (`SessionAlertsPrompt.tsx`, `CaptureGuardView.tsx`, `App.tsx`):** Unconfigured channels now clearly show `Not Configured` / `Set Up →` (never `ON`), added a 60-second step-by-step setup guide, and added a persistent **"Don't show automatically when ZeroFrame opens"** option (plus automatic suppression when no channels are configured).
- **UI Polish, Appearance Popover & Browseable Master Directory (`studio.css`, `App.tsx`, `WayfinderPalette.tsx`):**
  - Renamed `Reel Builder` → **`Clip Studio`**.
  - Added **Appearance Popover** with 6 Color Profiles (including new `Cyber Mint` & `Cobalt High-Contrast`), 3 Text Size readability presets (`Compact` / `Standard` / `Large`), and 3 Surface Transparency modes (`Solid` / `Subtle` / `Glass`), plus brighter primary CTAs and non-wrapping top-bar pills.
  - Upgraded Feature Finder (`Ctrl+K`) into a **Browseable Master Directory** with clickable category filter tabs and live counts.
- **App Speed Optimization + Automated Performance Budget Gate (`App.tsx`, `scripts/bench-build.mjs`, `package.json`):**
  - Converted 5 heavy views (`CaptureGuardView`, `ReelBuilderView`, `MatchReelsModal`, `SetupWayfinderModal`, `WeeklyRecapModal`) to `React.lazy` chunks and deferred mounting off-screen tabs.
  - Slashed initial `App.js` bundle by **47%** (`337 KB` → **`177.6 KB` raw / `49.3 KB` gzip**) and enforced hard bundle & lazy-chunk budgets via `npm run bench:perf`.
- **Verification:** `studio` `npm run bench:perf` PASS (`177.6 KB` raw / `49.3 KB` gzip, CSS `39.2 KB`, all 5 lazy chunks verified), `controller` **132/132** tests PASS, `eval:detectors` 4/4 PASS, `ZeroFrameDesktop` Release build 0 errors.

---

## [7.6.0-canary.4] — 2026-12-16 *(Canary Branch `exp/hallucination` — Dual-Engine Audio v2, Kill Precision & Unified Match Reels Studio)*

**Audit basis:** Opus High `$critic` audit (`CRITIC-REVIEW-OPUS-HIGH-DUAL-AUDIO-MATCH-REELS.md`) · **Matching desktop host:** `desktop-apps` `exp/hallucination` (`ZeroFrameDesktop 7.6.0-canary.4`)

### Added & Fixed (Phase 0 + Phase 1 + Phase 2 Foundation)
- **Live Vocal Timestamp & Non-Destructive Marker Plumbing (`context.ts`, `routes/capture.ts`, `audioEmotionScanner.ts`, `markerTrust.ts`):**
  - Fixed P0-1: In `full_match` / `session_continuous` modes, `/api/capture/hype-event` now bypasses `HypeCoordinator`'s 8s aftermath timer and 8s cooldown, stamping `occurred_at = eventStartUtc` immediately with full acoustic metadata + live OBS `InputVolumeMeters` Track 3 Discord correlation (`obsBackend.ts`, `resilientBackend.ts`) and 2s burst deduplication.
  - Fixed P0-2: `AudioEmotionScannerService.scanClipAudio()` now scopes rescan deletions strictly to its own unaccepted `offline_dsp_v2` rows—never deleting `live_dsp_v2` or `review_state === 'accepted'` markers—and reconciles matching live markers within `±3s` in-place.
  - Added pure `markerProvenance(marker)` helper in `markerTrust.ts` alongside strict `isTrustedMarker()` enforcement, abortable `spawnLowPriority` audio decoding, and real error surfacing in `analysisScheduler.ts`.
- **Speech-Anchor Audio DSP v2 + Dual-Track Synergy (`audioEmotionScanner.ts`, `tools/evalDetectors.ts`, `test/fixtures/detector-eval-v1.json`):**
  - Fixed P0-3 talk-as-laugh saturation: Added 95–3800 Hz Butterworth vocal bandpass, 40 ms normalized pitch/voicing autocorrelation, active voiced speech-level anchoring (fixing gated-mic floor collapse), voicing-intermittency laugh discrimination, and Mic × Discord `Squad Laugh` / `Squad Hype` correlation + gameplay `Rage Death` / `Clutch Hype` cross-tagging.
  - Added deterministic evaluation harness `npm run eval:detectors` (4/4 ground-truth suites passing at `P=1.00, R=1.00, F1=1.00, MAE=0.17s` + real-clip probe mode reducing a 31m THE FINALS recording from 51 noisy hits to 9 Mic / 17 Discord excursions).
- **Kill-Precision Pass & Signal Truth (`nodeEventScanner.ts` -> `node_event_v2`):**
  - Fixed P0-4: Added symmetric same-frame / `±1.4s` kill↔death flash co-fire suppression, demoted THE FINALS Cashout/Team Wipe banners to `objective_banner` (zero reel weight) with proper `the_finals_event_scan` source, preserved per-kill `killTimestamps[]` inside multikills, scaled confidence continuously by signal margin, and added bounded `±1.8s` @ 5 fps fine-pass refinement on coarse keyframe hits.
- **Unified `Match Reels` Studio & All 4 FFmpeg Fixes (`lab/matchReels.ts`, `lab/routesAudioDeath.ts`, `MatchReelsModal.tsx`, `PrecisionTimeline.tsx`, `App.tsx`):**
  - Generalized Death Reel into unified **`Match Reels`** (`Kills`, `Hype`, `Laughs`, `Rage`, `Deaths`, `All/Mix`) showing only non-empty tabs with counts, one shared Mix preview player (`/api/clips/:id/stream`), strict `markerTrust` unverified badges with 1-click **Accept**, privacy-first **`Game + Mic` default** (opt-in Track 3 Discord with `"Includes friends' voices"` banner), and `Clip Reaction` replacing `Comedy Trim` (`Laugh -10/+3`, `Hype -6/+4`, `Rage -7/+2`).
  - Built all 4 Opus High FFmpeg fixes into `buildMatchReelFfmpegArgs`: `alimiter=limit=-1.5dB:level=disabled`, exact-duration per-card `afade` (zero `acrossfade` drift), source-resolution per-card `9:16 +HUD` crop before concat, two-pass `loudnorm` (`linear=true`), and strict `60s` cap on `Discord <10 MB`.
- **Zero-CUDA Optional AI Pack Manager (`services/aiAudioPack.ts`):**
  - Added on-demand `sherpa-onnx` CPU INT8 pack inspection & cleanup (`/api/lab/ai-audio/status`, `DELETE /api/lab/ai-audio/pack`) isolated inside `%LOCALAPPDATA%\ZeroFrame[-Canary]\ai-runtime\` with honest runtime+model sizing (`34 MB`, `requiresCuda: false`, zero bloat in base installer).
- **Verification:** **132/132** controller unit tests passing (including 4 new P0–P2 regression suites in `test/dual-audio-match-reels.test.ts`), `npm run eval:detectors` 4/4 green, Studio `tsc --noEmit && vite build` clean.

---

## [7.6.0-canary.3] — 2026-12-16 *(Canary Branch `exp/hallucination` — Opus High Critic Fix Wave + Wayfinder Implicit UI Architecture)*

**Audit basis:** Opus High `$critic` live audit (`CRITIC-REVIEW-OPUS-HIGH-CANARY-NATIVE-V760.md`) · **Matching desktop host:** `desktop-apps` `exp/hallucination` (`ZeroFrameDesktop 7.6.0-canary.3`)

### Fixed & Added (P0/P1 Critic Lockdown, Data Honesty, Measured HUD Crops & Wayfinder Architecture)
- **Complete Canary Read-Only Lockdown (`index.ts`, `mediaProbe.ts`, `routes/capture.ts`, `routes/media.ts`, `routes/system.ts`):**
  - Canary no longer auto-starts OBS or modifies live OBS outputs on startup (`!isLibraryReadOnly()`).
  - Blocked all mutating capture, replay save, import, OBS profile, launch-OBS, and PC/game config optimizer routes with HTTP `403` (`canary_read_only`), and guarded `trimReplayStreamCopy()` so Canary can never trim or unlink source files in any VOD root (including `C:\Users\...\Videos\ZeroFrame` outside `clipsDir`).
- **Opaque Theme Surfaces & Implicit Wayfinder UI Architecture (`studio.css`, `WayfinderPalette.tsx`, `App.tsx`, `MatchSidebar.tsx`):**
  - Defined `--surface-1`, `--surface-2`, `--border`, and `--amber` across all 4 OLED/Astra themes so Tilt popover, Death Reel modal, Weekly Recap modal, and Export Preview render opaque and crisp over video.
  - Added the always-accessible **`Find feature… (Ctrl+K)`** Wayfinder directory in the top bar: plain-English grouped feature map showing every capability's exact spatial home (`Sessions › Player Bar`, `Sessions › Export Footer`, `Settings › Alerts`, etc.) with 1-click navigation so nothing is hidden.
  - Made Export Footer metadata/hints preset-accurate (`1080×1920 · 9:16 Vertical (+HUD)` / `Ready for YouTube Shorts, TikTok & Reels` for Shorts) and updated Canary delete prompts to honestly clarify that real VOD files on disk are untouched.
- **Death Reel Accuracy, Bounded Thumbnails & Read-Only Preview (`deathCourt.ts`, `routesAudioDeath.ts`, `routes/media.ts`, `DeathReelModal.tsx`):**
  - Added a 3-slot bounded concurrency thumbnail queue using bundled `resolveFfmpegBinary()`, `-skip_frame nokey` fast seek, and guaranteed `.tmp.jpg` cleanup.
  - Added `previewOnly: true` on modal open (0 orphan `planned` DB rows), 15s automated kill-cam/respawn echo deduplication, same-second THE FINALS kill/death OCR ambiguity filtering, true full-match death numbering & `sinceLastDeathSec` computed before subset truncation, exact render-count button text, collapsible existing-reel player, and an honest unverified-candidates notice.
- **Weekly Recap Honesty & Shared `isTrustedMarker` (`squadWrapped.ts`, `WeeklyRecapModal.tsx`, `db.ts`, `labDb.ts`):**
  - Wired `isTrustedMarker` into `db.ts` summary counts, `deathCourt.ts`, and `squadWrapped.ts`, and added an idempotent `labDb.ts` migration demoting legacy `lab_sonar` `kind='kill'` rows to `bookmark`.
  - Stopped summing inflated multikill `N` counts, excluded short replay-only fragments from match counts, surfaced `labeledMatches` of `totalMatches`, and hid unverified per-match kill/death leaderboard cards (`countsVerified: false`) until scoreboard-backed.
- **Pixel-Measured `Shorts 9:16 +HUD` Crops (`exporter.ts`):**
  - Re-measured OW2 & THE FINALS killfeed + HUD crop rects directly from real VOD frames (excluding the top-right RTSS FPS strip, capturing all 6 OW2 killfeed rows + hero portrait/HP bar, capturing full THE FINALS squad HUD without slicing subtitles, and adding crisp 3px dark framing).
- **Telestrator Polish (`PlayerTelestrator.tsx`):**
  - Added instant optimistic stroke rendering (`<16ms`), aspect-correct SVG viewBox (`1000 × 563` with `non-scaling-stroke` so circles are true circles and arrows never skew), and HUD-safe positioning (Draw toolbar at bottom-center, Coach Tag chips at top-left).
- **Real-Library Golden Tests (`controller/test/canary-inculcation.test.ts`):**
  - Replaced invented-label fixtures with real `THE FINALS Eliminated` / `OW2` markers, 15s kill-cam merge, 8× `403` lockdown routes, external VOD root `trimReplayStreamCopy` refusal, and `isTrustedMarker` sidebar exclusion (**128/128** tests passing).

---

## [7.6.0-canary.2] — 2026-12-16 *(Canary Branch `exp/hallucination` — Native Inculcation & Read-Only Library Isolation)*

**Audit & plan basis:** Live Opus Max `$critic` audit + 2-Model Council (`Neon Medium` + `Opus Medium`) Native Canary Inculcation Plan · **Matching desktop host:** `desktop-apps` `exp/hallucination` (`ZeroFrameDesktop 7.6.0-canary.2`)

### Added & Changed (5 Graduated Native Features — Zero Quarantined `Lab` Tab)
- **Canary Read-Only Library Isolation (`paths.ts`, `quota.ts`, `media.ts`, `exporter.ts`, `montage.ts`, `thumbnailer.ts`, `system.ts`, `scripts/build-canary.ps1`):**
  - Added side-by-side local Canary builder (`%LOCALAPPDATA%\Programs\ZeroFrame-Canary`, port `4412`) leaving `v7.5.0-stable` untouched.
  - Enforced strict read-only protection over the shared VOD library (`ZEROFRAME_CHANNEL=canary`, `ZEROFRAME_OUTPUT_ROOT`, `ZEROFRAME_CACHE_ROOT`): all Canary exports, Death Reels, backups, thumbnails, proxies, and death strips write exclusively under `%LOCALAPPDATA%\ZeroFrame-Canary\{exports,cache}`, quota purges are no-ops, and delete routes never unlink VODs on disk (`libraryReadOnly: true` exposed in `/api/health` and displayed as a **`Canary · Read-Only`** header pill).
- **Core Export `Shorts 9:16 +HUD`, Inline Preview & Comedy `<10 MB` Trim (`exporter.ts`, `routes/exports.ts`, `App.tsx`, `PrecisionTimeline.tsx`):**
  - Integrated a 3-way split `1080×1920` HUD remix filtergraph (center gameplay + top-right killfeed + per-game bottom HUD crop for OW2, Valorant, and THE FINALS) directly into core `shorts_9x16` exports with a **`+HUD ON/OFF`** toggle in the Export Footer.
  - Added an inline **Preview** modal (`/api/exports/:id/stream`) after export completion and a 1-click **`Trim <10 MB`** action on laugh/rage timeline markers.
- **Honest Death Reel Picker Inside Match Sidebar (`deathCourt.ts`, `routesAudioDeath.ts`, `DeathReelModal.tsx`, `MatchSidebar.tsx`):**
  - Added **`Death Reel`** directly inside the Focused Match quick-bar with a checkbox picker modal, per-death thumbnails, non-gameplay death filtering (practice range / queue / hero ban / pre-round-start under a `"Show N filtered"` override), killer-name parsing, zero filler diagnosis lines, `Allow >90s` opt-in, async `202` idle-priority rendering with live **Cancel**, inline `<video>` playback, and 1-click Windows clipboard file copy.
- **Native Fitted Player Telestrator & Header Tilt Stop-Loss Chip (`PlayerTelestrator.tsx`, `TiltChip.tsx`, `coachDesk.ts`, `warRoom.ts`, `ErrorBoundary.tsx`):**
  - Embedded an SVG Telestrator (`Draw` button / `D` shortcut) pixel-locked to `<video>`'s exact letterboxed content rect with pen/arrow/circle tools, 4 colors, undo/clear, and 1-click Coach Tags synced to the playhead (synchronous pointer capture permanently resolves the P0 black-screen crash).
  - Added a top-header **Tilt Stop-Loss** chip auto-resolved to the active or most-recently-played game (hidden when `CALM`, amber on `CAUTION`, crimson on `STOP_QUEUEING` with per-game breakdown popover).
  - Wrapped the app root, tabs, player overlay, and modals in React `<ErrorBoundary>` recovery surfaces.
- **Honest Local Weekly Recap Modal (`squadWrapped.ts`, `routesFactorySquad.ts`, `WeeklyRecapModal.tsx`, `MatchSidebar.tsx`):**
  - Added **`Recap`** in the Sessions header (`7 Days` / `30 Days`), fixed overlapping `kill` + `multikill` 4s cluster double-counting, hid empty cards (no `"—"` fillers), kept catchphrases strictly mic-only, and added opt-in Discord webhook posting.
- **Mock Removal & Preview Quarantine (`app.ts`, `lab/*`, `PrecisionTimeline.tsx`):**
  - Deleted the quarantined `Lab (12)` tab (`studio/src/lab/`) and 5 mock/duplicate backend modules (`clipFactory`, `crosshairTruth`, `mapRoom`, `squadSync`, `teamfightLedger`).
  - Gated `Sonar`, `Comms Brain`, and `Review Room` behind `ZEROFRAME_EXPERIMENTAL_PREVIEW=1` (`404` by default), remapped Sonar chimes strictly to `bookmark`, and hid unaccepted `lab_sonar` pins on the timeline.
  - Added automated Canary isolation & W0–W4 contract suite (`controller/test/canary-inculcation.test.ts`; **128/128** tests passing).

---

## [7.5.0] — 2026-12-16 *(Core Gate — Local Release Candidate, Tagged `v7.5.0-stable`)*

**Audit basis:** Opus High `$critic` Core Gate overhaul · **Git tag:** `v7.5.0-stable`

### Added & Fixed (Core Gate — Reliability, Honesty & Zero-Python Accuracy)
- **Opt-Out In-Game Capture Feedback Chimes & Tray Notifications (`settings`, `CaptureGuardView.tsx`, `ZeroFrameDesktop`):**
  - Added `captureFeedbackChimes` and `captureFeedbackToasts` settings so recording start/stop, replay saves, and capture warnings provide subtle audible/tray confirmation with instant opt-out.
- **Continuous Session Recording (`session_continuous`) + Offline Whole-VOD Match-Span Indexer (`idx-3`):**
  - Added `session_continuous` capture mode (`CaptureGuardView.tsx`, `routes/capture.ts`, `context.ts`, `obsBackend.ts`) that records cleanly from game launch to exit without brittle live OCR start/stop interruptions.
  - Upgraded offline Match Indexer (`vodTailScanner.ts`) to **`idx-3`** with a fast `-skip_frame nokey` whole-VOD keyframe sweep + `discoverMatchSpansFromTimeline()`, excluding Practice Range (`STANDARD BOT`, `TANK BOT`, `TRAINING BOT`) and menus, recovering map/mode/outcome anywhere in long recordings (including 2+ minutes before EOF), and writing non-destructive `match_spans` trims without false defeats.
  - Fixed live Practice Range exclusions and THE FINALS placement/defeat regexes (`matchDetector.ts`).
- **Python-Free Deduplicated Event Scanner (`nodeEventScanner.ts`, `scannerBridge.ts`, `analysisScheduler.ts`):**
  - Added native Node + bundled FFmpeg rising-edge event scanner for **Overwatch 2**, **Valorant**, AND **THE FINALS** (works identically on friend PCs with zero Python installed — no `SKIPPED_NO_PYTHON`).
  - Added strict temporal non-max suppression (`deduplicateEventCandidates`: `>= 8.5s` death cooldown, `>= 5.5s` kill cooldown, multikill collapse) eliminating multi-hit duplicate death bursts; reconciled `analysis_jobs.markers_added` directly against actual SQLite marker deltas.
- **Data Integrity, Duplicate Guard & Offset Repair (`db.ts`, `routes/media.ts`, `obsBackend.ts`, `context.ts`, `quota.ts`):**
  - Added startup deduplication + `UNIQUE INDEX idx_clips_file_path_unique ON clips(file_path COLLATE NOCASE)` + idempotent `createClip` path merge + `POST /api/matches/repair`.
  - Excluded active OBS output paths and recently modified (`< 10s`) files from `/clips/scan-folder` to prevent mid-recording double imports.
  - Replaced hardcoded `300s` placeholder duration with real elapsed recording time and automatic `recomputeMatchOffsets()` on probe/startup (fixing bogus `905.3s` single-clip offsets).
  - Added structured `[ZeroFrame][*]` lifecycle logging and transparent storage breakdown (`clipsBytes`, `cacheBytes`, `orphanFilesCount`, `orphanFilesBytes`).
- **Honest FPS Measurement, PresentMon A/B Auditor & 12 GB VRAM Fix (`fpsGuard.ts`, `presentMonSidecar.ts`, `fpsOptimizer.ts`, `routes/system.ts`):**
  - Removed idle-desktop `"A+ Minimal FPS Cost"` grading (returns honest `Not Measured (Idle)` when no game is active) and removed fabricated `318.4 FPS` PresentMon mock telemetry when PresentMon is absent.
  - Replaced `--stop_existing_session` with isolated `--session_name ZeroFrame_PM_<pid>` and added real alternating `POST /api/benchmarks/ab-audit` (Rec OFF vs Rec ON with mean, P99, 1% low, and 95% CI).
  - Fixed 32-bit `Win32_VideoController.AdapterRAM` 4 GB overflow via 64-bit registry `HardwareInformation.qwMemorySize` + `nvidia-smi` fallback, filtered virtual display adapters (Parsec/Basic Display), and trimmed CPU/power-plan labels.
- **OBS Ownership Safety, LAN SRT Restore & Friend-PC Setup Hardening (`obsBackend.ts`, `routes/system.ts`, `index.ts`, `lanDeckServer.ts`, `diagnostics.ts`, `build-friends-beta.ps1`):**
  - Guarded `enterIdleStandby()` so ZeroFrame NEVER stops a user's pre-existing manual OBS recording or replay buffer.
  - Snapshotted `GetStreamServiceSettings` before `lan_srt` override and automatically restored original Twitch/YouTube stream settings on `stopStream()`, `StreamStateChanged`, and `disconnect()`.
  - Auto-configured OBS WebSocket v5 (`config.json`, port `4455`) during `install-obs-profile` when OBS is closed (and flagged `restartRequired` if OBS is running), tracked `winget` OBS install status (`GET /api/system/install-obs/status`), and added connection retries to `autoStartObs`.
  - Hardened `LanDeckServer`: rejected missing/empty `Host` headers, added `/pair` + `HttpOnly; SameSite=Strict` session cookie, and stripped `?token=` from browser URL history via `history.replaceState`.
  - Scrubbed false `"WGC-only for OW2"` and `"zero-FPS-tax"` claims across `diagnostics.ts`, `FRIENDS-BETA-SETUP.md`, `README.md`, and `SetupWayfinderModal.tsx`; updated `THIRD-PARTY-NOTICES.txt` to accurate **GNU GPLv3** for FFmpeg and added shared-DLL FFmpeg support to `build-friends-beta.ps1`.

---

## [7.4.2] — 2026-12-16

**Patch log:** [`docs/patches/v7.4.2-optimizer-fixes-and-header-ux.md`](./docs/patches/v7.4.2-optimizer-fixes-and-header-ux.md) · **Git tags:** `zeroframe` `v7.4.2` / `desktop-apps` `zeroframe-v7.4.2`

### Fixed & Improved (Friend PC Beta Hotfix + Discoverability UX)
- **Fixed 1-Click Auto PC FPS Optimizer (`fpsOptimizer.ts`, `GuidedSetupAndOptimizer.tsx`):**
  - Replaced unsafe PowerShell `New-Item -Force` registry writes with atomic `reg.exe add` (prevents `Access Denied` / key-tree wipe on `HKCU\System\GameConfigStore`) and added Windows 11 `HistoricalCaptureEnabled` detection/disable.
  - Isolated every optimization in its own `try/catch` (`applied[]` + `failed[]`) with Modern Standby `powercfg /duplicatescheme` fallback, read-only INI handling, and OBS profile template seeding.
  - Defaulted `includeGameInis` to `true` (so detected OW2 HDR / Reduce Buffering & Valorant INI fixes apply on 1-click with `.zeroframe.bak` backup), added per-item **Fix** buttons, and added an inline result/error banner.
- **Clean 5-Tab Studio Layout, Quick Setup Wayfinder & OBS Lifecycle Controls (`App.tsx`, `SetupWayfinderModal.tsx`, `CaptureGuardView.tsx`, `GuidedSetupAndOptimizer.tsx`, `routes/system.ts`, `index.ts`):**
  - Split the crowded Capture tab into clean top-level tabs: **`Sessions`** · **`Reel Builder`** · **`Capture`** (clean Ready-to-Play console only) · **`Stream`** (dedicated top-level ZeroFrame Stream tab with `ON`/`OFF` badge, still 0% overhead when OFF) · **`Settings`** (`OBS & Setup` | `Alerts · ntfy & Discord` | `PC Optimizer` | `Storage, Audio & Support`).
  - Added **1-Click Install OBS** (`POST /api/system/install-obs` via `winget` with official download fallback), **Launch OBS** (visible window with `--disable-shutdown-check`), and **Auto-Start OBS with ZeroFrame** (`autoStartObs` setting — launches OBS minimized to tray automatically on startup).
  - Added an interactive 4-step **Quick Setup Wayfinder** (`1. Connect OBS` → `2. Game Profile` → `3. PC FPS Fix` → `4. Extras & Go`) that auto-opens once on incomplete first run, auto-detects OBS live every 2.5s while open, and stays 1 click away via **`Setup Guide`** in the header.
  - Added clickable **ntfy iOS / Android / Web** + **Discord Webhook & User ID guide links** and concise 30s/45s setup cards inside **Settings → Alerts** and **Wayfinder Step 4**.
  - Added a clickable **`v7.4.2`** version badge next to the **ZeroFrame** logo in the top bar.
- **Fixed QHD / 4K / Ultrawide OBS Zoom-Crop & Source Lock (`profiles/scenes/*.json`, `routes/system.ts`, `obsBackend.ts`, `diagnostics.ts`, `CaptureGuardView.tsx`):**
  - Unlocked all video capture sources (`locked: false`) and enabled `OBS_BOUNDS_SCALE_INNER` (`bounds_type: 2`) on OW2/Valorant/THE FINALS scene templates.
  - Added DPI-aware physical display resolution detection so `install-obs-profile` stamps the user's native `BaseCX×BaseCY` (e.g. `2560×1440`) and matching scene bounds automatically.
  - Added live `autoFitGameCaptureItems()` on OBS scene switch, profile install, and resolution changes (auto-unlocks & fits even previously installed `v7.4.1` scenes without restarting OBS), added **`1440p (QHD)`** to Studio's resolution dropdowns, and stopped quality-preset changes from clobbering AMD/Intel `recordEncoder.json`.

- **Fixed Empty Filmstrip on Long VODs & While Gaming (`thumbnailer.ts`, `PrecisionTimeline.tsx`, `App.tsx`):**
  - Added `-skip_frame nokey` keyframe-only decode for `>=30s` VODs in `buildFilmstripFfmpegArgs()` (~120× faster: ~1s instead of 45s timeout on 20–30 min 1080p60 HEVC clips).
  - Added clear status pill inside the timeline when thumbnails are paused for an active game, auto-reloads filmstrip + waveform the moment the game exits, and fixed `Loop I→O` transport button text wrapping.

---

## [7.4.1] — 2026-12-15

**Patch log:** [`docs/patches/v7.4.1-utf8-ocr-and-upgrade-hotfix.md`](./docs/patches/v7.4.1-utf8-ocr-and-upgrade-hotfix.md) · **Git tags:** `zeroframe` `v7.4.1` / `desktop-apps` `zeroframe-v7.4.1`

### Fixed (Pre-Release P0 Hotfix)
- **UTF-8 OCR Stdout Fix (`ow2-ocr-worker.ps1`, `vodTailScanner.ts`, `matchDetector.ts`):** Forced UTF-8 stdio + control-char stripping so PowerShell 5.1 CP437 never turns Unicode bullets (`•`) on OW2/THE FINALS end screens into `0x07` (BEL) and silently drops end-of-match frames.
- **Match Indexer Accuracy & Observability (`vodTailScanner.ts`, `matchLibrary.ts`, `analysisScheduler.ts`):** Decoupled `MATCH_INDEXER_VERSION = 'idx-2'` from app SemVer, refused stamping `analysis_version` on `0`-frame or `>20%` parse-error runs, skipped trailing black frames before tail OCR, added OW2 top-right `|` TAB header map parsing (`ESCORT - COMPETITIVE | DORADO`), THE FINALS fuzzy italic placement matching (`Second Place`), strong final-banner priority over `ELIMINATED`, and `controller.log` MatchIndexer telemetry.

---

## [7.4.0] — 2026-12-15

**Patch log:** [`docs/patches/v7.4.0-friends-beta-ga-and-stream-polish.md`](./docs/patches/v7.4.0-friends-beta-ga-and-stream-polish.md) · **Git tags:** `zeroframe` `v7.4.0` / `desktop-apps` `zeroframe-v7.4.0`

### Added & Hardened (Friends Beta GA & Stream Polish)
- **ZeroFrame Stream Polish (`streamExtensionManager.ts`, `obsBackend.ts`, `stream/*`, `StreamOverlayView.tsx`):** Boot-safe lazy extension persistence, `shutdown: true` + auto-hide OBS Browser Source when Stream turns OFF (zero VOD/OCR pollution), automatic W/L counter sync from completed match outcomes, and automatic `2s→5s` SSE reconnect when OBS starts before ZeroFrame.
- **API & Packager Hardening (`routes/system.ts`, `build-friends-beta.ps1`):** Disabled `/dev/seed-demo` in packaged builds, restricted diagnostics `outputDir` to safe user folders, added `THIRD-PARTY-NOTICES.txt` + exact bundled Node version metadata, and rebuilt `ZeroFrame-Setup-v7.4.0.exe` + `ZeroFrame-Portable-v7.4.0-win-x64.zip` + `SHA256SUMS.txt`.

---

## [7.3.0] — 2026-12-15

**Patch log:** [`docs/patches/v7.3.0-review-flow-and-storage-accuracy.md`](./docs/patches/v7.3.0-review-flow-and-storage-accuracy.md) · **Git tags:** `zeroframe` `v7.3.0` / `desktop-apps` `zeroframe-v7.3.0`

### Added & Fixed (Review Flow & Storage Accuracy)
- **Multi-Match Chapter Pass & Multi-Clip Split (`db.ts`, `vodTailScanner.ts`, `basic.ini`):** Added OBS Advanced `RecSplitFile*` keys, fixed `splitMatchAtTimestamp` to move all trailing clips into the split match, and added keyframe-only (`-skip_frame nokey`) chapter boundary detection (`POST /api/matches/:id/auto-split-chapters`).
- **Shared OLED Dark Player & VOD Review Shortcuts (`VideoTransport.tsx`, `ReelBuilderView.tsx`, `App.tsx`, `MatchSidebar.tsx`):** Replaced bright-white native `<video controls>` in Reel Builder with OLED dark transport, wired thumbnail `poster` + HEVC preview-prep banner, added full VOD review shortcuts (`J`/`K`/`L`, `,`/`.` frame-step, `[`/`]` speed `0.25×–2×`, `R` `I→O` loop, `F` favorite, `↑`/`↓` matches, `?` cheat sheet), inline Match Notes editor, First-Run Checklist empty state, `1×` overview zoom for long VODs, and moved toasts to top-right.
- **Storage Honesty & Remux Cache Cap (`quota.ts`, `routes/media.ts`):** Uses resolved bundled `ffmpeg.exe` for MKV remux, caps `.zeroframe-cache/remux` at 2 GB LRU, counts `.zeroframe-cache` in `Used` storage, and cascade-deletes remux/proxy/thumb/filmstrip artifacts on clip delete & quota purge.
- **Multi-Vendor Hardware Exports & Read-Only `listMatches()` (`exporter.ts`, `montage.ts`, `routes/system.ts`):** Added `NVENC → AMD AMF → Intel QSV → CPU` export paths with game-aware OS priority throttling, vendor/recording guards on `/fps-guard/optimize`, and strictly read-only `GET /api/matches`.

---

## [7.2.0] — 2026-12-15

**Patch log:** [`docs/patches/v7.2.0-trust-and-labels.md`](./docs/patches/v7.2.0-trust-and-labels.md) · **Git tags:** `zeroframe` `v7.2.0` / `desktop-apps` `zeroframe-v7.2.0`

### Fixed & Added (Trust & Labels)
- **Single-Source Version Sync (`version.ts`, `build-friends-beta.ps1`):** Eliminated hardcoded `"6.8.0"`/`"7.0.0"` drift across Updater, Preflight, Diagnostics, FPS Optimizer, and SQLite backups; packager now enforces SemVer agreement across all manifests + runs `npm test` before packaging.
- **Crash-Proof Controller & Clean Shutdown (`obsBackend.ts`, `gameWatcher.ts`, `matchDetector.ts`, `index.ts`):** Guarded OBS `StartRecord`/`StopRecord` with state re-sync + `capture.error` SSE surfacing, added global unhandled rejection guards, and added loopback-only `POST /api/system/shutdown` stopping ZeroFrame-started OBS outputs & checkpointing SQLite WAL cleanly.
- **Automatic Offline Match Indexer (`vodTailScanner.ts`, `ow2-ocr-worker.ps1`, `analysisScheduler.ts`, `MatchSidebar.tsx`):** Auto-enqueues post-match indexing on match completion, recovers stalled/deferred SQLite jobs across restarts, fixes center-band OCR via new `tail`/`start` full-frame modes + English-first OCR engine, scans final 90s newest-first + first 120s map/mode pass, adds `POST /api/matches/label-library`, Studio `"Label Library"` action, `"Needs label"` filter, and informative fallback titles.
- **THE FINALS Parity, Fail-Closed Updater & Stream Dispose Fix:** Added `the_finals` idle standby + `theFinalsSceneInstalled` preflight check, fail-closed SHA-256 `.partial` streaming updater with 10-min error cache, and fixed `ZeroFrame Stream` `dispose()` SSE deadlock (`store.dispose()` before `lanDeck.stop()`).

---

## [7.1.1] — 2026-12-15

**Patch log:** [`docs/patches/v7.1.1-phase3-hardening-and-friends-beta-package.md`](./docs/patches/v7.1.1-phase3-hardening-and-friends-beta-package.md) · **Git tags:** `zeroframe` `v7.1.1` / `desktop-apps` `zeroframe-v7.1.1`

### Added & Hardened
- **Diagnostics Redaction Hardening (`diagnostics.ts`, `streamExtensionManager.ts`):** Strips live Stream LAN `?token=` params, `Authorization: Bearer`, `X-ZeroFrame-Deck-Token`, `deckUrl`/`recommendedUrl`/`tokenHint` JSON keys, Discord webhooks, `ntfy` URLs/tokens, OBS passwords, and Windows usernames.
- **Complete `v7.1.1` Friends Beta Package (`release/ZeroFrame-Dist/`):** Rebuilt zero-dev-tools `ZeroFrame-Setup-v7.1.1.exe` (`224.1 MB`), `ZeroFrame-Portable-v7.1.1-win-x64.zip`, and `SHA256SUMS.txt` with THE FINALS game-safety guard, `robocopy /MIR` live sync, and refreshed `FRIENDS-BETA-SETUP.md` + `README.md`.
- **Full E2E Verification Gate:** `64/64` controller unit tests PASS (including legacy v6.x SQLite idempotent upgrade + zero-leak Diagnostics ZIP test), Clean-PATH Portable ZIP staging verified (`0` orphans), and 6-view headless Edge CDP check verified (`0` console errors, `0px` overflow across Simple/Detailed Sessions, Reel Builder, Capture Guard, `rgba(0,0,0,0)` `1920×1080` Stream overlay, and `390×844` mobile deck).

---

## [7.1.0] — 2026-12-15

**Patch log:** [`docs/patches/v7.1.0-zeroframe-stream-first-party-extension.md`](./docs/patches/v7.1.0-zeroframe-stream-first-party-extension.md) · **Git tags:** `zeroframe` `v7.1.0` / `desktop-apps` `zeroframe-v7.1.0`

### Added
- **Opt-In `ZeroFrame Stream` First-Party Extension (`streamExtensionManager.ts`, `stream/*`, `studio/src/stream/*`):**
  - Default **OFF** with literal **0% overhead** (dynamic lazy ESM import on backend + separate Vite `React.lazy()` code-split chunks on frontend; 0 timers, 0 sockets, 0 bus hooks, 0 KB frontend JS when disabled).
  - Direct typed ZeroFrame internal event bus integration (`replay.saved`, `hype.detected`, `match.created`/`updated`, `alert.matchFound`), replacing the legacy standalone `:4246` webhook bridge.
  - Ported atomic declarative macro engine (`MacroAction`), bounded SSE hub (`64` client cap + `256 KB` backpressure eviction), and **140ms Web Audio cue deduplication**, completely de-One-Pieced into ZeroFrame's Astra matte charcoal + crimson/mint aesthetic.
  - **1-Click Transparent `1920×1080` OBS Browser Source** provisioning (`POST /api/stream/obs/browser-source` via ZeroFrame's existing OBS WebSocket connection) serving pure `rgba(0,0,0,0)` `/?view=stream-overlay`.
  - **Opt-In Security-Hardened LAN Phone Deck (`390×844`):** Dedicated opt-in LAN port (`:4412`, keeping core `:4410` strictly loopback) with QR-paired revocable macro-only tokens (`timingSafeEqual`), token rotation/revocation, and strict LAN/Tailscale Origin/Host enforcement (`403` on untrusted origins).

---

## [7.0.0] — 2026-12-15

**Patch log:** [`docs/patches/v7.0.0-sessions-favorites-filmstrip-and-storage-safety.md`](./docs/patches/v7.0.0-sessions-favorites-filmstrip-and-storage-safety.md) · **Git tags:** `zeroframe` `v7.0.0` / `desktop-apps` `zeroframe-v7.0.0`

### Added
- **Sessions `Simple | Detailed` Dual Modes (`MatchSidebar.tsx`, `PrecisionTimeline.tsx`, `App.tsx`):** Clean `Simple` default with large video canvas, `All / ★ Favorites / ✦ Suggested` filters, `Quick Trim 15s`, and zero player remount when switching to `Detailed` power tools.
- **Exclusive `★ Favorites` System (`db.ts`, `routes/media.ts`):** Dedicated `favorites` SQLite table for whole-clip & exact `[start_ms, end_ms)` moment favorites that survive rescans, splits, and storage quota caps.
- **Zoom-Aware Multi-Resolution Filmstrip (`thumbnailer.ts`, `PrecisionTimeline.tsx`):** Fixed blank zoomed filmstrip (`zoomFactor <= 1.05` suppression removed) + multi-input keyframe fast-seek tile cache (`/api/clips/:id/filmstrip/manifest` & `/tile`) across `1×`–`16×` zoom.
- **Connected Scoped Reel Builder & Persistent Drafts (`ReelBuilderView.tsx`, `routes/media.ts`):** Launched directly from Sessions (`This Match`, `This Game`, `This Day`, `★ Favorites Only`), never widens empty match scopes, and persists ordered drafts in SQLite (`reel_drafts`, `reel_items`).
- **Multi-Match VOD Spans & THE FINALS Recovery (`matchLibrary.ts`, `vodTailScanner.ts`, `db.ts`):** Added `Fangwai City`, `WINNERS`/`DEFEATED`/`SECOND PLACE` & combined `/` header OCR recovery, automatic FFprobe duration reconciliation before tail OCR, `match_spans` timeline splitting (`POST /api/matches/:id/split-at`), and shared-VOD safe deletion.
- **Smart Storage Protection & Online SQLite Backup (`quota.ts`, `routes/system.ts`, `CaptureGuardView.tsx`):** Removed auto-purge side effects on settings updates, protected favorited & draft-referenced VODs from quota, made `scan-folder` non-destructive for offline drives, and added 1-click online SQLite backups (`POST /api/storage/backup`).

### Changed
- **Disabled Automatic RMS Laugh/Hype/Rage Scanning by Default:** `autoAudioHighlightsEnabled` now defaults to `false`; unreviewed legacy `hype_audio` spam is suppressed from default counts, timeline pins, and reel candidates.
- **No Fake Stars:** Removed `highlight_count★` badges and replaced POTG star glyphs with `🏆` so gold `★` belongs exclusively to user favorites.

---

## [6.10.0] — 2026-12-15

**Patch log:** [`docs/patches/v6.10.0-session-alerts-and-beautified-capture-ui.md`](./docs/patches/v6.10.0-session-alerts-and-beautified-capture-ui.md) · **Git tags:** `zeroframe` `v6.10.0` / `desktop-apps` `zeroframe-v6.10.0`

### Added
- **Optional Per-Session `ntfy` & `Discord` Notification Toggles (`queueAlerts.ts`, `routes/system.ts`, `SessionAlertsPrompt.tsx`):**
  - Independent `queueAlertNtfyEnabled` & `queueAlertDiscordEnabled` switches via `POST /api/alerts/channels` and `/api/widget-status` — toggle either off/on per session without deleting saved URLs or `<@ID>` pings.
  - Auto-prompts cleanly once on app launch (`Silent Session` / `Both On` / `Save for Session`) + live `Alerts` quick pill in Studio's top header.
- **Beautified Normie-First Capture Tab (`CaptureGuardView.tsx`, `studio.css`):**
  - Split into 3 clean sub-tabs (**Ready to Play**, **Setup, FPS & Alerts**, **Pro & Diagnostics**) so default view is a clean 2-card dashboard (3-game picker, simple quality, smooth 4-track audio bars, session alert switches, widget toggle, and hotkeys) with zero developer clutter.

---

## [6.9.2] — 2026-12-15

**Patch log:** [`docs/patches/v6.9.2-fix-mid-match-false-timeout.md`](./docs/patches/v6.9.2-fix-mid-match-false-timeout.md) · **Git tag:** `zeroframe` `v6.9.2`

### Fixed
- **3m 45s Mid-Match False Recording Stop & Discord "Match Finished" Spam (`matchDetector.ts`, `context.ts`):**
  - Kept in-match probe screenshots at `800×450` (~4 ms) instead of shrinking to `640×360`, and escalated in-match OCR to 2× `'pre'` (with bottom weapon/HP HUD) every 2nd tick whenever `noHudSinceMs` is active (and every 4th tick steady-state).
  - Increased `noHudTimeoutMs` from `3 min` → `10 min` and gated the failsafe strictly on high-res `'pre'`/`'full'` confirmation ticks so stylized HUDs (THE FINALS / Valorant) never get falsely chopped mid-match.

---

## [6.9.1] — 2026-12-15

**Patch log:** [`docs/patches/v6.9.1-transparent-logo-and-the-finals-live-polish.md`](./docs/patches/v6.9.1-transparent-logo-and-the-finals-live-polish.md) · **Git tags:** `zeroframe` `v6.9.1` / `desktop-apps` `zeroframe-v6.9.1`

### Changed
- **Transparent Symbol-Only Brand Logo (`studio/public/logo.png`, `icon-64/192/512.png`, `studio.css`, `ZeroFrame.ico`):** Removed solid black background and header border box completely using un-premultiplied alpha anti-aliasing so only the Crimson Aperture symbol floats cleanly across Studio, taskbar, tray, and desktop shortcuts.

### Fixed
- **THE FINALS Live Boot Re-Bind & Audio Track Matching (`obsBackend.ts`, `matchDetector.ts`):**
  - `autoBindLiveObsWindow()` skips Embark's `EMBARKGAMEBOOT` splash window and lazily re-binds on `<8.5 KB` splash frames once `Discovery-d.exe` / `Discovery-e.exe` opens its randomized-class UE5 window.
  - `refreshAudioInputsFromObs()` filters out video capture sources so Track 2 accurately resolves `Audio - THE FINALS Game` / `Audio - Valorant Game` / `Audio - OW2 Game`.
  - Treats `weapon HUD` / `ammo HUD` / `round HUD` as instant strong match signals and raises OCR worker timeout (`2500ms` → `4500ms`) for UE5 shader-compile resilience.

---

## [6.9.0] — 2026-12-15

**Patch log:** [`docs/patches/v6.9.0-the-finals-and-obs-live-provisioning.md`](./docs/patches/v6.9.0-the-finals-and-obs-live-provisioning.md) · **Git tags:** `zeroframe` `v6.9.0` / `desktop-apps` `zeroframe-v6.9.0`

### Added
- **Full THE FINALS Compatibility (EAC / Elytra Safe · WGC Only):**
  - First-class `the_finals` game profile watching `Discovery-e.exe`, `Discovery-d.exe`, `Discovery-Win64-Shipping.exe`, and `Discovery.exe` with strict WGC capture (`gameWatcher.ts`, `backend.ts`, `fpsGuard.ts`, `queueAlerts.ts`, `streamKitBridge.ts`).
  - Read-only OCR HUD classifier (`classifyTheFinalsHudLines`), 11-arena map catalog + mode extractor (`THE_FINALS_MAP_CATALOG` / `extractTheFinalsMatchMeta`), and offline tail OCR markers (Victory, Defeat, Team Wipe, Cashout Steal).
  - New `profiles/scenes/ZeroFrame-TheFinals.json` + updated `ZeroFrame-Master.json` + Studio `THE FINALS (WGC)` switcher, sidebar game filter, and arena autocomplete.
- **Zero-Restart OBS Live Scene Provisioning & Dynamic Window Auto-Bind (`obsBackend.ts`):**
  - Automatically provisions missing `ZeroFrame Valorant`, `ZeroFrame THE FINALS`, or `ZeroFrame OW2` scenes + WGC capture (fitted to canvas via `OBS_BOUNDS_SCALE_INNER`) + isolated 4-track WASAPI audio directly over OBS WebSocket v5 with zero OBS restart.
  - Queries OBS's live `window` property list (`GetInputPropertiesListPropertyItems`) to auto-bind capture & game audio to the exact active window string (`VALORANTUnrealWindow`, `Discovery-e.exe`, `Discovery-d.exe`, etc.).

### Fixed
- **Valorant Window Class & OCR Crops:** Updated `ZeroFrame-Valorant.json` and `ZeroFrame-Master.json` from `:UnrealWindow:` to live `:VALORANTUnrealWindow:`, added live migration in `obsBackend.ts`, added program-scene screenshot fallback, and expanded `scripts/ow2-ocr-worker.ps1` `'pre'` mode to cover Valorant's left navigation rail and bottom-right ammo HUD.

---

## [6.8.0] — 2026-12-14

**Patch log:** [`docs/patches/v6.8.0-auto-fps-optimizer-guided-obs-rtss-updater.md`](./docs/patches/v6.8.0-auto-fps-optimizer-guided-obs-rtss-updater.md) · **Git tags:** `zeroframe` `v6.8.0` / `desktop-apps` `zeroframe-v6.8.0`

### Added
- **Deterministic Auto PC FPS Optimizer & Multi-GPU OBS Auto-Config (`controller/src/services/fpsOptimizer.ts`, `studio/src/components/GuidedSetupAndOptimizer.tsx`):**
  - Auto-detects NVIDIA (`NVENC HEVC P1`), AMD Radeon (`AMF HEVC Speed`), Intel Arc/QSV (`QSV HEVC TU7`), or fallback encoder when installing `ZeroFrame-Competitive`.
  - Audits Windows GameDVR, Game Mode, Desktop Power Plan (battery-safe on laptops), Mouse Acceleration, OBS encoder/preview, OW2/Valorant INI alignment, and competing overlays (Overwolf/Outplayed, NVIDIA Overlay, Wallpaper Engine, SteelSeries Moments, Discord Clips).
  - 1-click safe apply (`POST /api/system/fps-optimizer/apply`) with full pre-change backup + 1-click **Undo All** rollback (`POST /api/system/fps-optimizer/rollback`); refuses to run while a game is active.
- **Guided OBS & Optional RTSS Setup Wizard (`diagnostics.ts`, `routes/system.ts`, `GuidedSetupAndOptimizer.tsx`):**
  - Live RTSS + OBS process detection, 1-click `Launch OBS Studio` / `Launch RTSS`, inline OBS WebSocket v5 guide & password input, and 2-step zero-overlay RTSS setup guide.
- **1-Click SHA-256 Verified Auto-Updater (`controller/src/services/updater.ts`, `Program.cs`):**
  - Checks `ghostarun/zeroframe-releases/releases/latest`, verifies SHA-256 against `SHA256SUMS.txt`, and launches the installer cleanly.

### Verification
- `controller`: `tsc` clean + **`57/57` unit tests PASS**.
- `studio`: `tsc --noEmit && vite build` clean.
- Rebuilt & published `v6.8.0` installer + Portable ZIP + `SHA256SUMS.txt` on `ghostarun/zeroframe-releases`.

---

## [6.7.1] — 2026-12-14

**Patch log:** [`docs/patches/v6.7.1-friend-alert-setup-ux-and-dist.md`](./docs/patches/v6.7.1-friend-alert-setup-ux-and-dist.md) · **Git tags:** `zeroframe` `v6.7.1` / `desktop-apps` `zeroframe-v6.7.1`

### Added
- **1-Click Friend Alert Setup Inside Studio (`POST /api/alerts/generate-ntfy`, `CaptureGuardView.tsx`, `FRIENDS-BETA-SETUP.md`):**
  - Added **`1-Click Generate Topic`** button generating & saving a private `ntfy.sh` topic (`zeroframe-<12hex>`) with 1-click Copy and 3-step mobile app guide.
  - Added `queueAlertDiscordMention` (`<@USER_ID>` ringing ping with auto-stripped leading `\` for `\<@ID>` pastes) + collapsible 30-second Discord Webhook & `\@yourname` guide.
- **Updated Public Friends Beta Release (`v6.7.1`):** Rebuilt & published `ZeroFrame-Setup-v6.7.1.exe`, `ZeroFrame-Portable-v6.7.1-win-x64.zip`, and `SHA256SUMS.txt` on `ghostarun/zeroframe-releases`.

### Fixed
- Sanitized `ntfy.sh` `Title` HTTP header to strict ASCII ByteString so Undici `fetch()` never rejects Unicode punctuation (`—`, `·`).

---

## [6.7.0] — 2026-12-14

**Patch log:** [`docs/patches/v6.7.0-read-only-match-found-and-queue-alerts.md`](./docs/patches/v6.7.0-read-only-match-found-and-queue-alerts.md) · **Git tags:** `zeroframe` `v6.7.0` / `desktop-apps` `zeroframe-v6.7.0`

### Added
- **100% Read-Only Match Found & Queue Alerts (OW2 + Valorant — `controller/src/services/queueAlerts.ts`, `matchDetector.ts`, `routes/system.ts`, `studio/src/components/CaptureGuardView.tsx`):**
  - Fires once per match on Menu/Queue → Hero Select / Agent Select / Live Match transitions (including Valorant `MATCH FOUND` banner) with **zero game/input injection**.
  - **OW2 Read-Only Inactivity Warning + Live Kickout Countdown:** Extracts remaining seconds from OW2 inactivity warning OCR banners (`removed from the match` / `remain inactive`) with configurable fallback (`10s` final / `45s` initial), firing **both** `ntfy.sh` (`Priority: urgent`, `Kickout in ~Xs (by HH:MM:SS)`) and **Discord Webhook** urgent red embeds with native live ticking `<t:epoch:R>` + `<t:epoch:T>` countdowns (22s cooldown, auto-reset when banner clears).
  - **Configurable Channels & Test API (`POST /api/alerts/test`):** Local Windows audio chime (works when game is muted), opt-in Win32 Auto-Focus game window, `ntfy.sh` push + optional Bearer token, Discord Webhook + optional Match Summary embed on match end.
  - **Live Countdown Chip:** Displays live ticking `⚠ KICKOUT IN Xs` badge in Studio header and 2nd-monitor widget while an inactivity banner is active.
  - **Strict Secret Protection & Zero-FPS-Impact:** 3s non-blocking async HTTP timeout; `ntfy` URL/token and Discord Webhook URL masked on `/api/settings` and stripped from logs & Diagnostics ZIPs.

### Verification
- `controller`: `tsc` clean + **`56/56` unit tests PASS**.
- `studio`: `tsc --noEmit && vite build` clean.
- `ZeroFrameDesktop`: `v6.7.0.0` built, published, and live-verified.

---

## [6.6.0] — 2026-12-14

**Patch log:** [`docs/patches/v6.6.0-friends-beta-packaging-preflight-diagnostics.md`](./docs/patches/v6.6.0-friends-beta-packaging-preflight-diagnostics.md) · **Git tags:** `zeroframe` `v6.6.0` / `desktop-apps` `zeroframe-v6.6.0`

### Added
- **Zero-Dependency Friends Beta Packaging (`scripts/build-friends-beta.ps1`, `desktop-apps/ZeroFrameDesktop/ZeroFrame-Setup.iss`):**
  - Self-contained `.NET 11` `win-x64` `ZeroFrame.exe` + bundled portable `node.exe`, production `controller` (`dist` + prod `node_modules`), `studio/dist`, bundled `ffmpeg.exe` & `ffprobe.exe`, `ow2-ocr-worker.ps1`, and OBS profiles (`ZeroFrame-OW2`, `ZeroFrame-Valorant`, `ZeroFrame-Master`).
  - Produces per-user Inno Setup installer (`ZeroFrame-Setup-v6.6.0.exe` with WebView2 check & clip-preserving uninstaller), Portable ZIP (`ZeroFrame-Portable-v6.6.0-win-x64.zip`), and `SHA256SUMS.txt`.
- **First-Run Setup Preflight & 1-Click Redacted Diagnostics ZIP (`controller/src/services/diagnostics.ts`, `routes/system.ts`, `studio/src/components/CaptureGuardView.tsx`):**
  - Added `GET /api/system/preflight` (OBS WebSocket v5, 1-click OBS scenes, bundled FFmpeg, Windows WinRT OCR + display DPI/HDR check with graceful fallback, optional Python status, and **Vanguard-Safe · WGC Only** badge).
  - Added `POST /api/system/diagnostics/export` (plus Studio button & System Tray menu action) creating a redacted ZIP (strips Windows usernames, passwords, tokens, and webhooks) ready to drop in Discord.
- **Gamer-Friendly Setup Guide (`FRIENDS-BETA-SETUP.md`, refreshed `README.md`):** No-terminal walkthrough for Overwatch 2 & Valorant players (SmartScreen note, 3-step OBS WebSocket setup, hotkeys, Diagnostics ZIP, clean uninstall).

### Changed
- **Portable-First Runtime & Safe Defaults (`controller/src/services/binaryResolver.ts`, `scannerBridge.ts`, `desktop-apps/ZeroFrameDesktop/Program.cs`):**
  - Removed hardcoded dev/Scoop/OneDrive paths; resolve bundled `runtime\node` & `runtime\ffmpeg` first across every service.
  - Optional Python scanners degrade cleanly (`SKIPPED_NO_PYTHON`) when Python is absent; `Auto Game Boost` defaults to **OFF** on fresh installs (opt-in via tray).

### Verification
- `controller`: `tsc` clean + **`54/54` unit tests PASS**.
- `studio`: `tsc --noEmit && vite build` clean.
- Isolated stripped-PATH staging verification PASS (zero Scoop/dev Node/FFmpeg/.NET dependency).

---

## [6.5.6] — 2026-12-14

**Patch log:** [`docs/patches/v6.5.6-widget-all-modes-and-taskbar-icon.md`](./docs/patches/v6.5.6-widget-all-modes-and-taskbar-icon.md) · **Git tags:** `zeroframe` `v6.5.6` / `desktop-apps` `zeroframe-v6.5.6`

### Changed
- **Widget Always Shows Recording Status & Clips Count In-Game Across All 3 Modes (`desktop-apps/ZeroFrameDesktop/MonitorWidget.cs`, `studio/src/components/CaptureGuardView.tsx`):**
  - `Zero Impact` now keeps an ultra-minimal 90px recording status + clips-count strip (`● REC` / `IDLE` + `N session · M total clips` + `ZERO IMPACT` pill) visible on `DISPLAY2` while a game is running — still with 0 RTSS reads and 0 PerfLogger disk writes.
  - `Live Metrics` and `Monitor & Store` (both Full and Compact modes) also guarantee recording status + session/total clips count are always visible even if the full Session/Storage module is toggled off.
- **Native Windows 11 Taskbar Icon Fixed (`desktop-apps/ZeroFrameDesktop/ZeroFrame.ico`, `Program.cs`):**
  - Rebuilt `ZeroFrame.ico` with native uncompressed 32-bit BGRA BMP-DIB frames (`16/24/32/48/64px`) + `256px` PNG verified in `System.Drawing.Icon`.
  - Pushed explicit `WM_SETICON` (`ICON_SMALL` `16×16` + `ICON_BIG` `48×48`) on `ZeroFrameStudioForm.HandleCreated`, updated the Start Menu shortcut, and flushed Windows Shell icon cache (`SHChangeNotify` + `ie4uinit.exe -show`).

### Verification
- `controller`: `tsc` clean + **`52/52` unit tests PASS**.
- `studio`: `tsc --noEmit && vite build` clean.
- `ZeroFrameDesktop`: `dotnet publish` clean → `release/ZeroFrame/ZeroFrame.exe` (`6.5.6.0`), relaunched detached with OBS untouched.

---

## [6.5.5] — 2026-12-14

**Patch log:** [`docs/patches/v6.5.5-ingame-widget-config-and-bulk-actions.md`](./docs/patches/v6.5.5-ingame-widget-config-and-bulk-actions.md) · **Git tags:** `zeroframe` `v6.5.5` / `desktop-apps` `zeroframe-v6.5.5`

### Added
- **In-Game-Only Widget & 3-Tier Telemetry Impact Config (`controller/src/routes/system.ts`, `studio/src/components/CaptureGuardView.tsx`, `desktop-apps/ZeroFrameDesktop`):**
  - Added `GET /api/system/widget-prefs` & `PUT /api/system/widget-prefs` backed by `%LOCALAPPDATA%\ZeroFrame\widget-prefs.json` with instant WebView2 bridge sync (`widgetPrefsUpdated`).
  - Widget defaults to **`OnlyShowInGame: true`** — automatically stays hidden on desktop and appears only while Overwatch 2 or Valorant is actively running.
  - Added 3 selectable impact profiles right inside **Capture → 2nd-Monitor Widget & Telemetry** (and widget right-click menu):
    - **`Zero Impact`:** Widget hidden, RTSS reader paused, PerfLogger paused (zero disk logging/storage).
    - **`Live Metrics`:** Live 2nd-monitor widget only, no disk logging or post-game FPS storage.
    - **`Monitor & Store`:** Live widget + PerfLogger drop/focus-steal autopsy & per-match post-game FPS session storage.
  - Exposed switches for Enable Widget, Only Run While Game Is Active, Compact Mode, Always on Top, and all 5 modular widget sections (`FPS Graph`, `Capture Stats`, `Audio Meters`, `Session & Quota`, `Quick Actions`).
- **Multi-Select Bulk Delete & Bulk Auto-Rename (`controller/src/routes/media.ts`, `studio/src/components/MatchSidebar.tsx`, `App.tsx`):**
  - Added `POST /api/matches/bulk-delete`, `POST /api/clips/bulk-delete`, and `POST /api/clips/bulk-auto-rename` (`smart` Map/Event naming with collision deduplication, or `numbered` `#01` with optional custom prefix).
  - Added **Select** mode on both Layer 1 (`All Sessions` — bulk select matches & standalone clips) and Layer 2 (`Focused Match View` — bulk select clips inside a match) with sticky **Auto-Name** & **Delete (N)** action bar.

### Verification
- `controller`: `tsc` clean + **`52/52` unit tests PASS** (`0` failures).
- `studio`: `tsc --noEmit && vite build` clean (`0` errors).
- `ZeroFrameDesktop`: `dotnet publish` clean → `release/ZeroFrame/ZeroFrame.exe` (`6.5.5.0`).

---

## [6.5.4] — 2026-12-14

**Patch log:** [`docs/patches/v6.5.4-crimson-aperture-brand-logo.md`](./docs/patches/v6.5.4-crimson-aperture-brand-logo.md) · **Git tags:** `zeroframe` `v6.5.4` / `desktop-apps` `zeroframe-v6.5.4`

### Added
- **Layer-1 Match & Standalone Clip Delete (`controller/src/db.ts`, `routes/media.ts`, `studio/src/components/MatchSidebar.tsx`, `App.tsx`):**
  - Added `DELETE /api/matches/:id?deleteFiles=true` to delete an entire match (or standalone replay clip) together with all child clips, markers, analysis jobs, and contained media files (`isPathInsideRoot` ZF-09 safety check), plus automatic empty-match pruning when deleting the final clip.
  - Added direct hover **Delete (`🗑`)** button on every Layer-1 sidebar card (and in Layer-2 Focus header) so standalone clips and entire matches can be deleted in 1 click without drilling into Layer 2.

### Changed
- **New ZeroFrame Brand Emblem (Logo 2 — Crimson Aperture):**
  - Integrated the tightly-framed Crimson Aperture mark across Studio header (`studio/public/logo.png`, `App.tsx`, `studio.css`), browser favicon (`studio/public/images/icon-64.png`, `index.html`, `#000000` theme-color), and native Windows desktop icon (`desktop-apps/ZeroFrameDesktop/ZeroFrame.ico`, `<ApplicationIcon>`, tray & window icons).

### Verification
- `controller`: `tsc` clean + **`51/51` unit tests PASS** (`0` failures, including `DELETE /api/matches/:id` cascade verification).
- `studio`: `tsc --noEmit && vite build` clean (`0` errors).
- `ZeroFrameDesktop`: `dotnet publish` clean → `release/ZeroFrame/ZeroFrame.exe` (`6.5.4.0`, embedded multi-size ICO).

---

## [6.5.3] — 2026-12-14

**Patch log:** [`docs/patches/v6.5.3-block-offgame-hype-clips.md`](./docs/patches/v6.5.3-block-offgame-hype-clips.md) · **Git tags:** `zeroframe` `v6.5.3` / `desktop-apps` `zeroframe-v6.5.3`

### Fixed
- **Blocked Off-Game Mic-Hype Clipping (`controller/src/routes/capture.ts`, `controller/src/context.ts`, `desktop-apps/ZeroFrameDesktop/Program.cs`):**
  - Fixed a fallthrough bug in `context.ts` where `POST /api/capture/hype-event` during `full_match` idle standby (`recordingActive === false`) fell through to `saveAndPersistReplay()`, turning OBS Replay Buffer ON and saving black-screen audio-only clips whenever the user talked/laughed off-game.
  - Added triple-layer gating:
    1. `routes/capture.ts` rejects vocal hype events with `ignored_not_recording` in `full_match` idle standby and `ignored_no_game_active` on live OBS when no game is running.
    2. `context.ts` enforces the same guard inside the delayed aftermath callback so a match ending mid-aftermath never starts OBS Replay Buffer.
    3. `ZeroFrameDesktop/Program.cs` (`SendMicHypeEventAsync`) skips posting vocal events whenever `ActiveProcess` is empty or `full_match` is not actively recording.

### Verification
- `controller`: `tsc` clean + **`51/51` unit tests PASS** (`0` failures, including explicit off-game `full_match` hype-rejection assertion).
- `ZeroFrameDesktop`: `dotnet publish` clean → `release/ZeroFrame/ZeroFrame.exe` (`6.5.3.0`).

---

## [6.5.2] — 2026-12-14

**Patch log:** [`docs/patches/v6.5.2-oled-themes-volume-boost-and-decluttered-sidebar.md`](./docs/patches/v6.5.2-oled-themes-volume-boost-and-decluttered-sidebar.md) · **Git tag:** `zeroframe` `v6.5.2`

### Added
- **OLED Pitch Black & Theme Color Profiles (`studio/src/styles/studio.css`, `App.tsx`):**
  - Added 4 selectable hardware themes in the Studio header (persisted in `localStorage`), defaulting to true **`OLED Pitch Black`** (`#000000` surround & video stage, `#050507` rail, `#08080a` panels, `#ff8c5a` coral accent), plus **`OLED Crimson`** (`#ff4655`), **`OLED Ember Gold`** (`#f2b84b`), and classic **`Astra Charcoal`**.
  - Replaced hardcoded dark-gray surface hexes across Sessions, Timeline, Reel Builder, and Capture tabs with semantic CSS tokens so OLED themes stay pure pitch black end-to-end.
- **Transport Master Volume & 300% Web Audio Boost (`studio/src/utils/audioBoost.ts`, `App.tsx`, `ReelBuilderView.tsx`):**
  - Added Mute button (`M` hotkey), `0–300%` volume/boost slider, and quick `100% / 200%` toggle right inside the 45px Transport Bar (default `150%`, persisted in `localStorage`).
  - Backed by a Studio-only Web Audio `GainNode` + transparent brickwall `DynamicsCompressorNode` (`-2 dBFS` threshold) solving low OBS headroom without clipping — works on both main `<video>` playback, Reel Builder preview, and 4-track Audition stems with zero live gameplay FPS tax.
- **Clip Rename & Sidebar Clip Delete (`controller/src/routes/media.ts`, `studio/src/api.ts`, `MatchSidebar.tsx`, `App.tsx`):**
  - Added `PATCH /api/clips/:id` to rename clips cleanly (with SSE `clip.updated` broadcast and empty-title validation).
  - Added inline **Rename** (`Edit3`) and **Delete** (`Trash2`) buttons directly on every clip card inside the Focused Match sidebar and inline Rename in the player topbar.
- **Brand Logo Renders:** Generated 4 minimalist OLED pitch-black logo renders saved in `research/brand-logos/`.

### Changed
- **Decluttered 2-Line Sessions Sidebar (`studio/src/components/MatchSidebar.tsx`):**
  - Collapsed the stacked game + filter chips into a single clean header row (`All Games / OW2 / Valorant` selector beside `Sessions`), simplified match cards to calm 2-line rows (Thumbnail + duration; Line 1 = Map Name + optional `WIN`/`LOSS`/`DRAW`; Line 2 = `Mode · Time · Clip Count · Highlights`), and removed the noisy 30-row marker dump from Focused Match View so it focuses exclusively on that match's clips.

### Verification
- `controller`: `tsc` clean + **`51/51` unit tests PASS** (`0` failures, including `PATCH /api/clips/:id` rename & validation).
- `studio`: `tsc --noEmit && vite build` clean (`0` errors).
- Live screenshot visual verification of OLED Pitch Black, All Sessions 2-line sidebar, Focused Match clip Rename/Delete, and Transport 300% Volume Boost bar.

---

## [6.5.1] — 2026-12-14

**Patch log:** [`docs/patches/v6.5.1-uniform-sidebar-focus-and-proxy-fallback.md`](./docs/patches/v6.5.1-uniform-sidebar-focus-and-proxy-fallback.md) · **Git tag:** `zeroframe` `v6.5.1`

### Added
- **Uniform 3-Row Match Sidebar & Focused Match Drill-Down (`studio/src/components/MatchSidebar.tsx`, `styles/studio.css`):**
  - Widened left rail (`clamp(268px, 23vw, 316px)`) and fixed top `Sessions` header clipping.
  - Enforced a consistent 3-row match card layout so map names are never crushed to `S...` or `Over...` by inline badges: Row 1 shows full-width Map Name (or `Unlabeled Match` / `Quick Clips` for replay-only bundles), Row 2 aligns uniform Result (`WIN` / `LOSS` / `DRAW` / `CLIPS` / `—`), Mode/Type, and Time slots, and Row 3 aligns Clip Count + Highlight counters, with `OW2`/`VAL` game tags on the thumbnail.
  - **Match Focus View:** Clicking any match card drills down exclusively into that match's clips and active-clip moment jumps, with `← All Sessions`, quick Prev/Next match stepping (`‹ ›`), inline Map/Mode/Result (`Win`/`Loss`/`Draw`) editor, and 1-click `Analyze` & `Build Reel` actions.
- **Automatic Idle-Gated H.264 Proxy Fallback (`studio/src/App.tsx`, `ReelBuilderView.tsx`):** When WebView2 fails to decode an HEVC clip (`onError`), Studio automatically requests `/api/clips/:id/proxy?meta=1` (strictly idle-only) and switches playback to the H.264 preview proxy.

### Fixed
- **Accurate Multikill Label (`studio/src/components/ReelBuilderView.tsx`, `PrecisionTimeline.tsx`):** Renamed `✦ 3K` filter chip & pin label to `✦ Multi` so `2K Double Kill` and `3K+` multikills are classified clearly.

### Verification
- Live dry-run of `ow2_killfeed_scanner.py` on real 6-minute 1080p60 HEVC OW2 recording (`2026-12-14 16-14-07.mp4`): completed in `15s`, detected **11 markers** (`Personal 2K Double Kill` at `98.3%` confidence, 2 personal eliminations, 7 team eliminations, 1 death).
- `controller`: `tsc` clean + **`51/51` unit tests PASS** (`0` failures).
- `studio`: `tsc --noEmit && vite build` clean (`0` errors).

---

## [6.5.0] — 2026-12-14

**Patch log:** [`docs/patches/v6.5.0-smart-event-clips-and-idle-scheduler.md`](./docs/patches/v6.5.0-smart-event-clips-and-idle-scheduler.md) · **Git tags:** `zeroframe` `v6.5.0` / `desktop-apps` `zeroframe-v6.5.0`

### Added
- **Zero-Live-Tax Centralized Idle Analysis Scheduler (`controller/src/services/analysisScheduler.ts`):**
  - Single-slot execution gate (`canRunAnalysis = !isGameActive && !isRecordingActive && !isFinalizing`, fail-closed) guaranteeing zero new live gameplay workloads on the 320 Hz (`3.125 ms`) budget.
  - Wired to `GameWatcher.onIdleStateChanged` in `controller/src/context.ts`: immediately aborts active Python/FFmpeg/OCR worker trees via `AbortSignal` on competitive game launch, checkpoints jobs as `deferred_game_active` in SQLite (`analysis_jobs`), and auto-resumes when idle returns.
- **Overwatch 2 Event Clips — Kills, Multikills, Deaths, POTG, Victory/Defeat:**
  - New offline VOD tail OCR scanner (`controller/src/services/vodTailScanner.ts`) sampling the final ~75s of a match's last clip strictly when idle (recovering `potg` with featured-player hint & segment `end_sec`, `victory`, `defeat`, `draw` even when `maxFpsSuspendOcrInMatch` is enabled) and backfilling `matches.result`.
  - Upgraded `scanner/ow2_killfeed_scanner.py` to persist idempotent `dedupe_key` (`ow2_kf:{kind}:{bucket}`), `detector_version` (`ow2_kf_v6.5`), `metadata_json`, and `match_id` via `INSERT OR IGNORE` without overwriting user edits/review state.
- **Valorant Offline Event Scanner (`scanner/valorant_event_scanner.py` — 100% Riot Vanguard-Safe):**
  - Pure Python 3.12 stdlib + single-pass stacked-ROI FFmpeg RGB24 pipe (NVDEC with CPU fallback), strictly `--idle-only`, detecting Valorant `kill`, `multikill`, `ace` (5K), `death`, `spike_plant`, `round_start`, and `clutch` from already-recorded WGC VODs (zero DLL injection, zero memory reading).
  - Integrated into `controller/src/services/scannerBridge.ts` with `AbortSignal` process-tree termination.
- **Idempotent Marker Schema & Smart Moment APIs (`controller/src/db.ts`, `services/matchLibrary.ts`, `routes/media.ts`):**
  - Expanded `MarkerKind` (`potg`, `victory`, `defeat`, `round_start`, `spike_plant`, `clutch`, `ace`), `MarkerSource`, `MarkerReviewState`, `end_sec`, `dedupe_key` (unique partial index `idx_markers_dedupe`), `detector_version`, `metadata_json`, and `analysis_jobs` table.
  - Calibrated Astra Light clip windows in `buildReelCandidates()` (`kill -7/+3s`, `multikill -8/+5s`, `death -12/+4s`, `potg -3/+14s` honoring `end_sec`, `ace -10/+5s`, `clutch -12/+4s`, `victory/defeat -12/+5s`, `spike_plant -6/+4s`, `bookmark -12/+2s`) with virtual-first candidate storage.
  - New controller endpoints: `POST /api/matches/:id/analyze`, `GET /api/matches/:id/moments`, `POST /api/matches/:id/moments/accept`, `GET /api/analysis/jobs`, `POST /api/analysis/:id/cancel`, and `PATCH /api/markers/:id`.
- **Studio UI v6.5.0 Event Review & Reel Controls (`zeroframe/studio`):**
  - `PrecisionTimeline`: complete 14-kind Astra pin palette, **◆ Next Kill** and **× Next Death** quick-jump buttons, game-aware `Scan Events` / `Scan Kills`, and 1-click **Analyze Match** button wired to SSE `analysis.*` events.
  - `ReelBuilderView`: expanded event-type filter chips (`POTG`, `Ace`, `Clutch`, `Win`, `Loss`, `3K`, `Kill`, `Laugh`, `Rage`, `Hype`, `F10`), **× Deaths** toggle for Death Review reels, confidence % readout, and inline **Accept** (`✓`) / **Dismiss** (`×`) actions.
  - `MatchSidebar`: compact `WIN` / `LOSS` / `DRAW` result tags, `POTG` / `ACE` / `CLUTCH` highlight badges, and quick `Analyze` action in expanded matches.

### Verification
- `controller`: `tsc` clean + **`51/51` unit tests PASS** (`0` failures).
- `scanner`: `py_compile` clean on `ow2_killfeed_scanner.py` & `valorant_event_scanner.py` + synthetic RGB24 frame smoke test PASS (`round_start`, `ace`, `spike_plant`, `death`, and `--idle-only` game refusal).
- `studio`: `tsc --noEmit && vite build` clean (`0` errors).
- `ZeroFrameDesktop`: `dotnet publish` clean → `release/ZeroFrame/ZeroFrame.exe` (`6.5.0.0`).

---

## [6.4.0] — 2026-12-14

**Patch log:** [`docs/patches/v6.4.0-valorant-parity-and-studio-v6.md`](./docs/patches/v6.4.0-valorant-parity-and-studio-v6.md) · **Git tags:** `zeroframe` `v6.4.0` / `desktop-apps` `zeroframe-v6.4.0`

### Added
- **Valorant Full Parity (100% Riot Vanguard-Safe WGC):**
  - Pure-OCR Valorant HUD classifier (`classifyValorantHudLines`, `classifyHudLinesForGame`) in `controller/src/services/matchDetector.ts` operating strictly on OBS `Valorant WGC Capture` frames (zero DLL injection, zero memory reading): skips Main Menu/Lobby/Queue and **The Range**, starts recording on Agent Select / live rounds, and stops cleanly on `VICTORY` / `DEFEAT` / `DRAW`.
  - Complete Valorant map & mode catalog (`VALORANT_MAP_CATALOG`: 12 Standard maps + 5 Team Deathmatch maps) with fuzzy OCR extraction (`extractValorantMatchMeta`, `lookupCanonicalMapForGame`) in `controller/src/services/matchLibrary.ts`, exposed via `GET /api/matches/catalog` and `PATCH /api/matches/:id`.
  - Automatic post-exit Audio Emotion DSP (`Laugh` / `Rage` / `Hype`) scanning on Valorant matches in `controller/src/context.ts`.
  - One-click OBS profile installer (`POST /api/system/install-obs-profile`) now installs `ZeroFrame-OW2.json`, `ZeroFrame-Valorant.json`, and unified `ZeroFrame-Master.json` together.
  - Read-only `GET /api/system/game-config-audit` inspecting Overwatch 2 `Settings_v0.ini` (including OneDrive-redirected Documents) and Valorant `GameUserSettings.ini` for FPS/capture conflicts without modifying game files.
- **Studio UI v6 Enhancements (`zeroframe/studio`):**
  - Multi-game `MatchSidebar` (`OW2` / `VAL` badges, dynamic OW2 vs Valorant inline map & mode editor, conditional `All Games / OW2 / Valorant` filter strip).
  - `CaptureGuardView` game profile switcher (`Overwatch 2` vs `Valorant (WGC)`), **Max-FPS: pause OCR mid-match** toggle (`maxFpsSuspendOcrInMatch`), live OCR probe latency badge (`mode · ms`), read-only Game Config Audit card, and Valorant WGC scene readiness indicator.
- **Versioning & Release Governance:** Synchronized `6.4.0` across `controller/package.json`, `studio/package.json`, `/api/health`, startup banner, and `ZeroFrame.csproj`; established `CHANGELOG.md` and `docs/patches/`.

### Changed
- **Reel Builder UX Polish (`studio/src/components/ReelBuilderView.tsx`, `App.tsx`):**
  - Auto-defaults reel scope to `'all'` when the currently selected match has `0` highlights.
  - Keeps `ReelBuilderView` mounted across tab switches so curated moments, trim nudges, presets, and compiled exports are preserved (pausing preview audio when leaving the tab).
- **GameBoost Vanguard Safety (`desktop-apps/ZeroFrameDesktop/GameBoostService.cs`):** Added `vgtray` and `vgc` to `ProtectedProcesses` and skipped throttling `RiotClient*` whenever Valorant is active.

### Verification
- `controller`: `tsc` clean + **`47/47` unit tests PASS** (`0` failures).
- `studio`: `tsc --noEmit && vite build` clean (`0` errors).
- `ZeroFrameDesktop`: `dotnet publish` clean → `release/ZeroFrame/ZeroFrame.exe` (`6.4.0.0`).

---

## [6.3.0] — 2026-12-14

**Patch log:** [`docs/patches/v6.3.0-max-fps-backend.md`](./docs/patches/v6.3.0-max-fps-backend.md) · **Included in Git tag:** `v6.4.0`

### Changed
- **OBS WebSocket RPC Storm Eliminated (>99% fewer RPCs):** `ObsWebsocketBackend` now serves event-backed cached snapshots (`RecordStateChanged`, `StreamStateChanged`, `ReplayBufferStateChanged`, `InputMuteStateChanged`, `InputCreated`/`Removed`/`NameChanged`) with deduplicated 45s reconciliation, 5s `GetStats` cadence, and active-capture-only WASAPI bounce logging.
- **Lightweight Desktop Widget Endpoint:** Added `GET /api/widget-status` with gameplay TTL-cached storage and clip summary (zero `listClips(50)` SQLite scans or heavy scanner/fpsGuard payloads per poll).
- **Mode-Aware OCR Pipeline (~88% fewer in-match pixels):**
  - `scripts/ow2-ocr-worker.ps1`: sets `BelowNormal` priority + last-core affinity (top 2 logical CPUs on ≥6-thread systems), crops targeted HUD strips via `BitmapTransform.Bounds` (`match` at 1× native, `pre` at 2× targeted strips, `full1x` safety net) with full-frame coordinate remapping and `reqId` / `pid` / `ocrMs` instrumentation.
  - `controller/src/services/matchDetector.ts`: sets `PRIORITY_BELOW_NORMAL` from Node, async `fs.promises.writeFile`, discards stale timed-out responses via `reqId`, tunes cadence (Practice Range `3s → 10s`, Menu/Queue `3s → 5s`, In-Match `14s`), adds optional `maxFpsSuspendOcrInMatch`, and fixes no-HUD failsafe to true monotonic `180s` (was ~6 min).
- **Zero-Spawn In-Game Process Watcher:** `controller/src/services/gameWatcher.ts` extracts the game PID once via `parseTasklistCsvWithPids` and checks `process.kill(pid, 0)` while active (0 `tasklist.exe` spawns mid-match), treating enumeration errors as `null` (unknown) instead of empty lists.
- **Deferred Mid-Match `ffprobe` & Streaming `PresentMon`:** Defers `ffprobe` on 5-min splits while a game is active (flushed on `game.exited`), blocks `FpsGuardService` from spawning `nvidia-smi` / CIM while gaming (preserving `null` for unsupported `-` counters and `'N/A'` / `'Insufficient data'` initial grade), and replaces 900ms full-CSV reparse/sort in `presentMonSidecar.ts` with incremental line ingestion + single completion sort.

### Fixed
- Eliminated `MonitorWidget` / `PerfLogger` visibility coupling bug via decoupled `TelemetryService.cs` + `SharedRtssReader` (`desktop-apps`).
- Upgraded `PerfLogger.cs` with 5s pre-drop ring buffer, rolling tracked-process CPU attribution, `Stopwatch`-timed drop deltas without `<40 MB` blind spot, and 30s gameplay write buffering.
- Migrated WinMM `MicHypeMonitor` from `CALLBACK_FUNCTION` to deadlock-safe `CALLBACK_EVENT` + dedicated `BelowNormal` thread.

---

## [6.2.0] — 2026-12-14

**Git tag:** `v6.2.0` (`a88e9ff`) · **Baseline Verified Live**

### Added
- Match-Parent → Expandable Clip-Child SQLite hierarchy (`matches` table, 31-map OW2 catalog, 25s segment clustering, 30s `finalizing` grace window).
- Studio UI v6 Astra Matte Charcoal Console (`MatchSidebar`, `AudioRack` 4-track isolated stem audition, `PrecisionTimeline`, `ReelBuilderView`, `CaptureGuardView`).
- Audio Emotion DSP (`audioEmotionScanner.ts`) + native WinMM `MicHypeMonitor` (`Laugh` / `Rage` / `Hype`).
- Idle-only guards (`202 DEFERRED_GAME_ACTIVE`) on `/thumb`, `/filmstrip`, `/proxy`, `/stream` MKV remux, and `/waveform`.
- Solid opaque `DISPLAY2` 2nd-monitor widget + native C# `PerfLogger` + Focus-Steal autopsy (`42/42` controller tests PASS).
