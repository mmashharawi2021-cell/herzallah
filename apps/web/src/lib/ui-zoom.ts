import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

/**
 * «حجم الواجهة» state shared by the header button (popover) and Settings: one query key, fed by the desktop's
 * `ui:zoom` event, so a change in one place shows in the other at once. Desktop only (`window.electronAPI.setUiZoom`).
 */
export const UI_ZOOM_KEY = ['ui-zoom'] as const;

export function uiZoomSupported() {
  const api = window.electronAPI;
  return !!(api?.getUiZoom && api.setUiZoom);
}

// While the slider is dragged: one preview request in flight at a time, always for the latest value; older values
// in between are skipped (each setZoomFactor relays out the whole page — the shop laptop is old).
let inflight = false;
let pending: number | 'auto' | null = null;

async function pump(qc: QueryClient) {
  const api = window.electronAPI;
  if (inflight || !api) return;
  inflight = true;
  try {
    while (pending !== null) {
      const value = pending;
      pending = null;
      const send = api.previewUiZoom ?? api.setUiZoom;
      try { if (send) qc.setQueryData(UI_ZOOM_KEY, await send(value)); } catch { /* a preview is cosmetic */ }
    }
  } finally { inflight = false; }
}

export function useUiZoom() {
  const qc = useQueryClient();
  const supported = uiZoomSupported();
  const q = useQuery({
    queryKey: UI_ZOOM_KEY,
    queryFn: () => window.electronAPI!.getUiZoom!(),
    enabled: supported,
    staleTime: Infinity,
  });
  useEffect(() => window.electronAPI?.onUiZoom?.((state) => qc.setQueryData(UI_ZOOM_KEY, state)), [qc]);

  /** Apply now, save nothing (dragging). */
  const preview = (value: number) => {
    pending = value;
    void pump(qc);
  };
  /** Save and apply (slider released, −/+, تلقائي, the preset buttons). */
  const commit = async (preference: 'auto' | number) => {
    pending = null; // a queued preview must not land after the saved value
    const state = await window.electronAPI!.setUiZoom!(preference);
    qc.setQueryData(UI_ZOOM_KEY, state);
    return state;
  };
  return { supported, state: q.data, preview, commit };
}
