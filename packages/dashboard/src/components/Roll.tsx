// 0.30.1: numbers roll into place like an odometer. Each digit is a wheel (0–9 twice) that turns to its digit: from
// 0 when it first appears (the last two digits make one extra turn, as on a real counter), and from the old digit to
// the new one when the number changes (up when it grew, down when it shrank). Slow and soft, with a gentle landing;
// all digits start together and land one after another from the left. Everything that isn't a digit (commas, units, "—") stays put. With
// "reduce motion" on, it is plain text.
import { useLayoutEffect, useRef } from 'react';

// Digits land left to right, like a real counter: in 0.93 the 9 settles, then the 3. The first digit lands after
// FIRST_MS, each one to its right LAND_STEP_MS later (changes: CHANGE_MS, half the step).
const FIRST_MS = 1600;
const CHANGE_MS = 1300;
const LAND_STEP_MS = 500;
/** Long numbers: the steps shrink so the last digit lands within this much after the first. */
const LAND_SPREAD_MS = 1800;
const EASE = 'cubic-bezier(.33,1,.68,1)';
const STEP = 1.1; // em per digit (the wheel's line height; .roll takes it back to 1em so nothing shifts)

const reduced = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function Wheel({ digit, extra, order, step, dir }: { digit: number; extra: boolean; order: number; step: number; dir: 'up' | 'down' }) {
  const col = useRef<HTMLSpanElement>(null);
  const pos = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = col.current;
    if (!el) return;
    const place = (p: number, ms: number, wait = 0) => {
      el.style.transition = ms ? `transform ${ms}ms ${EASE} ${wait}ms` : 'none';
      el.style.transform = `translateY(-${p * STEP}em)`;
    };
    let target: number;
    if (pos.current == null) {
      // First time: from 0, the last two digits around once more.
      place(0, 0);
      void el.offsetHeight;
      target = digit + (extra ? 10 : 0);
      place(target, FIRST_MS + order * step);
    } else {
      // A new value: keep the wheel's current digit, then turn the short way in the number's direction.
      const cur = pos.current % 10;
      if (cur === digit) return;
      if (dir === 'up') { place(cur, 0); void el.offsetHeight; target = digit > cur ? digit : digit + 10; }
      else { place(cur + 10, 0); void el.offsetHeight; target = digit < cur ? digit + 10 : digit; }
      place(target, CHANGE_MS + order * (step / 2));
    }
    pos.current = target;
    // After it lands, sit on the same digit within 0–9 (no visible change) so there is room to turn either way.
    const done = () => { if (pos.current != null && pos.current >= 10) { pos.current %= 10; place(pos.current, 0); } };
    el.addEventListener('transitionend', done, { once: true });
    return () => el.removeEventListener('transitionend', done);
  }, [digit, extra, order, step, dir]);
  return (
    <span className="roll-d" aria-hidden>
      <span ref={col} className="roll-col">{Array.from({ length: 20 }, (_, n) => <span key={n}>{n % 10}</span>)}</span>
    </span>
  );
}

/** A formatted number ("1,284", "418ms", "1.84%") whose digits roll into place. */
export function Roll({ text }: { text: string }) {
  const prev = useRef<number | null>(null);
  const value = Number(text.replace(/[^0-9.-]/g, ''));
  const dir: 'up' | 'down' = prev.current != null && Number.isFinite(value) && value < prev.current ? 'down' : 'up';
  useLayoutEffect(() => { if (Number.isFinite(value)) prev.current = value; });
  if (reduced() || !/\d/.test(text)) return <>{text}</>;
  const chars = [...text];
  const digits = chars.filter((c) => c >= '0' && c <= '9').length;
  const step = digits > 1 ? Math.min(LAND_STEP_MS, LAND_SPREAD_MS / (digits - 1)) : 0;
  let seen = 0;
  // Keyed from the right, so when a number gets a digit longer (999 → 1,000) the last digits keep their wheels.
  return (
    <span className="roll" aria-label={text}>
      {chars.map((c, i) => {
        const key = chars.length - i;
        if (c >= '0' && c <= '9') {
          seen++;
          return <Wheel key={key} digit={+c} extra={digits - seen < 2} order={seen - 1} step={step} dir={dir} />;
        }
        return <span key={key} className="roll-s" aria-hidden>{c}</span>;
      })}
    </span>
  );
}
