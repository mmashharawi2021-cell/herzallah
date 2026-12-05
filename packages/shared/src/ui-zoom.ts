/**
 * Interface size of the desktop window ("حجم الواجهة"). The layout is designed for a 1280 × 720 CSS-pixel area or more.
 * On a small or zoomed screen (e.g. a 1366 × 768 laptop with Windows set to 125 %, which leaves about 1093 × 575)
 * `auto` shrinks the page just enough to give it that area back — at most down to 80 %, which on such a screen still
 * renders the 16 px base font at about 16 physical pixels. The owner can also pick a fixed size: one of the presets
 * (90 / 100 / 110 %) or any value of the slider between 60 % and 120 % in 1 % steps (two decimals, e.g. 0.65, 0.72).
 */
export type UiZoomPreference = 'auto' | number;

/** The settings buttons (unchanged since v1.3.1). Values saved by older versions are all valid slider values too. */
export const UI_ZOOM_CHOICES: readonly UiZoomPreference[] = ['auto', 0.9, 1, 1.1];
export const UI_DESIGN_AREA = { width: 1280, height: 720 } as const;
/** Floor of the automatic size only; a fixed size may go lower (slider). */
export const UI_ZOOM_MIN = 0.8;
/** Range of a fixed size chosen with the slider. */
export const UI_ZOOM_SLIDER_MIN = 0.6;
export const UI_ZOOM_SLIDER_MAX = 1.2;
/** Slider step (1 %) and the «−» / «+» buttons' step (5 %). */
export const UI_ZOOM_SLIDER_STEP = 0.01;
export const UI_ZOOM_BUTTON_STEP = 0.05;

const EPS = 1e-9;

/** 'auto', or a finite number in [0.60, 1.20] with at most two decimals. */
export function isUiZoomPreference(v: unknown): v is UiZoomPreference {
  if (v === 'auto') return true;
  if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  if (v < UI_ZOOM_SLIDER_MIN - EPS || v > UI_ZOOM_SLIDER_MAX + EPS) return false;
  return Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;
}

/** Any number → the nearest valid fixed size (rounded to 1 %, clamped to the slider range). */
export function clampUiZoom(v: number): number {
  if (!Number.isFinite(v)) return 1;
  const pct = Math.min(UI_ZOOM_SLIDER_MAX * 100, Math.max(UI_ZOOM_SLIDER_MIN * 100, Math.round(v * 100)));
  return pct / 100;
}

/** «−» / «+»: move the current size by `steps` × 5 %, starting from the factor actually shown (also when on auto). */
export function stepUiZoom(currentFactor: number, steps: number): number {
  return clampUiZoom(currentFactor + steps * UI_ZOOM_BUTTON_STEP);
}

/** Zoom factor for a work area given in device-independent pixels (Electron `screen.workAreaSize`). */
export function uiZoomFor(workArea: { width: number; height: number }, preference: UiZoomPreference = 'auto'): number {
  if (preference !== 'auto') return isUiZoomPreference(preference) ? preference : autoZoom(workArea);
  return autoZoom(workArea);
}

function autoZoom(workArea: { width: number; height: number }): number {
  if (!(workArea.width > 0) || !(workArea.height > 0)) return 1;
  const fit = Math.min(workArea.width / UI_DESIGN_AREA.width, workArea.height / UI_DESIGN_AREA.height, 1);
  // round down to a 5 % step so the page always fits, then keep it readable
  return Math.max(UI_ZOOM_MIN, Math.floor(fit * 20) / 20);
}
