import fs from 'node:fs';
import path from 'node:path';

/** The part of Electron's `safeStorage` this module needs (Windows: DPAPI, bound to the Windows user). */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/**
 * Where the cloud-backup passphrase is remembered between restarts, so the automatic backup works right after
 * the app starts (even when the cashier works alone). Never plain text, never inside SQLite, never sent to the UI.
 */
export interface PassphraseStore {
  /** OS-level encryption is available in this run (false in tests / a browser dev session without Electron). */
  available(): boolean;
  has(): boolean;
  /** The saved passphrase, or null (none, unavailable, or unreadable — e.g. copied to another Windows user). */
  load(): string | null;
  save(passphrase: string): void;
  clear(): void;
}

/** Same contract for any secret kept outside SQLite (the Supabase key since 3.3). */
export type SecretStore = PassphraseStore;

/** The cloud-backup passphrase: at least 8 characters (shorter saved values are ignored). */
export function createSafeStoragePassphraseStore(file: string, safeStorage: SafeStorageLike): PassphraseStore {
  return createSafeStorageSecretStore(file, safeStorage, 8);
}

/** A file in Electron's userData holding only the safeStorage-encrypted bytes. Written atomically. */
export function createSafeStorageSecretStore(file: string, safeStorage: SafeStorageLike, minLength = 1): SecretStore {
  const available = () => {
    try { return safeStorage.isEncryptionAvailable(); } catch { return false; }
  };
  return {
    available,
    has: () => fs.existsSync(file),
    load() {
      if (!available() || !fs.existsSync(file)) return null;
      try {
        const value = safeStorage.decryptString(fs.readFileSync(file));
        return value.length >= minLength ? value : null;
      } catch {
        return null; // unreadable: fall back to typing it once per session, never crash the start
      }
    },
    save(passphrase: string) {
      if (!available()) throw new Error('safeStorage unavailable');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.tmp`;
      fs.writeFileSync(temp, safeStorage.encryptString(passphrase), { mode: 0o600 });
      fs.renameSync(temp, file);
    },
    clear() {
      fs.rmSync(file, { force: true });
      fs.rmSync(`${file}.tmp`, { force: true });
    },
  };
}
