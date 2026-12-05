import { useEffect, useState } from 'react';

/** Desktop updater state (electron-updater in main), live. `idle` outside the desktop app. */
export function useUpdateState() {
  const [state, setState] = useState<UpdateState>({ status: 'idle' });
  useEffect(() => {
    const updater = window.electronAPI;
    if (!updater) return;
    let alive = true;
    void updater.getUpdateState().then((s) => { if (alive) setState(s); }).catch(() => undefined);
    const off = updater.onUpdateState((s) => setState(s));
    return () => { alive = false; off(); };
  }, []);
  return state;
}

const OPEN_EVENT = 'herzallah:update-dialog';

/** Opens the «تحديث جديد متاح» dialog (rendered by UpdateBanner) from anywhere, e.g. Settings → تحديث البرنامج. */
export function openUpdateDialog() {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

export function onOpenUpdateDialog(listener: () => void) {
  window.addEventListener(OPEN_EVENT, listener);
  return () => window.removeEventListener(OPEN_EVENT, listener);
}
