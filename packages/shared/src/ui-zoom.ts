/**
 * Interface size of the desktop window ("حجم الواجهة"). The layout is designed for a 1280 × 720 CSS-pixel area or more.
 * On a small or zoomed screen (e.g. a 1366 × 768 laptop with Windows set to 125 %, which leaves about 1093 × 575)
 * `auto` shrinks the page just enough to give it that area back — at most down to 80 %, which on such a screen still
 * renders the 16 px base font at about 16 physical pixels. The owner can also pick a fixed size.
 */
export type UiZoomPreference = 'auto' | 0.9 | 1 | 1.1;

export const UI_ZOOM_CHOICES: readonly UiZoomPreference[] = ['auto', 0.9, 1, 1.1];
export const UI_DESIGN_AREA = { width: 1280, height: 720 } as const;
export const UI_ZOOM_MIN = 0.8;

export function isUiZoomPreference(v: unknown): v is UiZoomPreference {
  return UI_ZOOM_CHOICES.includes(v as UiZoomPreference);
}

/** Zoom factor for a work area given in device-independent pixels (Electron `screen.workAreaSize`). */
export function uiZoomFor(workArea: { width: number; height: number }, preference: UiZoomPreference = 'auto'): number {
  if (preference !== 'auto') return preference;
  if (!(workArea.width > 0) || !(workArea.height > 0)) return 1;
  const fit = Math.min(workArea.width / UI_DESIGN_AREA.width, workArea.height / UI_DESIGN_AREA.height, 1);
  // round down to a 5 % step so the page always fits, then keep it readable
  return Math.max(UI_ZOOM_MIN, Math.floor(fit * 20) / 20);
}
