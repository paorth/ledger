import { useEffect, useRef, useState } from 'react';
import { formatCents } from '../lib/money';

interface Props {
  cents: number;
  className?: string;
  /** Milliseconds. Kept short — this is information, not a slot machine. */
  duration?: number;
}

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Counts up to a figure on mount and animates between values on change.
 *
 * It always animates from the PREVIOUS value, not from zero, so a balance
 * changing by $12 reads as a small nudge rather than a full re-roll — the
 * motion carries the size of the change.
 */
export default function AnimatedNumber({ cents, className = '', duration = 700 }: Props) {
  const [display, setDisplay] = useState(cents);
  const fromRef = useRef(cents);
  const frameRef = useRef(0);

  useEffect(() => {
    const from = fromRef.current;
    const to = cents;
    fromRef.current = cents;

    if (from === to) return;
    if (prefersReducedMotion()) { setDisplay(to); return; }

    // Scale duration with distance so tiny changes settle fast.
    const magnitude = Math.min(1, Math.abs(to - from) / 500_00);
    const ms = Math.max(220, duration * (0.45 + 0.55 * magnitude));

    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / ms);
      // easeOutExpo — fast out of the gate, gentle landing.
      const eased = t === 1 ? 1 : 1 - Math.pow(2, -10 * t);
      setDisplay(Math.round(from + (to - from) * eased));
      if (t < 1) frameRef.current = requestAnimationFrame(tick);
    };

    frameRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameRef.current);
  }, [cents, duration]);

  return (
    <span className={className} aria-label={formatCents(cents)}>
      <span aria-hidden="true">{formatCents(display)}</span>
    </span>
  );
}
