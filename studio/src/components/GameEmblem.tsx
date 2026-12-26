// ZeroFrame Studio — original, multi-layered per-game emblems (hand-authored vector artwork).
// None of these trace or reproduce any publisher trademark; they are bespoke marks evoking each
// game's genre. All four are drawn on a 48-unit grid with bold primary silhouettes so they stay
// legible at 16px, and gain fine detail layers (facets, inner rings, rays) from ~22px upward.
import { useId, useState } from 'react';
import type { CSSProperties } from 'react';
import { resolveGameTheme, type GameThemeId } from '../games/gameThemes';

/** Games for which the controller can serve the real icon extracted from the local install's .exe. */
const LOCAL_ICON_GAMES: ReadonlySet<GameThemeId> = new Set<GameThemeId>(['overwatch2', 'valorant', 'the_finals']);

/**
 * Icon URLs that failed to load (game not installed → 404, or decode error). Module-level so every
 * emblem instance — and every later mount — goes straight to the SVG emblem without re-requesting
 * or flashing a broken image.
 */
const failedLocalIconUrls = new Set<string>();

export function localGameIconUrl(id: GameThemeId): string {
  return `/api/games/icon/${id}`;
}

/** Test hook: forget recorded icon failures. */
export function resetLocalIconFailures(): void {
  failedLocalIconUrls.clear();
}

export interface GameEmblemProps {
  /** Game id, display name, short code or process hint — resolved via resolveGameTheme. */
  game?: string | null;
  size?: number;
  /** Accessible label; when omitted the emblem is decorative (aria-hidden). */
  label?: string;
  /** Soft accent glow (drop-shadow) around the emblem. */
  glow?: boolean;
  className?: string;
  style?: CSSProperties;
  /**
   * Prefer the real icon extracted from the locally installed game's .exe (OW2, Valorant, THE FINALS).
   * Defaults to true in the browser; always off during SSR. Falls back permanently to the SVG emblem
   * once the icon URL fails.
   */
  preferLocalIcon?: boolean;
}

/** Fine-detail layers render from this pixel size upward. */
const DETAIL_MIN_PX = 22;

// Aperture iris blades for the Universal emblem (6 blades, precomputed for a static SVG path).
const IRIS_PATH = (() => {
  const cx = 24;
  const cy = 25;
  const rIn = 4.2;
  const rOut = 10.4;
  const parts: string[] = [];
  for (let k = 0; k < 6; k++) {
    const a0 = ((k * 60 - 90) * Math.PI) / 180;
    const a1 = (((k + 1) * 60 - 90 + 28) * Math.PI) / 180;
    const x0 = (cx + rIn * Math.cos(a0)).toFixed(2);
    const y0 = (cy + rIn * Math.sin(a0)).toFixed(2);
    const x1 = (cx + rOut * Math.cos(a1)).toFixed(2);
    const y1 = (cy + rOut * Math.sin(a1)).toFixed(2);
    parts.push(`M${x0} ${y0} L${x1} ${y1}`);
  }
  return parts.join(' ');
})();

const IRIS_HEX = (() => {
  const pts: string[] = [];
  for (let k = 0; k < 6; k++) {
    const a = ((k * 60 - 90) * Math.PI) / 180;
    pts.push(`${(24 + 4.2 * Math.cos(a)).toFixed(2)},${(25 + 4.2 * Math.sin(a)).toFixed(2)}`);
  }
  return pts.join(' ');
})();

function OverwatchCrest({ uid, detailed }: { uid: string; detailed: boolean }) {
  const shield = `${uid}-ow-shield`;
  const rim = `${uid}-ow-rim`;
  const core = `${uid}-ow-core`;
  return (
    <>
      <defs>
        <linearGradient id={shield} x1="24" y1="3" x2="24" y2="45" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#2A3446" />
          <stop offset="1" stopColor="#0B1020" />
        </linearGradient>
        <linearGradient id={rim} x1="6" y1="6" x2="42" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFC56B" />
          <stop offset="0.55" stopColor="#FA9C1E" />
          <stop offset="1" stopColor="#C46A05" />
        </linearGradient>
        <radialGradient id={core} cx="24" cy="24" r="7" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#F0FBFF" />
          <stop offset="0.45" stopColor="#7DD3FC" />
          <stop offset="1" stopColor="#0284C7" />
        </radialGradient>
      </defs>
      {/* Layer 1 — hex shield body */}
      <path
        d="M24 3.2 L41.6 13 V29.6 L24 44.8 L6.4 29.6 V13 Z"
        fill={`url(#${shield})`}
        stroke={`url(#${rim})`}
        strokeWidth="2.6"
        strokeLinejoin="round"
      />
      {/* Layer 2 — inset energy hex */}
      {detailed && (
        <path
          d="M24 8.6 L37 15.8 V28 L24 39.4 L11 28 V15.8 Z"
          stroke="#38BDF8"
          strokeOpacity="0.38"
          strokeWidth="1"
          strokeLinejoin="round"
        />
      )}
      {/* Layer 3 — dual-wing energy arcs */}
      <path
        d="M13.2 31 C 10 25.4, 12.2 18.2, 19.6 13.6"
        stroke={`url(#${rim})`}
        strokeWidth="2.8"
        strokeLinecap="round"
      />
      <path
        d="M34.8 31 C 38 25.4, 35.8 18.2, 28.4 13.6"
        stroke={`url(#${rim})`}
        strokeWidth="2.8"
        strokeLinecap="round"
      />
      {detailed && (
        <>
          <path d="M16.6 30.4 C 14.8 26.6, 15.8 21.6, 20 18.4" stroke="#FA9C1E" strokeOpacity="0.55" strokeWidth="1.2" strokeLinecap="round" />
          <path d="M31.4 30.4 C 33.2 26.6, 32.2 21.6, 28 18.4" stroke="#FA9C1E" strokeOpacity="0.55" strokeWidth="1.2" strokeLinecap="round" />
        </>
      )}
      {/* Layer 4 — glowing core with amber containment ring */}
      {detailed && <circle cx="24" cy="24" r="8.6" fill="#38BDF8" fillOpacity="0.14" />}
      <circle cx="24" cy="24" r="6" fill={`url(#${core})`} stroke="#FA9C1E" strokeWidth={detailed ? 1.4 : 1.8} />
      {detailed && <circle cx="22.4" cy="22.2" r="1.6" fill="#FFFFFF" fillOpacity="0.85" />}
      {/* Layer 5 — rising chevron */}
      <path d="M19.2 37.2 L24 33.2 L28.8 37.2" stroke="#FA9C1E" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </>
  );
}

function ValorantReticle({ uid, detailed }: { uid: string; detailed: boolean }) {
  const body = `${uid}-val-body`;
  const blade = `${uid}-val-blade`;
  return (
    <>
      <defs>
        <linearGradient id={body} x1="24" y1="4" x2="24" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#374151" />
          <stop offset="1" stopColor="#111827" />
        </linearGradient>
        <linearGradient id={blade} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#FF7A85" />
          <stop offset="1" stopColor="#E11D3A" />
        </linearGradient>
      </defs>
      {/* Layer 1 — obsidian diamond */}
      <path d="M24 4.4 L43.6 24 L24 43.6 L4.4 24 Z" fill={`url(#${body})`} stroke="#FF4655" strokeWidth="2" strokeLinejoin="miter" />
      {/* Layer 2 — inner precision diamond */}
      {detailed && (
        <path d="M24 11.4 L36.6 24 L24 36.6 L11.4 24 Z" stroke="#FF4655" strokeOpacity="0.55" strokeWidth="1" />
      )}
      {/* Layer 3 — split crosshair ticks */}
      <g stroke="#F8FAFC" strokeWidth="2.6" strokeLinecap="butt">
        <path d="M24 9 V18" />
        <path d="M24 30 V39" />
        <path d="M9 24 H18" />
        <path d="M30 24 H39" />
      </g>
      {/* Layer 4 — kinetic blades cutting the frame */}
      <path d="M31 9.2 H37.4 L32.2 17.4 H25.8 Z" fill={`url(#${blade})`} />
      <path d="M17 38.8 H10.6 L15.8 30.6 H22.2 Z" fill={`url(#${blade})`} />
      {detailed && (
        <>
          <path d="M37.4 9.2 L32.2 17.4" stroke="#FFFFFF" strokeOpacity="0.55" strokeWidth="0.8" />
          <path d="M10.6 38.8 L15.8 30.6" stroke="#FFFFFF" strokeOpacity="0.55" strokeWidth="0.8" />
        </>
      )}
      {/* Layer 5 — center pip */}
      <circle cx="24" cy="24" r={detailed ? 2.2 : 2.6} fill="#FF4655" />
      {detailed && <circle cx="24" cy="24" r="4.4" stroke="#FF4655" strokeOpacity="0.4" strokeWidth="0.8" />}
    </>
  );
}

function FinalsTrophy({ uid, detailed }: { uid: string; detailed: boolean }) {
  const badge = `${uid}-fin-badge`;
  const gold = `${uid}-fin-gold`;
  const ray = `${uid}-fin-ray`;
  return (
    <>
      <defs>
        <linearGradient id={badge} x1="10" y1="6" x2="38" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FF5C86" />
          <stop offset="0.5" stopColor="#FF2E63" />
          <stop offset="1" stopColor="#7A0A2C" />
        </linearGradient>
        <linearGradient id={gold} x1="16" y1="14" x2="32" y2="37" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFF4B0" />
          <stop offset="0.45" stopColor="#FFD700" />
          <stop offset="1" stopColor="#C99400" />
        </linearGradient>
        <linearGradient id={ray} x1="24" y1="30" x2="24" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFD700" stopOpacity="0" />
          <stop offset="1" stopColor="#FFD700" stopOpacity="0.55" />
        </linearGradient>
      </defs>
      {/* Layer 1 — arena spotlight rays */}
      {detailed && (
        <g fill={`url(#${ray})`}>
          <path d="M24 28 L4 1 H11 Z" />
          <path d="M24 28 L20.5 0 H27.5 Z" />
          <path d="M24 28 L37 1 H44 Z" />
        </g>
      )}
      {/* Layer 2 — faceted broadcast badge */}
      <path
        d="M24 6 L38.6 12.4 L40.6 28.4 L24 44 L7.4 28.4 L9.4 12.4 Z"
        fill={`url(#${badge})`}
        stroke={`url(#${gold})`}
        strokeWidth="2.2"
        strokeLinejoin="round"
      />
      {detailed && (
        <g stroke="#FFFFFF" strokeOpacity="0.16" strokeWidth="0.8">
          <path d="M24 6 V44" />
          <path d="M9.4 12.4 L38.6 12.4" />
          <path d="M7.4 28.4 L24 22 L40.6 28.4" />
        </g>
      )}
      {/* Layer 3 — showtime trophy */}
      <path
        d="M16.6 15.2 H31.4 V19.6 C31.4 24.6 28.2 27.8 24 27.8 C19.8 27.8 16.6 24.6 16.6 19.6 Z"
        fill={`url(#${gold})`}
        stroke="#7A4A00"
        strokeWidth={detailed ? 0.8 : 0}
      />
      <path d="M16.8 17.4 H13.6 C13.6 21.8 15.4 23.4 17.8 23.6" stroke={`url(#${gold})`} strokeWidth="1.9" strokeLinecap="round" />
      <path d="M31.2 17.4 H34.4 C34.4 21.8 32.6 23.4 30.2 23.6" stroke={`url(#${gold})`} strokeWidth="1.9" strokeLinecap="round" />
      <path d="M22.2 27.6 H25.8 V31.4 H22.2 Z" fill={`url(#${gold})`} />
      <path d="M18.2 31.4 H29.8 L31.4 35.6 H16.6 Z" fill={`url(#${gold})`} />
      {detailed && (
        <>
          <path d="M24 17.6 L25 19.7 L27.3 20 L25.6 21.6 L26 23.9 L24 22.8 L22 23.9 L22.4 21.6 L20.7 20 L23 19.7 Z" fill="#FF2E63" />
          <path d="M18.6 16.6 V20.4" stroke="#FFFFFF" strokeOpacity="0.7" strokeWidth="1" strokeLinecap="round" />
        </>
      )}
    </>
  );
}

function UniversalAperture({ uid, detailed }: { uid: string; detailed: boolean }) {
  const lens = `${uid}-uni-lens`;
  return (
    <>
      <defs>
        <radialGradient id={lens} cx="24" cy="25" r="11" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#334155" />
          <stop offset="1" stopColor="#0F172A" />
        </radialGradient>
      </defs>
      {/* Layer 1 — capture frame brackets */}
      <g stroke="#38BDF8" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5.5 15 V8.5 A3 3 0 0 1 8.5 5.5 H15" />
        <path d="M33 5.5 H39.5 A3 3 0 0 1 42.5 8.5 V15" />
        <path d="M42.5 33 V39.5 A3 3 0 0 1 39.5 42.5 H33" />
        <path d="M15 42.5 H8.5 A3 3 0 0 1 5.5 39.5 V33" />
      </g>
      {/* Layer 2 — lens body */}
      <circle cx="24" cy="25" r="11" fill={`url(#${lens})`} stroke="#38BDF8" strokeWidth="1.8" />
      {/* Layer 3 — iris blades */}
      {detailed ? (
        <>
          <path d={IRIS_PATH} stroke="#7DD3FC" strokeOpacity="0.75" strokeWidth="1" strokeLinecap="round" />
          <polygon points={IRIS_HEX} fill="#020617" stroke="#22C55E" strokeWidth="1" />
          <circle cx="21.4" cy="21.6" r="1.4" fill="#FFFFFF" fillOpacity="0.7" />
        </>
      ) : (
        <circle cx="24" cy="25" r="4.4" fill="#020617" stroke="#22C55E" strokeWidth="1.6" />
      )}
      {/* Layer 4 — REC indicator */}
      <circle cx="37.6" cy="11" r={detailed ? 2.4 : 3} fill="#22C55E" />
      {detailed && <circle cx="37.6" cy="11" r="4" stroke="#22C55E" strokeOpacity="0.35" strokeWidth="1" />}
    </>
  );
}

export function GameEmblem({
  game,
  size = 24,
  label,
  glow = false,
  className,
  style,
  preferLocalIcon,
}: GameEmblemProps) {
  const theme = resolveGameTheme(game);
  const uid = `zfe${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  // Bumped when an icon fails so this instance re-renders onto the SVG emblem.
  const [, setFailTick] = useState(0);
  const detailed = size >= DETAIL_MIN_PX;
  const id: GameThemeId = theme.id;

  const isBrowser = typeof window !== 'undefined';
  const wantsLocal = isBrowser && (preferLocalIcon ?? true);
  const iconUrl = localGameIconUrl(id);
  if (wantsLocal && LOCAL_ICON_GAMES.has(id) && !failedLocalIconUrls.has(iconUrl)) {
    return (
      <img
        src={iconUrl}
        width={size}
        height={size}
        alt={label ?? theme.name}
        aria-hidden={label ? undefined : true}
        className={className}
        data-game-emblem={id}
        data-game-emblem-source="local-exe"
        decoding="async"
        draggable={false}
        onError={() => {
          failedLocalIconUrls.add(iconUrl);
          setFailTick((n) => n + 1);
        }}
        style={{
          flex: 'none',
          display: 'inline-block',
          verticalAlign: 'middle',
          width: size,
          height: size,
          objectFit: 'contain',
          borderRadius: Math.round(size * 0.22),
          border: `1px solid ${theme.accent}66`,
          boxSizing: 'border-box',
          background: 'rgba(8, 10, 16, 0.6)',
          boxShadow: glow
            ? `0 0 ${Math.max(3, Math.round(size / 5))}px ${theme.accent}88`
            : `0 0 ${Math.max(2, Math.round(size / 8))}px ${theme.accent}33`,
          ...style,
        }}
      />
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      className={className}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      data-game-emblem={id}
      style={{
        flex: 'none',
        display: 'inline-block',
        verticalAlign: 'middle',
        filter: glow ? `drop-shadow(0 0 ${Math.max(2, Math.round(size / 8))}px ${theme.accent}88)` : undefined,
        ...style,
      }}
    >
      {id === 'overwatch2' ? (
        <OverwatchCrest uid={uid} detailed={detailed} />
      ) : id === 'valorant' ? (
        <ValorantReticle uid={uid} detailed={detailed} />
      ) : id === 'the_finals' ? (
        <FinalsTrophy uid={uid} detailed={detailed} />
      ) : (
        <UniversalAperture uid={uid} detailed={detailed} />
      )}
    </svg>
  );
}

export default GameEmblem;
