/**
 * Hand-drawn 24px stroke icons on a consistent grid.
 *
 * Deliberately not an icon font or unicode glyphs: ◈ ☰ ▤ render differently on
 * every platform, sit off the baseline, and read as placeholder art. These are
 * 1.6px strokes, round caps, same optical weight as the type beside them.
 */

export type IconName =
  | 'home' | 'plus' | 'ledger' | 'budget' | 'accounts' | 'settings' | 'sync' | 'check';

const PATHS: Record<IconName, JSX.Element> = {
  // A balance/ledger mark rather than a house — this is the money overview.
  home: (
    <>
      <path d="M3 19h18" />
      <path d="M7 19V9.5" />
      <path d="M12 19V5" />
      <path d="M17 19v-7" />
    </>
  ),
  plus: (
    <>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </>
  ),
  ledger: (
    <>
      <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H18a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5.5A1.5 1.5 0 0 1 4 18.5z" />
      <path d="M8 8.5h7M8 12h7M8 15.5h4" />
    </>
  ),
  budget: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 4v8l5.5 3.2" />
    </>
  ),
  accounts: (
    <>
      <rect x="3" y="6" width="18" height="12" rx="2" />
      <path d="M3 10.5h18" />
      <path d="M7 14.5h3" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3v2.2M12 18.8V21M4.2 7.5l1.9 1.1M17.9 15.4l1.9 1.1M4.2 16.5l1.9-1.1M17.9 8.6l1.9-1.1" />
    </>
  ),
  sync: (
    <>
      <path d="M20 11a8 8 0 0 0-13.7-5.2L4 8" />
      <path d="M4 5v3.2h3.2" />
      <path d="M4 13a8 8 0 0 0 13.7 5.2L20 16" />
      <path d="M20 19v-3.2h-3.2" />
    </>
  ),
  check: <path d="M4.5 12.5l5 5 10-11" />,
};

interface Props {
  name: IconName;
  size?: number;
  className?: string;
}

export default function Icon({ name, size = 21, className }: Props) {
  return (
    <svg
      className={className}
      width={size} height={size} viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}
