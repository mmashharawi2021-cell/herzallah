import { useEffect, useState } from 'react';

declare const __APP_VERSION__: string | undefined;

/**
 * App version resolved dynamically:
 * - At build/dev time: injected by Vite from package.json (`__APP_VERSION__`).
 * - At desktop runtime: queries Electron's `app.getVersion()` via `window.electronAPI.getAppVersion()`.
 */
export const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.2.2';

export function useAppVersion(): string {
  const [version, setVersion] = useState<string>(APP_VERSION);

  useEffect(() => {
    if (window.electronAPI?.getAppVersion) {
      void window.electronAPI.getAppVersion().then((v) => {
        if (v) setVersion(v);
      }).catch(() => {});
    }
  }, []);

  return version;
}
