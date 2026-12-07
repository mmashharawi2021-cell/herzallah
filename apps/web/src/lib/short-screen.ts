const SHORT_MAX = 760;

/**
 * The `short:` layout (index.css) must follow the real window height, not only the CSS height: zooming out to 72 % on
 * the shop laptop makes a 575 px window 798 CSS px high, which switched the compact POS footer off and showed fewer
 * cart lines than 80 %. Sets `data-short` on <html> when the window itself (CSS height × «حجم الواجهة») is short.
 */
export function watchShortScreen() {
  const api = window.electronAPI;
  if (!api?.getUiZoom) return; // browser: the media query alone is right
  let factor = 1;
  const apply = () => document.documentElement.toggleAttribute('data-short', window.innerHeight * factor <= SHORT_MAX);
  const follow = (state: { factor: number }) => { factor = state.factor; apply(); };
  window.addEventListener('resize', apply);
  api.onUiZoom?.(follow);
  void api.getUiZoom().then(follow).catch(() => undefined);
}
