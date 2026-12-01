/**
 * Landing-page pictures: original line illustrations in the theme's ink and accent, a few KB each.
 * Each is decorative (the words beside it carry the meaning). To use a photo instead, render
 * <img src="…" alt=""> in the same slot; .picture keeps the 16:10 frame either way.
 */
const ink = 'var(--ink)';
const accent = 'var(--accent)';
const soft = 'var(--wash)';

function Frame({ children, label }: { children: React.ReactNode; label: string }) {
  return (
    <svg className="picture" viewBox="0 0 320 200" aria-hidden="true" data-label={label} fill="none" stroke={ink} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
      <rect x="0" y="0" width="320" height="200" fill={soft} stroke="none" />
      {children}
    </svg>
  );
}

/** A motorcycle: chunky tyres, engine, tank, seat. Drawn at (0,0); place with transform. */
function Motorcycle() {
  return (
    <g>
      <circle cx="0" cy="0" r="25" strokeWidth={7} />
      <circle cx="0" cy="0" r="6" fill={ink} />
      <circle cx="128" cy="0" r="25" strokeWidth={7} />
      <circle cx="128" cy="0" r="6" fill={ink} />
      <path d="M-26 -30 C-14 -40, 12 -40, 22 -30" strokeWidth={4} />
      <path d="M0 0 L34 -26 L84 -26 L100 -6 L128 0" strokeWidth={4} />
      <rect x="44" y="-22" width="34" height="24" rx="4" fill={ink} stroke="none" />
      <path d="M50 2 L20 8" strokeWidth={4} />
      <path d="M38 -28 L54 -46 L92 -46 L100 -28 Z" fill={ink} stroke="none" />
      <path d="M22 -42 L58 -42" strokeWidth={9} />
      <path d="M128 0 L108 -54 L96 -60" strokeWidth={4} />
      <path d="M104 -62 L118 -66" strokeWidth={5} />
      <circle cx="114" cy="-46" r="5" fill={accent} stroke="none" />
    </g>
  );
}

/** A rider on a motorcycle, morning sun behind. */
export function RiderPicture() {
  return (
    <Frame label="A rider on a motorcycle">
      <circle cx="236" cy="66" r="34" fill={accent} stroke="none" opacity="0.9" />
      <line x1="20" y1="170" x2="300" y2="170" opacity="0.35" />
      <g transform="translate(96 142)">
        <Motorcycle />
      </g>
      <circle cx="152" cy="40" r="11" fill={ink} stroke="none" />
      <path d="M152 52 L160 84 L140 96" strokeWidth={6} />
      <path d="M156 62 L196 80" strokeWidth={5} />
      <path d="M146 96 L162 120 L172 120" strokeWidth={5} />
    </Frame>
  );
}

/** A motorcycle with a key tag: yours once paid. */
export function OwnPicture() {
  return (
    <Frame label="A motorcycle with its key">
      <line x1="20" y1="170" x2="300" y2="170" opacity="0.35" />
      <g transform="translate(64 142)">
        <Motorcycle />
      </g>
      <path d="M232 54 L262 54 L276 72 L262 90 L232 90 Z" fill={accent} stroke="none" />
      <circle cx="242" cy="72" r="4" fill="var(--ground)" stroke="none" />
      <path d="M226 72 C214 72, 206 80, 206 92" opacity="0.6" />
      <circle cx="206" cy="100" r="8" />
      <path d="M206 108 V128 M206 120 H212 M206 126 H212" />
    </Frame>
  );
}

/** A parcel travelling between two homes. */
export function ParcelPicture() {
  return (
    <Frame label="A parcel travelling between two homes">
      <line x1="20" y1="160" x2="300" y2="160" opacity="0.35" />
      <path d="M36 160 V118 L64 96 L92 118 V160" fill="var(--ground)" />
      <rect x="56" y="134" width="16" height="26" />
      <path d="M228 160 V118 L256 96 L284 118 V160" fill="var(--ground)" />
      <rect x="248" y="134" width="16" height="26" />
      <path d="M96 120 C130 70, 190 70, 224 120" strokeDasharray="2 9" opacity="0.6" />
      <g transform="translate(136 62)">
        <path d="M0 18 L24 6 L48 18 L24 30 Z" fill={accent} stroke="none" />
        <path d="M0 18 V46 L24 58 V30 Z" fill={ink} stroke="none" />
        <path d="M48 18 V46 L24 58 V30 Z" fill={accent} stroke="none" opacity="0.75" />
        <path d="M12 12 L36 24 V34" stroke="var(--ground)" strokeWidth={3} />
      </g>
    </Frame>
  );
}

/** A phone showing money coming in. */
export function EarnPicture() {
  return (
    <Frame label="A phone showing earnings coming in">
      <line x1="20" y1="168" x2="300" y2="168" opacity="0.35" />
      <rect x="122" y="28" width="76" height="140" rx="12" fill="var(--ground)" />
      <line x1="150" y1="40" x2="170" y2="40" />
      <text x="160" y="96" textAnchor="middle" fontFamily="var(--serif)" fontSize="34" fill={ink} stroke="none">
        ₦
      </text>
      <path d="M136 140 L152 126 L164 134 L184 112" stroke={accent} strokeWidth={3.5} />
      <path d="M176 112 H184 V120" stroke={accent} strokeWidth={3.5} />
      <circle cx="78" cy="150" r="16" fill={accent} stroke="none" />
      <circle cx="96" cy="138" r="16" fill={accent} stroke="none" opacity="0.75" />
      <circle cx="238" cy="146" r="18" fill={ink} stroke="none" />
      <text x="238" y="153" textAnchor="middle" fontFamily="var(--serif)" fontSize="20" fill="var(--ground)" stroke="none">
        ₦
      </text>
    </Frame>
  );
}

/** Small icons for the steps and values. */
export function Icon({ name }: { name: 'phone' | 'sign' | 'key' | 'calendar' | 'grow' | 'eye' | 'shield' }) {
  const paths: Record<typeof name, React.ReactNode> = {
    phone: (
      <>
        <rect x="9" y="3" width="14" height="26" rx="3" />
        <line x1="14" y1="24" x2="18" y2="24" />
      </>
    ),
    sign: (
      <>
        <path d="M8 3 H20 L25 8 V29 H8 Z" />
        <path d="M12 21 L15 24 L21 16" stroke={accent} />
      </>
    ),
    key: (
      <>
        <circle cx="11" cy="16" r="6" />
        <path d="M17 16 H28 M24 16 V21 M28 16 V20" />
      </>
    ),
    calendar: (
      <>
        <rect x="4" y="7" width="24" height="21" rx="3" />
        <path d="M4 13 H28 M10 4 V9 M22 4 V9" />
        <path d="M11 20 L14 23 L21 17" stroke={accent} />
      </>
    ),
    grow: (
      <>
        <path d="M16 29 V14" />
        <path d="M16 18 C16 10, 9 8, 5 9 C5 15, 10 19, 16 18 Z" fill={accent} stroke={accent} />
        <path d="M16 14 C16 7, 22 4, 27 5 C27 11, 22 14, 16 14 Z" />
      </>
    ),
    eye: (
      <>
        <path d="M3 16 C8 8, 24 8, 29 16 C24 24, 8 24, 3 16 Z" />
        <circle cx="16" cy="16" r="4" fill={accent} stroke={accent} />
      </>
    ),
    shield: (
      <>
        <path d="M16 3 L27 7 V15 C27 22, 22 27, 16 29 C10 27, 5 22, 5 15 V7 Z" />
        <path d="M11 16 L15 20 L22 12" stroke={accent} />
      </>
    ),
  };
  return (
    <svg className="icon" viewBox="0 0 32 32" width="32" height="32" fill="none" stroke={ink} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}
