import { describe, expect, it } from 'vitest';
import {
  clampUiZoom, isUiZoomPreference, stepUiZoom, uiZoomFor, UI_DESIGN_AREA, UI_ZOOM_BUTTON_STEP, UI_ZOOM_CHOICES, UI_ZOOM_SLIDER_MAX,
  UI_ZOOM_SLIDER_MIN,
} from '../src/ui-zoom';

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

describe('interface size slider (60 % – 120 %)', () => {
  it('keeps every value saved by older versions valid', () => {
    for (const v of UI_ZOOM_CHOICES) expect(isUiZoomPreference(v)).toBe(true);
    expect(UI_ZOOM_CHOICES).toEqual(['auto', 0.9, 1, 1.1]);
  });

  it('accepts any two-decimal size from 0.60 to 1.20', () => {
    expect(UI_ZOOM_SLIDER_MIN).toBe(0.6);
    expect(UI_ZOOM_SLIDER_MAX).toBe(1.2);
    for (const v of [0.6, 0.61, 0.65, 0.7, 0.72, 0.75, 0.85, 0.99, 1.05, 1.19, 1.2]) expect(isUiZoomPreference(v)).toBe(true);
    // every 1 % step of the slider, computed the way the slider computes it
    for (let pct = 60; pct <= 120; pct++) expect(isUiZoomPreference(pct / 100)).toBe(true);
    expect(isUiZoomPreference(0.1 + 0.62)).toBe(true); // 0.72 with float noise
  });

  it('rejects sizes outside [0.60, 1.20], finer than 1 %, or not numbers', () => {
    for (const v of [0.59, 0.5, 0, -1, 1.21, 1.3, 2, 0.655, 0.721, NaN, Infinity, -Infinity, '0.8', null, undefined, {}, [0.8], true]) {
      expect(isUiZoomPreference(v)).toBe(false);
    }
  });

  it('applies a fixed slider size as is, on any screen', () => {
    expect(uiZoomFor(workArea(1366, 768, 1.25), 0.65)).toBe(0.65);
    expect(uiZoomFor(workArea(1920, 1080, 1), 1.2)).toBe(1.2);
    expect(uiZoomFor(workArea(1366, 768, 1.25), 0.6)).toBe(0.6);
  });

  it('falls back to the automatic size for an invalid stored number (never below 80 % on auto)', () => {
    expect(uiZoomFor(workArea(1366, 768, 1.25), 0.3 as never)).toBe(0.8);
    expect(uiZoomFor(workArea(1920, 1080, 1), 5 as never)).toBe(1);
  });

  it('clamps and rounds slider and button values', () => {
    expect(clampUiZoom(0.4)).toBe(0.6);
    expect(clampUiZoom(1.5)).toBe(1.2);
    expect(clampUiZoom(0.724)).toBe(0.72);
    expect(clampUiZoom(0.7 + 0.05)).toBe(0.75);
    expect(clampUiZoom(NaN)).toBe(1);
    expect(stepUiZoom(0.8, -1)).toBe(0.75);
    expect(stepUiZoom(0.8, 1)).toBe(0.85);
    expect(stepUiZoom(0.62, -1)).toBe(0.6);
    expect(stepUiZoom(1.18, 1)).toBe(1.2);
    expect(UI_ZOOM_BUTTON_STEP).toBe(0.05);
    for (let pct = 60; pct <= 120; pct++) expect(isUiZoomPreference(stepUiZoom(pct / 100, 1))).toBe(true);
  });
});
