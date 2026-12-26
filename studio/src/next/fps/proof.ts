/** The result as a picture to send to friends. Only measured numbers, and how they were measured. */
import type { GameCost } from './data';
import { gameLabel } from './todo';

export async function drawProof(games: GameCost[], pc: string): Promise<Blob> {
  const list = games.slice(0, 3);
  const W = 1200;
  const H = 210 + list.length * 170 + 70;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d')!;
  const css = getComputedStyle(document.documentElement);
  const body = css.getPropertyValue('--body') || 'sans-serif';
  const head = css.getPropertyValue('--head') || body;
  const say = (t: string, x: number, y: number, font: string, fill: string, align: CanvasTextAlign = 'left') => { g.font = font; g.fillStyle = fill; g.textAlign = align; g.fillText(t, x, y); };
  g.fillStyle = '#151718';
  g.fillRect(0, 0, W, H);
  say('My FPS with and without recording', 60, 90, `500 46px ${head}`, '#f3f1ec');
  if (pc) say(pc, 60, 132, `400 24px ${body}`, '#a9a69f');
  list.forEach((x, i) => {
    const y = 200 + i * 170;
    const lost = ((x.off - x.on) / x.off) * 100;
    say(gameLabel(x.game), 60, y, `600 28px ${body}`, '#f3f1ec');
    say(lost < 0.5 ? 'No loss' : `−${lost.toFixed(1)} %`, W - 60, y, `600 34px ${head}`, '#f3f1ec', 'right');
    const bar = (name: string, v: number, fill: string, top: number) => {
      const full = W - 60 - 260 - 100;
      say(name, 60, top + 27, `400 22px ${body}`, '#c9c6bf');
      g.fillStyle = fill;
      g.fillRect(260, top, full * (v / x.off), 38);
      say(String(Math.round(v)), 260 + full * (v / x.off) + 14, top + 29, `600 26px ${body}`, '#f3f1ec');
    };
    bar('Not recording', x.off, '#3987d6', y + 20);
    bar('Recording', x.on, '#e07b39', y + 68);
  });
  const n = list.reduce((a, x) => a + x.tests, 0);
  say(`Average of ${n} ordinary ${n === 1 ? 'match' : 'matches'}, counted by ZeroFrame on this PC.`, 60, H - 45, `400 20px ${body}`, '#a9a69f');
  return new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error('The picture could not be made.'))), 'image/png'));
}
