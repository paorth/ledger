interface Props {
  /** 0–1+. Values above 1 mean over budget and turn the arc red. */
  ratio: number;
  size?: number;
  label?: string;
  sublabel?: string;
}

/**
 * A three-quarter arc, drawn on with stroke-dashoffset.
 *
 * A ring rather than a bar because it sits beside a number rather than under
 * a row — and because a bar at this size reads as a loading indicator.
 */
export default function ArcMeter({ ratio, size = 84, label, sublabel }: Props) {
  const stroke = 7;
  const r = (size - stroke) / 2;
  const cx = size / 2;
  const cy = size / 2;

  // 270° sweep, starting bottom-left.
  const sweep = 0.75;
  const circumference = 2 * Math.PI * r;
  const arcLength = circumference * sweep;
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = arcLength * clamped;

  const over = ratio > 1;
  const close = ratio > 0.85 && ratio <= 1;
  const color = over ? 'var(--neg)' : close ? 'var(--warn)' : 'var(--pos)';

  return (
    <div style={{ position: 'relative', width: size, height: size, flex: 'none' }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}
           style={{ transform: 'rotate(135deg)' }} aria-hidden="true">
        <circle
          className="arc-track"
          cx={cx} cy={cy} r={r}
          fill="none" strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={`${arcLength} ${circumference}`}
        />
        <circle
          className="arc-value"
          cx={cx} cy={cy} r={r}
          fill="none" stroke={color} strokeWidth={stroke}
          strokeDasharray={`${filled} ${circumference}`}
          style={{ ['--arc-len' as string]: `${filled}` }}
        />
      </svg>

      <div style={{
        position: 'absolute', inset: 0,
        display: 'flex', flexDirection: 'column',
        alignItems: 'center', justifyContent: 'center',
        gap: '0.05rem',
      }}>
        {label && (
          <span className="mono" style={{
            fontSize: '0.95rem', fontWeight: 660, letterSpacing: '-0.02em',
            color: over ? 'var(--neg)' : 'var(--text)',
          }}>
            {label}
          </span>
        )}
        {sublabel && (
          <span style={{ fontSize: '0.58rem', color: 'var(--faint)', textTransform: 'uppercase', letterSpacing: '0.1em', fontWeight: 700 }}>
            {sublabel}
          </span>
        )}
      </div>
    </div>
  );
}
