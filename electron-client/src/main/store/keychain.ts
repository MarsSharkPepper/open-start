/**
 * Persistent JWT storage via Electron safeStorage.
 *
 * safeStorage wraps:
 *   - macOS: Keychain
 *   - Windows: Credential Manager (DPAPI)
 *   - Linux: libsecret (if available)
 *
 * Encrypted blobs live in `<userData>/oc-tokens.bin`. When
 * `safeStorage.isEncryptionAvailable()` is false (headless Linux without
 * libsecret, etc.), we refuse to persist rather than write plaintext tokens
 * to disk.
 *
 * Renderer never sees these tokens directly — only the fact-of-login via
 * `getStoredEmail()`. All network calls that need the access token go through
 * the main-process Gateway.
 */

import { join } from 'node:path';
import { readFile, writeFile, unlink, mkdir } from 'node:fs/promises';

const TOKEN_FILE = 'oc-tokens.bin';
const EMAIL_FILE = 'oc-email.json';

export interface StoredCredentials {
  email: string;
  tokens: { access: string; refresh: string };
}

class KeychainUnavailableError extends Error {
  constructor() {
    super('safeStorage encryption unavailable on this platform');
    this.name = 'KeychainUnavailableError';
  }
}

async function getElectron(): Promise<typeof import('electron')> {
  // Lazy import so the file is parseable in vitest (no Electron in test env).
  return await import('electron');
}

async function userDataDir(): Promise<string> {
  const { app } = await getElectron();
  return app.getPath('userData');
}

/**
 * Persist credentials. Email goes to a plain JSON sidecar (it's not secret —
 * used for the "remembered email" login form hint). Token pair is encrypted
 * via safeStorage and written as a binary blob.
 *
 * Throws KeychainUnavailableError when encryption isn't available — caller
 * should fall back to in-memory-only session.
 */
export async function saveCredentials(creds: StoredCredentials): Promise<void> {
  const { safeStorage } = await getElectron();
  if (!safeStorage.isEncryptionAvailable()) {
    throw new KeychainUnavailableError();
  }
  const dir = await userDataDir();
  await mkdir(dir, { recursive: true });

  const encrypted = safeStorage.encryptString(
    JSON.stringify(creds.tokens),
  );
  // encryptString returns Buffer in Electron — Node's writeFile accepts it.
  await writeFile(join(dir, TOKEN_FILE), encrypted);
  await writeFile(
    join(dir, EMAIL_FILE),
    JSON.stringify({ email: creds.email }, null, 2),
    'utf8',
  );
}

/**
 * Load credentials previously saved by `saveCredentials`. Returns null when
 * nothing is stored OR when encryption is no longer available (e.g. user
 * changed platforms). Returns null — does NOT throw — on corruption; caller
 * treats null as "logged out, prompt for login".
 */
export async function loadCredentials(): Promise<StoredCredentials | null> {
  const { safeStorage } = await getElectron();
  if (!safeStorage.isEncryptionAvailable()) return null;

  const dir = await userDataDir();
  let encBuf: Buffer;
  try {
    encBuf = await readFile(join(dir, TOKEN_FILE));
  } catch {
    return null; // no stored credentials — fresh install
  }
  let tokensJson: string;
  try {
    // safeStorage.decryptString accepts Buffer/Uint8Array.
    tokensJson = safeStorage.decryptString(encBuf);
  } catch {
    return null; // blob corrupt or encrypted under a different OS user
  }
  let tokens: { access?: string; refresh?: string };
  try {
    tokens = JSON.parse(tokensJson);
  } catch {
    return null;
  }
  if (typeof tokens.access !== 'string' || typeof tokens.refresh !== 'string') {
    return null;
  }

  let email = '';
  try {
    const emailRaw = await readFile(join(dir, EMAIL_FILE), 'utf8');
    const parsed = JSON.parse(emailRaw) as { email?: unknown };
    if (typeof parsed.email === 'string') email = parsed.email;
  } catch {
    /* email missing is non-fatal */
  }

  return {
    email,
    tokens: { access: tokens.access, refresh: tokens.refresh },
  };
}

/**
 * Wipe stored credentials. Safe to call when nothing is stored.
 */
export async function clearCredentials(): Promise<void> {
  const dir = await userDataDir();
  await Promise.all([
    unlink(join(dir, TOKEN_FILE)).catch(() => {}),
    unlink(join(dir, EMAIL_FILE)).catch(() => {}),
  ]);
}
