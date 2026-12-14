import path from 'node:path';
import type { ZeroFrameSettings } from '../types.js';

export const OBS_PASSWORD_MASK = '••••••••';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isMutatingHttpMethod(method: string): boolean {
  return MUTATING_METHODS.has(String(method || '').toUpperCase());
}

function stripIpv6Brackets(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseStrictIpv4(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const parts = [match[1], match[2], match[3], match[4]];
  // Reject leading-zero octal-style IPv4 octets (e.g. 0177.0.0.1)
  if (parts.some((p) => p.length > 1 && p.startsWith('0'))) {
    return null;
  }
  const nums = parts.map((p) => Number.parseInt(p, 10));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function isLoopbackHostname(rawHost: string): boolean {
  const host = stripIpv6Brackets(rawHost).toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') {
    return true;
  }
  const ipv4 = parseStrictIpv4(host);
  return ipv4 !== null && ipv4[0] === 127;
}

/**
 * Strictly validates browser `Origin` headers against loopback origins only
 * (`http://127.0.0.1[:port]`, `http://localhost[:port]`, `http://[::1][:port]`).
 * Rejects `null`, external domains, LAN peers, and non-HTTP schemes.
 */
export function isAllowedLoopbackOrigin(origin: string): boolean {
  const trimmed = String(origin ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Validates HTTP `Host` header against loopback addresses to block DNS-rebinding attacks.
 */
export function isAllowedLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(`http://${trimmed}`);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Allows loopback, RFC 1918 private LAN IPv4, Tailscale CGNAT (100.64.0.0/10),
 * IPv6 ULA/Tailscale (fc00::/7), Tailscale MagicDNS (*.ts.net), local mDNS (*.local / *.lan / *.home.arpa),
 * and single-label homelab hostnames (e.g. `tarun-legion-ubuntu`, `thinkstation-p3`).
 * Blocks public IPs, cloud metadata (169.254.169.254), decimal/hex IP tricks, and public domains.
 */
export function isAllowedLocalLanOrTailscaleHost(rawHost: string): boolean {
  const host = stripIpv6Brackets(String(rawHost ?? '')).toLowerCase();
  if (!host || host.length > 253) return false;

  // Reject whitespace, URL delimiters, and control chars
  if (/[\s/?#@\\]/.test(host)) return false;

  if (isLoopbackHostname(host)) return true;

  // Reject numeric-only or hex integer IP bypass forms (e.g. 2852039166 or 0x7f000001)
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return false;
  }

  // Dotted IPv4 check
  if (/^[\d.]+$/.test(host)) {
    const ipv4 = parseStrictIpv4(host);
    if (!ipv4) return false;
    const [a, b] = ipv4;
    // RFC 1918 private networks
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    // Tailscale CGNAT (100.64.0.0/10)
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  // IPv6 check: allow only loopback (checked above) and ULA / Tailscale fc00::/7
  if (host.includes(':')) {
    return /^[0-9a-f:]+$/.test(host) && (host.startsWith('fc') || host.startsWith('fd'));
  }

  // Validate RFC-1123 hostname syntax
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes('..')) {
    return false;
  }

  // Tailscale MagicDNS & local network zones
  if (host.endsWith('.ts.net') || host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home.arpa')) {
    return true;
  }

  // Single-label local homelab hostnames (e.g. tarun-legion-ubuntu, thinkstation-p3)
  if (!host.includes('.')) {
    if (host === 'metadata') return false;
    return /^[a-z][a-z0-9-]{0,62}$/.test(host);
  }

  return false;
}

export function validateStreamKitUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Stream Kit URL must not be empty.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid Stream Kit URL: '${trimmed}'.` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Stream Kit URL must use http:// or https://.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Stream Kit URL must not embed credentials.' };
  }
  if (!isAllowedLocalLanOrTailscaleHost(parsed.hostname)) {
    return {
      ok: false,
      error: `Stream Kit host '${parsed.hostname}' is blocked by SSRF policy (loopback, private LAN, or Tailscale hosts only).`,
    };
  }
  return { ok: true, url: parsed };
}

export function validateSrtHost(
  rawHost: string,
  opts?: { allowExternal?: boolean },
): { ok: true; host: string } | { ok: false; error: string } {
  const host = String(rawHost ?? '').trim();
  if (!host) {
    return { ok: false, error: 'SRT host is required.' };
  }
  if (/[\s/?#@:\\]/.test(host)) {
    return {
      ok: false,
      error: `Invalid SRT host '${host}': host must not contain URL delimiters, ports, or whitespace.`,
    };
  }
  if (!/^[A-Za-z0-9.-]{1,253}$/.test(host) || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return { ok: false, error: `Invalid SRT host format: '${host}'.` };
  }

  const allowExternal =
    Boolean(opts?.allowExternal) ||
    String(process.env.ZEROFRAME_ALLOW_EXTERNAL_SRT ?? '').toLowerCase() === 'true';

  if (!allowExternal && !isAllowedLocalLanOrTailscaleHost(host)) {
    return {
      ok: false,
      error: `SRT host '${host}' is blocked: only private LAN, Tailscale, or loopback hosts are allowed unless allowExternal is explicitly enabled.`,
    };
  }

  return { ok: true, host };
}

export function validateObsWsUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    return { ok: false, error: 'OBS WebSocket URL must not be empty.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid OBS WebSocket URL: '${trimmed}'.` };
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return { ok: false, error: 'OBS WebSocket URL must use ws:// or wss://.' };
  }
  if (!isAllowedLocalLanOrTailscaleHost(parsed.hostname)) {
    return {
      ok: false,
      error: `OBS WebSocket host '${parsed.hostname}' must be loopback, private LAN, or Tailscale.`,
    };
  }
  return { ok: true, url: trimmed };
}

/**
 * Windows-safe, case-insensitive, trailing-separator-safe path containment check.
 * Blocks sibling-directory prefix bypasses (e.g. `ZeroFrame-Backup` vs `ZeroFrame`).
 */
export function isPathInsideRoot(rootDir: string, candidatePath: string): boolean {
  if (!rootDir || !candidatePath) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(candidatePath);

  if (process.platform === 'win32') {
    const rel = path.win32.relative(resolvedRoot.toLowerCase(), resolvedTarget.toLowerCase());
    return rel !== '' && !rel.startsWith('..') && !path.win32.isAbsolute(rel);
  }

  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function normalizeNtfyUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  // Bare topic name -> default ntfy.sh server
  return `https://ntfy.sh/${trimmed.replace(/^\/+/, '')}`;
}

/**
 * Validates an ntfy.sh topic slug or full server/topic URL.
 * Allows https:// public or self-hosted ntfy, or http:// strictly on loopback/private LAN/Tailscale.
 * Blocks embedded credentials and cloud metadata IPs.
 */
export function validateNtfyUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return { ok: true, url: '' };

  if (!/^https?:\/\//i.test(trimmed)) {
    if (!/^[A-Za-z0-9._-]{3,80}$/.test(trimmed)) {
      return {
        ok: false,
        error: 'ntfy topic must be 3–80 alphanumeric/hyphen/underscore characters or a full https:// URL.',
      };
    }
    return { ok: true, url: normalizeNtfyUrl(trimmed) };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid ntfy URL format.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Put ntfy credentials in the Bearer Token field instead of the URL.' };
  }
  if (parsed.protocol === 'http:' && !isAllowedLocalLanOrTailscaleHost(parsed.hostname)) {
    return { ok: false, error: 'ntfy URL must use https:// (http:// is allowed only for local LAN/Tailscale servers).' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'ntfy URL must use https:// or http://.' };
  }
  if (parsed.hostname === '169.254.169.254' || parsed.hostname === 'metadata.google.internal') {
    return { ok: false, error: 'Metadata host is blocked.' };
  }
  if (!parsed.pathname || parsed.pathname === '/') {
    return { ok: false, error: 'ntfy URL must include a topic path (e.g. https://ntfy.sh/my-topic).' };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Strictly validates a Discord Webhook URL (`https://[ptb.|canary.]discord[app].com/api/webhooks/<id>/<token>`).
 */
export function validateDiscordWebhookUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return { ok: true, url: '' };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid Discord Webhook URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Discord Webhook URL must use https://.' };
  }
  const host = parsed.hostname.toLowerCase();
  const allowedHosts = new Set([
    'discord.com',
    'discordapp.com',
    'ptb.discord.com',
    'canary.discord.com',
  ]);
  if (!allowedHosts.has(host)) {
    return { ok: false, error: 'Discord Webhook URL must point to discord.com or discordapp.com.' };
  }
  if (!/^\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9._-]+\/?$/.test(parsed.pathname)) {
    return {
      ok: false,
      error: 'Discord Webhook URL must match https://discord.com/api/webhooks/<id>/<token>.',
    };
  }
  return { ok: true, url: parsed.toString() };
}

export function sanitizeSettingsForApi(
  settings: ZeroFrameSettings,
): ZeroFrameSettings & {
  obsWsPasswordSet: boolean;
  queueAlertNtfyUrlSet: boolean;
  queueAlertNtfyTokenSet: boolean;
  queueAlertDiscordWebhookSet: boolean;
} {
  const obsWsPasswordSet = Boolean(settings.obsWsPassword && settings.obsWsPassword.length > 0);
  const queueAlertNtfyUrlSet = Boolean(settings.queueAlertNtfyUrl && settings.queueAlertNtfyUrl.length > 0);
  const queueAlertNtfyTokenSet = Boolean(settings.queueAlertNtfyToken && settings.queueAlertNtfyToken.length > 0);
  const queueAlertDiscordWebhookSet = Boolean(
    settings.queueAlertDiscordWebhookUrl && settings.queueAlertDiscordWebhookUrl.length > 0,
  );
  return {
    ...settings,
    obsWsPassword: obsWsPasswordSet ? OBS_PASSWORD_MASK : '',
    obsWsPasswordSet,
    queueAlertNtfyUrl: queueAlertNtfyUrlSet ? OBS_PASSWORD_MASK : '',
    queueAlertNtfyUrlSet,
    queueAlertNtfyToken: queueAlertNtfyTokenSet ? OBS_PASSWORD_MASK : '',
    queueAlertNtfyTokenSet,
    queueAlertDiscordWebhookUrl: queueAlertDiscordWebhookSet ? OBS_PASSWORD_MASK : '',
    queueAlertDiscordWebhookSet,
  };
}
