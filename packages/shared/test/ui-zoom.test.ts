import { describe, expect, it } from 'vitest';
import { isUiZoomPreference, uiZoomFor, UI_DESIGN_AREA } from '../src/ui-zoom';

/** Work area of a screen in DIPs: physical size ÷ Windows scale, minus a 40-DIP taskbar. */
const workArea = (w: number, h: number, scale: number) => ({ width: Math.floor(w / scale), height: Math.floor(h / scale) - 40 });

describe('interface size (حجم الواجهة)', () => {
  it('keeps 100 % on screens that already give the design area', () => {
    expect(uiZoomFor(workArea(1920, 1080, 1))).toBe(1);
    expect(uiZoomFor(workArea(1920, 1080, 1.25))).toBe(1); // 1536 × 824
    expect(uiZoomFor(workArea(1600, 900, 1))).toBe(1);
  });

  it('shrinks a 1366 × 768 laptop just enough, never below 80 %', () => {
    expect(uiZoomFor(workArea(1366, 768, 1))).toBe(1); // 1366 × 728 ≥ 1280 × 720
    const z125 = uiZoomFor(workArea(1366, 768, 1.25)); // 1092 × 574
    expect(z125).toBe(0.8);
    // with 80 % the page sees about 1365 × 717 CSS px: the layout fits, and 16 px text is ~16 physical px (×1.25)
    expect(Math.round(1092 / z125)).toBeGreaterThanOrEqual(UI_DESIGN_AREA.width);
    expect(16 * z125 * 1.25).toBe(16);
    expect(uiZoomFor(workArea(1280, 720, 1))).toBe(0.9); // 1280 × 680 → 0.944, rounded down to fit
    expect(uiZoomFor(workArea(1024, 600, 1.5))).toBe(0.8); // tiny: clamped
  });

  it('always fits the work area after the 5 % rounding (or uses the 80 % floor)', () => {
    for (const [w, h, s] of [[1366, 768, 1.25], [1440, 900, 1.25], [1280, 800, 1], [1536, 864, 1.25], [1680, 1050, 1.5]] as const) {
      const area = workArea(w, h, s);
      const z = uiZoomFor(area);
      if (z > 0.8) {
        expect(area.width / z).toBeGreaterThanOrEqual(UI_DESIGN_AREA.width - 0.001);
        expect(area.height / z).toBeGreaterThanOrEqual(UI_DESIGN_AREA.height - 0.001);
      }
      expect(z).toBeGreaterThanOrEqual(0.8);
      expect(z).toBeLessThanOrEqual(1);
    }
  });

  it('honours a fixed choice and rejects anything else', () => {
    expect(uiZoomFor(workArea(1366, 768, 1.25), 1.1)).toBe(1.1);
    expect(uiZoomFor(workArea(1920, 1080, 1), 0.9)).toBe(0.9);
    expect(uiZoomFor({ width: 0, height: 0 })).toBe(1);
    expect(['auto', 0.9, 1, 1.1].every(isUiZoomPreference)).toBe(true);
    expect([0.5, 2, '1', null, 'big'].some(isUiZoomPreference)).toBe(false);
  });
});
