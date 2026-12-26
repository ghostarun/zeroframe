import type { FpsOptimizerItem, FpsOptimizerReport } from '../types';
import { withEncoderNames } from './encoderNames';

/** Title and reason of each PC check for players. The ids come from the controller (fpsOptimizer.ts). */
const ITEMS: Record<string, { title: string; why: string }> = {
  win_gamedvr: { title: 'Recorder built into Windows', why: 'Two recorders at once cost FPS. OBS does the recording.' },
  win_gamemode: { title: 'Windows Game Mode', why: 'Windows does less in the background while you play.' },
  win_power_plan: { title: 'Windows power plan', why: 'The processor reacts faster. Laptops keep their own plan.' },
  win_mouse_accel: { title: 'Mouse acceleration', why: 'Without it the mouse moves the same way every time.' },
  obs_gpu_encoder: { title: 'OBS records with your graphics card', why: 'The graphics card does the recording, and the preview in OBS stays off.' },
  ow2_ini_safe: { title: 'Overwatch 2: HDR and Reduce Buffering', why: 'HDR gives recordings wrong colours. Reduce Buffering is not needed together with Reflex.' },
  val_ini_safe: { title: 'Valorant: VSync and dynamic resolution', why: 'Both add delay between your mouse and the screen.' },
  spotify_hw_accel: { title: 'Spotify uses the graphics card', why: 'Switch it off in Spotify: Settings, Display, Hardware acceleration.' },
  browser_hw_accel_bg: { title: 'Browser uses the graphics card', why: 'Switch off graphics acceleration and background apps in the settings of your browser.' },
  wallpaper_engine_gpu: { title: 'Wallpaper Engine', why: 'Let it pause while another app is fullscreen.' },
};

const CONFLICTS: Record<string, { title: string; hint: string }> = {
  overwolf_outplayed: { title: 'Another game recorder is running (Overwolf or Outplayed)', hint: 'Close it while you record with ZeroFrame. Two recorders cost FPS.' },
  nvidia_overlay: { title: 'The NVIDIA overlay is on', hint: 'It can record too, and that costs FPS. NVIDIA App: Settings, Features, switch the overlay off.' },
  wallpaper_engine: { title: 'Wallpaper Engine is running', hint: 'In its settings, open Performance and let it pause while another app is fullscreen.' },
  steelseries_moments: { title: 'SteelSeries GG is running', hint: 'Check that Moments does not save clips by itself. Sonar can stay on.' },
  discord_overlay_check: { title: 'Discord is running', hint: 'For the best FPS, switch off Game Overlay and Clips in the Discord settings.' },
};

/** Values such as "HDR=1 · Preview ON" in words. */
function valueText(value: string): string {
  const text = withEncoderNames(value)
    .replace(/ui\.hardware_acceleration=false/i, 'Off')
    .replace(/\s*\((?:0|1|false|default or true)\)/gi, '')
    .replace(/HDR=1/g, 'HDR on')
    .replace(/HDR=0/g, 'HDR off')
    .replace(/ReduceBuffering\+Reflex/g, 'Reduce Buffering on together with Reflex')
    .replace(/Reduce Buffering OFF with Reflex/g, 'Reduce Buffering off')
    .replace(/VSync=ON/g, 'VSync on')
    .replace(/DynRes=ON|Dynamic Res ON/g, 'dynamic resolution on')
    .replace(/Dynamic Res OFF/g, 'dynamic resolution off')
    .replace(/Aligned \((.*)\)/, '$1')
    .replace(/SDR, No Reflex conflict|SDR · No Reflex conflict/, 'Fine')
    .replace(/HW Accel/g, 'graphics acceleration')
    .replace(/Background Apps/g, 'background apps')
    .replace(/Preview/g, 'OBS preview')
    .replace(/\s*·\s*/g, ', ')
    .replace(/\b(?:ON|Enabled)\b/g, 'on')
    .replace(/\b(?:OFF|Disabled)\b/g, 'off')
    .replace(/^\((.*)\)?$/, '')
    .replace(/^Not installed$/, 'Not set up yet');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function optimizerItemText(item: Pick<FpsOptimizerItem, 'id' | 'title' | 'detail' | 'currentValue' | 'recommendedValue'>) {
  const known = ITEMS[item.id];
  return {
    title: known?.title ?? item.title,
    why: known?.why ?? item.detail,
    now: valueText(item.currentValue),
    better: valueText(item.recommendedValue),
  };
}

export function overlayConflictText(conflict: { id: string; title: string; actionHint: string }) {
  return CONFLICTS[conflict.id] ?? { title: conflict.title, hint: conflict.actionHint };
}

/** Settings of Overwatch 2 and Valorant that ZeroFrame only looks at. The ids come from routes/system.ts. */
const GAME_CHECKS: Record<string, { title: string; hint: string }> = {
  ow2_hdr_mismatch: { title: 'Overwatch 2: HDR is on', hint: 'Recordings get wrong colours. Switch HDR off in the video settings of the game.' },
  ow2_reduce_buffering_reflex: { title: 'Overwatch 2: Reduce Buffering is on together with Reflex', hint: 'Switch Reduce Buffering off in the video settings and keep NVIDIA Reflex on.' },
  ow2_dolby_atmos: { title: 'Overwatch 2: Dolby Atmos is on', hint: 'Use only one kind of surround sound: Atmos in the game or the one of your headset software.' },
  ow2_clean: { title: 'Overwatch 2: fine', hint: 'HDR is off and nothing slows the game down.' },
  val_vsync_on: { title: 'Valorant: VSync is on', hint: 'It limits your FPS and adds delay. Switch it off in the video settings of the game.' },
  val_windowed: { title: 'Valorant runs in a window', hint: 'Choose Windowed Fullscreen or Fullscreen in the video settings of the game.' },
  val_dyn_res: { title: 'Valorant: dynamic resolution is on', hint: 'The picture gets blurry in fights. Switch it off in the video settings of the game.' },
  val_clean: { title: 'Valorant: fine', hint: 'VSync, window mode and dynamic resolution are off.' },
};

export function gameCheckText(finding: { id: string; title: string; recommendation: string }) {
  return GAME_CHECKS[finding.id] ?? { title: finding.title, hint: finding.recommendation };
}

/** "6 of 7 fine", from the checks that gave an answer. */
export function optimizerScoreText(report: Pick<FpsOptimizerReport, 'items'>): string {
  const checked = report.items.filter((item) => item.status !== 'skipped');
  return `${checked.filter((item) => item.status === 'optimal').length} of ${checked.length} fine`;
}