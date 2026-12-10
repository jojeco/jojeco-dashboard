/**
 * LiveBits — tiny real-data motion primitives for the v5 desktop home.
 *  - MiniSpark: inline-SVG sparkline; the newest point pings once per new sample.
 *  - AnimatedNumber: eases between successive readings (skipped under reduced motion).
 *  - tempColor: blue → green → amber → red ramp for °C readouts.
 * No chart library: these render dozens of times per frame.
 */
import { useEffect, useRef, useState } from 'react';

const reducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export function useAnimatedNumber(target: number | null, ms = 700): number | null {
  const [v, setV] = useState(target);
  const cur = useRef(target);
  useEffect(() => {
    if (target == null || cur.current == null || reducedMotion()) {
      cur.current = target;
      setV(target);
      return;
    }
    const from = cur.current;
    const start = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const k = Math.min(1, (now - start) / ms);
      const next = from + (target - from) * (1 - Math.pow(1 - k, 3));
      cur.current = next;
      setV(next);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

export function AnimatedNumber({ value, digits = 0, suffix = '' }: { value: number | null; digits?: number; suffix?: string }) {
  const v = useAnimatedNumber(value);
  return <>{v == null ? '—' : `${v.toFixed(digits)}${suffix}`}</>;
}

export function tempColor(t: number): string {
  if (t >= 85) return 'var(--v4-fault)';
  if (t >= 70) return 'var(--v4-degraded)';
  if (t >= 50) return 'var(--v4-nominal)';
  return 'var(--v4-amber)'; // Command Blue — cool
}

interface MiniSparkProps {
  values: number[];
  color?: string;
  height?: number;
  /** fixed y max (e.g. 100 for %); omit to auto-scale to the window's peak */
  max?: number;
  className?: string;
  label?: string;
}

export function MiniSpark({ values, color = 'var(--v4-amber)', height = 22, max, className, label }: MiniSparkProps) {
  const W = 100;
  const n = values.length;
  if (n < 2) {
    // Not enough history yet — flat baseline keeps the layout stable.
    return (
      <svg className={className} width="100%" height={height} viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" aria-hidden>
        <line x1="0" x2={W} y1={height - 1} y2={height - 1} stroke="var(--v4-hairline)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      </svg>
    );
  }
  const top = Math.max(max ?? 0, ...values, 1);
  const pad = 2;
  const x = (i: number) => (i / (n - 1)) * W;
  const y = (v: number) => pad + (height - pad * 2) * (1 - Math.min(v, top) / top);
  const line = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(2)},${y(v).toFixed(2)}`).join('');
  const lastY = y(values[n - 1]);
  return (
    <div className={className} style={{ position: 'relative', height }} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <svg width="100%" height={height} viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" style={{ display: 'block', overflow: 'visible' }}>
        <path d={`${line}L${W},${height}L0,${height}Z`} fill={color} fillOpacity={0.1} />
        <path d={line} fill="none" stroke={color} strokeWidth={1.4} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      </svg>
      {/* HTML dot so it stays round under preserveAspectRatio="none"; key restarts the ping on every new sample */}
      <span
        key={n + ':' + values[n - 1]}
        className="v5-spark-head"
        style={{ top: lastY, background: color, color }}
      />
    </div>
  );
}
