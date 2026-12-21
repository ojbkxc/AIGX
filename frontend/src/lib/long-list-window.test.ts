import { describe, expect, it } from 'vitest';
import { longListWindow } from './long-list-window';

describe('longListWindow', () => {
  it('renders everything when the list is small, unmeasured or the viewport is unknown', () => {
    expect(longListWindow(0, 0, 600, 40)).toEqual({ start: 0, end: 0, padTop: 0, padBottom: 0 });
    expect(longListWindow(50, 0, 600, 40)).toEqual({ start: 0, end: 50, padTop: 0, padBottom: 0 });
    expect(longListWindow(5000, 0, 600, 0)).toEqual({ start: 0, end: 5000, padTop: 0, padBottom: 0 });
    expect(longListWindow(5000, 0, 0, 40)).toEqual({ start: 0, end: 5000, padTop: 0, padBottom: 0 });
  });

  it('renders only the visible slice plus overscan, keeping spacer heights exact', () => {
    const win = longListWindow(5000, 40 * 1000, 400, 40, 8, 200);
    expect(win.start).toBe(1000 - 8);
    expect(win.end).toBe(1000 + Math.ceil(400 / 40) + 1 + 8);
    expect(win.padTop).toBe(win.start * 40);
    expect(win.padBottom).toBe((5000 - win.end) * 40);
    expect(win.padTop + (win.end - win.start) * 40 + win.padBottom).toBe(5000 * 40);
  });

  it('clamps at the end of the list and never produces an empty window', () => {
    const win = longListWindow(1000, 99999 * 40, 400, 40, 8, 200);
    expect(win.end).toBe(1000);
    expect(win.start).toBeLessThan(1000);
    expect(win.start).toBeGreaterThanOrEqual(0);
    expect(win.padBottom).toBe(0);
  });

  it('treats negative scroll positions as the top', () => {
    const win = longListWindow(1000, -100, 400, 40, 8, 200);
    expect(win.start).toBe(0);
    expect(win.padTop).toBe(0);
  });
});
