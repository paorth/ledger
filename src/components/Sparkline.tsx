interface Props {
  /** Cumulative or per-period values, oldest first. */
  values: number[];
  width?: number;
  height?: number;
  color?: string;
}

/**
 * A cumulative spend line that draws itself in.
 *
 * Deliberately unlabeled: it answers "am I spending faster than usual" at a
 * glance. Anyone who wants the actual figures is one tap away in the ledger,
 * so axes here would be noise.
 */
export default function Sparkline({
  values, width = 100, height = 28, color = 'var(--accent)',
}: Props) {
  if (values.length < 2) return null;

  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const pad = 2;

  const points = values.map((v, i) => {
    const x = pad + (i / (values.length - 1)) * (width - pad * 2);
    const y = height - pad - ((v - min) / span) * (height - pad * 2);
    return [x, y] as const;
  });

  // Catmull-Rom-ish smoothing: midpoint quadratics. Cheaper than a real spline
  // and visually indistinguishable at this size.
  const d = points.reduce((acc, [x, y], i) => {
    if (i === 0) return `M ${x.toFixed(1)} ${y.toFixed(1)}`;
    const [px, py] = points[i - 1]!;
    const mx = (px + x) / 2;
    return `${acc} Q ${px.toFixed(1)} ${py.toFixed(1)} ${mx.toFixed(1)} ${((py + y) / 2).toFixed(1)}`;
  }, '');

  const last = points[points.length - 1]!;
  // Rough path length for the draw-on animation; exactness isn't needed.
  const length = width * 1.4;

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}
         aria-hidden="true" style={{ display: 'block', overflow: 'visible' }}>
      <path
        className="spark-line"
        d={d}
        stroke={color}
        strokeDasharray={length}
        style={{ ['--spark-len' as string]: `${length}` }}
      />
      <circle cx={last[0]} cy={last[1]} r="2.4" fill={color}
              style={{ animation: 'fade 300ms 900ms both' }} />
    </svg>
  );
}
