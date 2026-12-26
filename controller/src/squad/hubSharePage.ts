// ZeroFrame Squad Hub — public share watch page (W2). Self-contained HTML: no scripts, no CDN, no external assets.

/** CSP sent with every share page response. No script execution at all. */
export const SHARE_PAGE_CSP = [
  "default-src 'none'",
  "media-src 'self'",
  "img-src 'self'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
  '=': '&#61;',
  '/': '&#47;',
};

const charRange = (a: number, b: number) => String.fromCharCode(a) + '-' + String.fromCharCode(b);
const STRIP_CONTROL_RE = new RegExp('[' + [charRange(0, 8), charRange(0x0b, 0x0c), charRange(0x0e, 0x1f), charRange(0x7f, 0x7f), charRange(0x2028, 0x2029)].join('') + ']', 'g');

/** Escape for HTML text AND double/single-quoted attribute contexts. Strips control characters. */
export function escapeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(STRIP_CONTROL_RE, '')
    .replace(/[&<>"'`=/]/g, (ch) => HTML_ESCAPES[ch]);
}

/** Safe filename for Content-Disposition (ASCII, no quotes / separators). */
export function safeDownloadName(title: string): string {
  const base = String(title ?? '').normalize('NFKD').replace(/[^A-Za-z0-9 _.-]/g, '').replace(/\s+/g, '_').replace(/^\.+/, '').slice(0, 80);
  return `${base || 'zeroframe-clip'}.mp4`;
}

export interface SharePageInput {
  shareToken: string;
  title: string;
  hubName: string;
  createdAt: string;
  durationSec: number | null;
  sizeBytes: number;
  /** Absolute public origin (e.g. tunnel URL) for og:url / og:video; omitted when unknown. */
  publicOrigin?: string | null;
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDuration(sec: number | null): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return '';
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const STYLE = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:#0b0d12;color:#e6e8ee;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;display:flex;flex-direction:column;align-items:center}
main{width:100%;max-width:1100px;padding:24px 16px 48px}
header{display:flex;align-items:center;gap:10px;margin-bottom:16px;color:#8b93a7;font-size:13px;letter-spacing:.04em;text-transform:uppercase}
.dot{width:8px;height:8px;border-radius:50%;background:#ff6b5a}
h1{font-size:22px;margin:14px 0 4px;word-break:break-word}
.meta{color:#8b93a7;font-size:13px}
video{width:100%;max-height:72vh;background:#000;border-radius:10px;display:block}
.actions{margin-top:16px;display:flex;gap:10px;flex-wrap:wrap}
a.btn{display:inline-block;padding:9px 16px;border-radius:8px;background:#1b2030;color:#e6e8ee;text-decoration:none;border:1px solid #2a3145}
a.btn:hover{background:#242b40}
footer{margin-top:28px;color:#5d6478;font-size:12px}
`;

export function renderSharePage(input: SharePageInput): string {
  const tokenPath = `/s/clip/${encodeURIComponent(input.shareToken)}`;
  const videoPath = `${tokenPath}/video`;
  const downloadPath = `${videoPath}?dl=1`;
  const title = escapeHtml(input.title || 'ZeroFrame clip');
  const hub = escapeHtml(input.hubName || 'ZeroFrame Squad');
  const meta = [formatDuration(input.durationSec), formatBytes(input.sizeBytes), escapeHtml(new Date(input.createdAt).toUTCString())]
    .filter(Boolean)
    .join(' · ');

  let origin: string | null = null;
  if (input.publicOrigin) {
    try {
      const u = new URL(input.publicOrigin);
      if (u.protocol === 'https:' || u.protocol === 'http:') origin = u.origin;
    } catch { /* ignore */ }
  }
  const ogAbs = origin
    ? `<meta property="og:url" content="${escapeHtml(origin + tokenPath)}">
<meta property="og:video" content="${escapeHtml(origin + videoPath)}">
<meta property="og:video:type" content="video/mp4">`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex,nofollow">
<title>${title} · ${hub}</title>
<meta property="og:title" content="${title}">
<meta property="og:type" content="video.other">
<meta property="og:site_name" content="${hub}">
<meta property="og:description" content="Clip shared from ${hub} via ZeroFrame">
${ogAbs}
<style>${STYLE}</style>
</head>
<body>
<main>
<header><span class="dot"></span><span>${hub}</span></header>
<video controls playsinline preload="metadata" src="${escapeHtml(videoPath)}"></video>
<h1>${title}</h1>
<div class="meta">${meta}</div>
<div class="actions"><a class="btn" href="${escapeHtml(downloadPath)}" download>Download MP4</a></div>
<footer>Shared with ZeroFrame Squad. This link may expire or be revoked by the owner.</footer>
</main>
</body>
</html>`;
}

export function renderInvitePage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>ZeroFrame squad invite</title>
<meta property="og:title" content="ZeroFrame squad invite">
<meta property="og:type" content="website">
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>You are invited to a squad</h1>
<div class="meta">Open ZeroFrame on your PC, go to Squad, and paste this link there.</div>
</main>
</body>
</html>`;
}

export function renderShareUnavailablePage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Clip unavailable</title>
<meta property="og:title" content="Clip unavailable">
<meta property="og:type" content="website">
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>This clip is no longer available</h1>
<div class="meta">The link expired, was revoked, or never existed.</div>
</main>
</body>
</html>`;
}
