import { getString, remove, setString } from './storage';
import { STORAGE_KEYS } from './storage-keys';

const key = STORAGE_KEYS.SIGN_IN_HINT.LAST_ACCOUNT;

function validEmail(raw: string | null): string | null {
  const email = raw?.trim();
  return email && email.length <= 254 && /^[^@\s]+@[^@\s]+$/.test(email) ? email : null;
}

/** Optional browser-local convenience. Never reads or stores a credential. */
export function readLastSignIn(): string | null {
  try {
    return validEmail(getString(key));
  } catch {
    return null;
  }
}

export function saveLastSignIn(email: string | null): void {
  try {
    const address = validEmail(email);
    if (address) setString(key, address);
    else remove(key);
  } catch {
    // Storage can be unavailable in private or sandboxed contexts.
  }
}

export function maskedSignIn(email: string): string {
  const [name, domain] = email.split('@');
  return `${Array.from(name)[0] ?? ''}•••@${domain}`;
}
