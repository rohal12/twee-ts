/**
 * The growth-ratio helper the linear-time tests share (helpers/growth.ts). The size a test gives is where it starts:
 * a runner fast enough to finish that size under the shortest time it can measure must not fail the test (#436, the
 * word-count failure of release run 38136948270), and the ratio is still measured, never skipped.
 */
import { describe, it, expect } from 'vitest';
import { growth, LINEAR_GROWTH, now, TIMES_CPU } from './helpers/growth.js';

/**
 * Runs for `ms` milliseconds on the clock growth() times with: work whose time is the size of its input, on any
 * machine. It spins on the clock rather than sleeping, because a sleep on Windows lasts a whole timer tick (about
 * 15 ms) whatever was asked for.
 */
function blockFor(ms: number): number {
  const end = now() + ms;
  let spins = 0;
  while (now() < end) spins++;
  return spins;
}

/** Blocks this thread for `ms` milliseconds without running, as when it waits for a core. */
function waitFor(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

describe('growth', () => {
  it('doubles a size whose smaller input runs too fast to time, and measures the ratio', () => {
    const sizes: number[] = [];
    const ratio = growth(
      (n) => {
        sizes.push(n);
        return n;
      },
      (n) => {
        blockFor(n / 100);
      },
      1,
    );
    expect(ratio).toBeGreaterThan(1);
    expect(ratio).toBeLessThan(LINEAR_GROWTH);
    // Size 1 takes 0.01 ms, far under the 5 ms minimum: larger sizes were tried.
    expect(sizes.slice(0, 2)).toEqual([1, 4]);
    expect(Math.max(...sizes)).toBeGreaterThan(4);
  });

  it('keeps the size it was given when that is long enough to time', () => {
    const sizes: number[] = [];
    growth(
      (n) => {
        sizes.push(n);
        return n;
      },
      (n) => {
        blockFor(n);
      },
      6,
    );
    expect(sizes).toEqual([6, 24]);
  });

  it('times the smaller input over as long a window as the larger one, after a run of each', () => {
    const runs = new Map<number, number>();
    growth(
      (n) => n,
      (n) => {
        runs.set(n, (runs.get(n) ?? 0) + 1);
        blockFor(n);
      },
      6,
    );
    // One untimed run each, then three rounds: the smaller input four times in a row, the larger once.
    expect([...runs]).toEqual([
      [6, 13],
      [24, 4],
    ]);
  });

  // A loaded machine (other test workers) keeps the thread off a core for part of a longer window more often than
  // for all of a shorter one: on the wall clock that counted as the larger input's work (#436, 2026-10-27).
  it.skipIf(!TIMES_CPU)('leaves out time the thread spends waiting rather than running', () => {
    const ratio = growth(
      (n) => n,
      (n) => {
        blockFor(n);
        if (n > 6) waitFor(100);
      },
      6,
    );
    expect(ratio).toBeLessThan(LINEAR_GROWTH);
  });

  // Known durations isolate the helper from JIT, allocation and large-string effects. blockFor() stops at the first
  // clock reading past its end, so a run that loses its core near the end overshoots by up to a scheduler slice
  // (Windows: about 15 ms, more on a loaded runner). At 3 ms and 6 ms that overshoot alone moved the ratios across
  // LINEAR_GROWTH both ways in CI (7.8 for quadratic work, 8.6 to 11.6 for linear work, and 5 s timeouts). At these
  // durations a slice is a small part of every timing, and the work stays under a second per run.
  it('tells quadratic work from linear work', { timeout: 30_000 }, () => {
    // 25 ms and 400 ms: the smaller timing would need 25 ms of overshoot in every round to fall under LINEAR_GROWTH.
    expect(
      growth(
        (n) => n,
        (n) => blockFor(n * n),
        5,
      ),
    ).toBeGreaterThan(LINEAR_GROWTH);
    // 40 ms and 160 ms: the larger timing would need 160 ms of overshoot in every round to reach LINEAR_GROWTH.
    expect(
      growth(
        (n) => n,
        (n) => blockFor(n),
        40,
      ),
    ).toBeLessThan(LINEAR_GROWTH);
  });

  it('gives up, saying so, when no size it tries takes long enough', () => {
    expect(() =>
      growth(
        (n) => n,
        () => undefined,
        1,
      ),
    ).toThrow('the input of size 4096 (1 doubled 12 times) takes under 5 ms');
  });
});
