/** Every setting the search knows. `id` is the id of its `<S>`; the smoke test checks that each one exists. */
import type { SettingsGroup } from '../../state/shared';

export interface Setting {
  id: string;
  group: SettingsGroup | 'fps';
  label: string;
  /** Other words people type for it. */
  words: string;
  /** Not always there: then the search jumps to this line instead. */
  or?: string;
}

export const GROUPS: ReadonlyArray<{ id: SettingsGroup; name: string; about: string }> = [
  { id: 'rec', name: 'Recording', about: 'When, how big, which games, OBS' },
  { id: 'snd', name: 'Sound and webcam', about: 'Mic, Discord, noise, your camera' },
  { id: 'clp', name: 'Clips', about: 'Highlights, your name, the clip key' },
  { id: 'alr', name: 'Alerts', about: 'Match found, phone, Discord' },
  { id: 'sto', name: 'Storage', about: 'Folder, limit, make space, bring back' },
  { id: 'str', name: 'Streaming', about: 'Go live, overlay, phone remote' },
  { id: 'app', name: 'App', about: 'Keys, Windows, setup, updates' },
];

const g = (group: Setting['group'], rows: ReadonlyArray<readonly [id: string, label: string, words: string, or?: string]>): Setting[] =>
  rows.map(([id, label, words, or]) => ({ id, group, label, words, or }));

export const SETTINGS: ReadonlyArray<Setting> = [
  ...g('rec', [
    ['mode', 'What to record', 'capture mode whole session every match only clips'],
    ['watch', 'Notice when a game starts', 'game watcher detect auto start'],
    ['live', 'Record live matches only', 'match detector screen ocr'],
    ['skip', 'Leave out menus, queue, practice, Deathmatch', 'skip lobby range rules'],
    ['premap', 'Record map vote and hero bans', 'pre match'],
    ['trim', 'Cut menus off finished matches', 'auto trim'],
    ['failsafe', 'Record anyway when detection fails', 'safety fail safe'],
    ['games', 'Scene of a game', 'capture method profile overwatch valorant finals game hub how recorded'],
    ['anyapp', 'Record any other app or screen', 'window display desktop custom game'],
    ['size', 'Picture size and frame rate', 'resolution 1080p 1440p 4k fps 60 120 144 video'],
    ['quality', 'Quality', 'bitrate file size compact balanced high ultra light encoder'],
    ['format', 'File type', 'mkv mp4 format container'],
    ['obs', 'OBS connection', 'reconnect launch start install websocket status'],
    ['obspass', 'OBS password', 'websocket port', 'obs'],
    ['autoobs', 'Start OBS with ZeroFrame', 'auto start launch'],
    ['scenes', 'Scenes for your games', 'obs profile install set up'],
    ['preview', 'See what is recorded', 'live preview picture screen'],
    ['test', 'Test recording', 'try check five seconds'],
  ]),
  ...g('snd', [
    ['levels', 'Sound levels', 'volume db meter tracks full mix game discord mic loud muted'],
    ['gate-mic', 'Noise gate for your mic', 'microphone background quiet'],
    ['room-mic', 'Room of your mic', 'quiet room fan keyboard threshold tuning', 'gate-mic'],
    ['denoise', 'Remove wind and fan noise', 'mic noise suppression', 'gate-mic'],
    ['gate-discord', 'Noise gate for Discord', 'voice chat friends quiet'],
    ['room-discord', 'Room of Discord', 'threshold tuning', 'gate-discord'],
    ['webcam', 'Webcam', 'camera face cam overlay video'],
    ['camera', 'Which camera', 'webcam device', 'webcam'],
    ['camwhen', 'When the webcam is on', 'live matches', 'webcam'],
    ['camplace', 'Place and shape of the webcam', 'corner size mirror round border position', 'webcam'],
  ]),
  ...g('clp', [
    ['name', 'Your name in the game', 'player nickname battletag scoreboard kill feed'],
    ['autoscan', 'Look for moments when the game closes', 'highlights scan kills automatic'],
    ['whose', 'Whose kills are marked', 'kill feed only mine personal'],
    ['loud', 'How loud a moment must be', 'hype threshold db laugh shout audio highlight'],
    ['autoaudio', 'Listen through the sound after each match', 'audio highlights experimental'],
    ['replay', 'How long a clip is', 'replay buffer length seconds minutes'],
    ['clipkey', 'The clip key', 'hotkey f8 shortcut'],
    ['teach', 'Teach a changed game screen', 'detection trainer learn update patch'],
  ]),
  ...g('alr', [
    ['found', 'Tell me when a match is found', 'queue pop alert notification'],
    ['chime', 'Play a sound when a match is found', 'chime cue local'],
    ['front', 'Bring the game to the front', 'focus window alt tab'],
    ['away', 'Warn me before I am removed for being away', 'inactivity afk kick idle seconds'],
    ['result', 'Send the result to Discord', 'match summary win loss'],
    ['mute', 'Mute phone and Discord for now', 'silence session'],
    ['phone', 'Alerts on your phone', 'ntfy iphone android push address token test'],
    ['discord', 'Alerts in Discord', 'webhook ping mention user id test'],
    ['feedback', 'Voice or sounds while you play', 'recording started spoken feedback chime'],
    ['toasts', 'Small messages from Windows', 'toast notification popup'],
  ]),
  ...g('sto', [
    ['disk', 'What fills your storage', 'space disk used free gb drive'],
    ['files', 'Every recording, by size', 'library table sort filter largest list'],
    ['archive', 'Archive of old matches', 'backup compress shrink smaller zip 7zip save space h265 hevc'],
    ['folder', 'Clips folder', 'path location move change directory'],
    ['scan', 'Look for new and missing videos', 'rescan import folder search'],
    ['limit', 'Storage limit', 'quota max gb'],
    ['autodelete', 'Delete old matches when the limit is reached', 'automatic clean up quota'],
    ['clearpreview', 'Delete preview files', 'cache remux clean up space'],
    ['clearorig', 'Delete kept originals', 'recycle clean up space'],
    ['clearold', 'Delete old matches', 'clean up space days'],
    ['clearbig', 'Delete the largest matches', 'clean up space'],
    ['bin', 'Bring back deleted recordings', 'recently deleted restore undo recycle bin trash'],
    ['originals', 'Keep the originals', 'recycle days trim join'],
    ['backup', 'Copy of the library list', 'backup restore database'],
  ]),
  ...g('str', [
    ['tools', 'Streaming tools', 'stream kit extension overlay switch on'],
    ['target', 'Send the stream to', 'twitch youtube srt second pc lan address port streamkit'],
    ['live', 'Go live', 'start stream broadcast record', 'tools'],
    ['overlay', 'Overlay in OBS', 'browser source viewers alert preview', 'tools'],
    ['overlaystyle', 'Colour of the overlay', 'theme style coral mint gold', 'tools'],
    ['overlaytext', 'Stream title', 'overlay text', 'tools'],
    ['overlaygame', 'Game on the overlay', 'overlay text', 'tools'],
    ['screen', 'Screen your viewers see', 'scene starting soon be right back ending', 'tools'],
    ['score', 'Wins and losses on the stream', 'score counter', 'tools'],
    ['macros', 'Quick buttons', 'macro deck reset clutch', 'tools'],
    ['deck', 'Your phone as a remote', 'stream deck qr code lan wifi', 'tools'],
  ]),
  ...g('app', [
    ['hotkeyClip', 'Key: save a clip', 'hotkey shortcut f8 replay'],
    ['hotkeyRecord', 'Key: start or stop recording', 'hotkey shortcut f9'],
    ['hotkeyBookmark', 'Key: bookmark this moment', 'hotkey shortcut f10'],
    ['hotkeyCycleMode', 'Key: change what is recorded', 'hotkey shortcut mode'],
    ['windowkeys', 'Keys in this window', 'keyboard shortcuts help'],
    ['windows', 'Start with Windows', 'autostart boot desktop start menu shortcut icon'],
    ['hide', 'Hide this window', 'tray minimize background'],
    ['look', 'Look', 'theme colour background picture text size dark'],
    ['guide', 'Setup guide', 'wizard wayfinder tour help start'],
    ['version', 'Version and updates', 'update install download check'],
    ['support', 'Support file', 'logs diagnostics help bug zip'],
  ]),
  ...g('fps', [
    ['widget', 'FPS widget', 'overlay rtss monitor position colours'],
    ['obsload', 'Load of OBS', 'fps guard gpu performance'],
    ['maxfps', 'Check the screen less often in a match', 'max fps mode ocr'],
    ['optimizer', 'PC settings for more FPS', 'optimizer windows game bar hags power'],
    ['apps', 'Apps that cost FPS', 'background app impact test'],
  ]),
];

/** Every typed word must be somewhere in the setting. Settings whose name starts with the text come first. */
export function findSettings(text: string): Setting[] {
  const q = text.trim().toLowerCase();
  if (!q) return [];
  const words = q.split(/\s+/);
  const rank = (s: Setting) => {
    const name = s.label.toLowerCase();
    return name.startsWith(q) ? 0 : words.every((w) => name.includes(w)) ? 1 : 2;
  };
  return SETTINGS.filter((s) => {
    const all = `${s.label} ${s.words} ${GROUPS.find((x) => x.id === s.group)?.name ?? 'fps'}`.toLowerCase();
    return words.every((w) => all.includes(w));
  }).sort((a, b) => rank(a) - rank(b));
}
