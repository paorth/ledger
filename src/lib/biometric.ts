/**
 * Face ID / Touch ID unlock.
 *
 * The problem this solves is typing a password on a phone. The session already
 * persists — `persistSession` is on — but iOS evicts script-written storage
 * from sites you haven't opened in a while, and a finance app is exactly the
 * kind of thing you open twice a week. When that happens you're back at the
 * login screen with a password you now have to type on a phone keyboard.
 *
 * So: keep the refresh token somewhere durable, and put a biometric gate in
 * front of it.
 *
 * ── How strong is this, honestly ──────────────────────────────────────────
 *
 * WebAuthn is used here as a *local unlock*, not as authentication against a
 * server. Nobody verifies the signature — there is no server-side passkey
 * support to verify it against. That means:
 *
 *   With PRF (iOS 18+, most current browsers): the authenticator returns a
 *   secret derived from the credential, which never leaves the device and
 *   cannot be obtained without a successful Face ID check. We use it to derive
 *   an AES-GCM key and genuinely encrypt the refresh token. Reading the stored
 *   blob without passing Face ID yields nothing.
 *
 *   Without PRF: there is no secret to encrypt with, so the token is stored
 *   as-is and Face ID only gates the code path that reads it. Someone with your
 *   unlocked phone and a devtools console could bypass it. That is strictly
 *   better than a password typed in public and strictly worse than real
 *   encryption, and `unlockStrength()` reports which one you got rather than
 *   implying a guarantee that isn't there.
 *
 * Either way this is opt-in per device, the password always still works, and
 * turning it off erases the stored token.
 */

const CRED_KEY = 'ledger.biometric.credential';
const BLOB_KEY = 'ledger.biometric.session';
const SALT_KEY = 'ledger.biometric.salt';

interface StoredCredential {
  id: string;            // base64url of the credential id
  userId: string;        // who it unlocks
  email: string;         // shown on the unlock screen
  prf: boolean;          // whether the token is genuinely encrypted
  createdAt: string;
}

interface StoredBlob {
  /** base64 of the ciphertext, or the plain token when prf is unavailable. */
  data: string;
  iv?: string;
}

/** UTF-8 bytes in a plain ArrayBuffer — WebCrypto rejects SharedArrayBuffer. */
function bytes(text: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(text);
  const out = new Uint8Array(encoded.length);
  out.set(encoded);
  return out;
}

const b64url = {
  encode(buf: ArrayBuffer): string {
    return btoa(String.fromCharCode(...new Uint8Array(buf)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  decode(s: string): Uint8Array<ArrayBuffer> {
    const padded = s.replace(/-/g, '+').replace(/_/g, '/')
      + '='.repeat((4 - (s.length % 4)) % 4);
    const bytes = new Uint8Array(padded.length ? atob(padded).length : 0);
    const raw = atob(padded);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  },
};

/**
 * The AES key derived from the authenticator, held only in memory.
 *
 * Lives from enrolment or unlock until the tab closes, so rotated refresh
 * tokens can be re-encrypted without prompting for Face ID again. Never
 * serialised, never stored.
 */
let sessionKey: CryptoKey | null = null;

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** Whether this device has a fingerprint/face sensor the browser can use. */
export async function isBiometricAvailable(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  if (!window.PublicKeyCredential) return false;
  if (!window.isSecureContext) return false;    // WebAuthn needs HTTPS
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

/** The enrolment on this device, if any. */
export function getEnrolment(): StoredCredential | null {
  return readJson<StoredCredential>(CRED_KEY);
}

export function isEnrolled(): boolean {
  return Boolean(getEnrolment() && readJson<StoredBlob>(BLOB_KEY));
}

/** 'encrypted' | 'gated' | null — what protection is actually in force. */
export function unlockStrength(): 'encrypted' | 'gated' | null {
  const cred = getEnrolment();
  if (!cred) return null;
  return cred.prf ? 'encrypted' : 'gated';
}

function salt(): Uint8Array<ArrayBuffer> {
  const existing = localStorage.getItem(SALT_KEY);
  if (existing) return b64url.decode(existing);
  const fresh = crypto.getRandomValues(new Uint8Array(32));
  localStorage.setItem(SALT_KEY, b64url.encode(fresh.buffer as ArrayBuffer));
  return fresh;
}

/** AES-GCM key from the authenticator's PRF output. */
async function keyFromPrf(prfOutput: ArrayBuffer): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw', prfOutput, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: salt(), info: bytes('ledger-session') },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function prfExtension() {
  return { prf: { eval: { first: salt() } } } as unknown as AuthenticationExtensionsClientInputs;
}

function prfOutput(cred: PublicKeyCredential): ArrayBuffer | null {
  const ext = cred.getClientExtensionResults() as {
    prf?: { results?: { first?: ArrayBuffer } };
  };
  return ext.prf?.results?.first ?? null;
}

/**
 * Creates the credential and stores the refresh token behind it.
 *
 * The challenge is random and locally generated: this is a device unlock, not a
 * server login, so there is no server nonce to echo and nothing verifies the
 * signature. Documented rather than disguised.
 */
export async function enrol(
  userId: string, email: string, refreshToken: string,
): Promise<'encrypted' | 'gated'> {
  const challenge = crypto.getRandomValues(new Uint8Array(32));

  const created = (await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: 'Ledger', id: window.location.hostname },
      user: {
        id: bytes(userId),
        name: email,
        displayName: email,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },    // ES256
        { type: 'public-key', alg: -257 },  // RS256
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',  // Face ID, not a security key
        userVerification: 'required',
        residentKey: 'preferred',
      },
      timeout: 60_000,
      extensions: prfExtension(),
    },
  })) as PublicKeyCredential | null;

  if (!created) throw new Error('Face ID setup was cancelled.');

  const prf = prfOutput(created);
  let blob: StoredBlob;

  if (prf) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await keyFromPrf(prf);
    sessionKey = key;
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv }, key, bytes(refreshToken));
    blob = {
      data: b64url.encode(ciphertext),
      iv: b64url.encode(iv.buffer as ArrayBuffer),
    };
  } else {
    // No PRF: nothing to encrypt with. Stored plainly, and said so.
    blob = { data: b64url.encode(bytes(refreshToken).buffer) };
  }

  const record: StoredCredential = {
    id: b64url.encode(created.rawId),
    userId,
    email,
    prf: Boolean(prf),
    createdAt: new Date().toISOString(),
  };

  localStorage.setItem(CRED_KEY, JSON.stringify(record));
  localStorage.setItem(BLOB_KEY, JSON.stringify(blob));
  return prf ? 'encrypted' : 'gated';
}

/**
 * Prompts for Face ID and returns the refresh token, or null if the user
 * cancelled. Throws only when something is genuinely wrong.
 */
export async function unlock(): Promise<string | null> {
  const cred = getEnrolment();
  const blob = readJson<StoredBlob>(BLOB_KEY);
  if (!cred || !blob) return null;

  const challenge = crypto.getRandomValues(new Uint8Array(32));

  let assertion: PublicKeyCredential | null;
  try {
    assertion = (await navigator.credentials.get({
      publicKey: {
        challenge,
        rpId: window.location.hostname,
        allowCredentials: [{ type: 'public-key', id: b64url.decode(cred.id) }],
        userVerification: 'required',
        timeout: 60_000,
        extensions: prfExtension(),
      },
    })) as PublicKeyCredential | null;
  } catch (err) {
    // NotAllowedError is a cancel or a timeout — not an error worth shouting
    // about, the password form is right there.
    if (err instanceof DOMException && err.name === 'NotAllowedError') return null;
    throw err;
  }

  if (!assertion) return null;

  if (!cred.prf) {
    return new TextDecoder().decode(b64url.decode(blob.data));
  }

  const prf = prfOutput(assertion);
  if (!prf || !blob.iv) {
    throw new Error('This device could not unlock the saved sign-in. Use your password.');
  }

  const key = await keyFromPrf(prf);
  sessionKey = key;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64url.decode(blob.iv) }, key, b64url.decode(blob.data));
    return new TextDecoder().decode(plain);
  } catch {
    // Wrong key: the credential was replaced, or the salt was cleared.
    throw new Error('The saved sign-in could not be read. Use your password to sign in again.');
  }
}

/** Forgets everything. Called on disable, and on any sign-out. */
export function forget(): void {
  sessionKey = null;
  localStorage.removeItem(CRED_KEY);
  localStorage.removeItem(BLOB_KEY);
  localStorage.removeItem(SALT_KEY);
}

/**
 * Keeps the stored token current.
 *
 * Supabase rotates refresh tokens: the one captured at enrolment stops working
 * once the session refreshes. Without this, Face ID would work the first time
 * and then quietly fail days later — the worst kind of bug, because it looks
 * like the feature was never reliable.
 *
 * Re-encrypting needs the PRF secret, and asking for Face ID on every token
 * refresh would be intolerable. So the derived key is held in memory from the
 * moment of enrolment or unlock and reused for the rest of the session — no
 * extra prompts, and the key never touches disk.
 *
 * When the key isn't in memory (signed in by password this session, Face ID
 * never used) the stored token is left alone rather than being written in the
 * clear. It may go stale; `unlock()` reports that plainly and the password
 * still works.
 */
export async function refreshStoredToken(refreshToken: string): Promise<void> {
  const cred = getEnrolment();
  if (!cred) return;

  if (!cred.prf) {
    localStorage.setItem(BLOB_KEY, JSON.stringify({
      data: b64url.encode(bytes(refreshToken).buffer),
    }));
    return;
  }

  if (!sessionKey) return;   // nothing to encrypt with; never downgrade to plaintext

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, sessionKey, bytes(refreshToken));
  localStorage.setItem(BLOB_KEY, JSON.stringify({
    data: b64url.encode(ciphertext),
    iv: b64url.encode(iv.buffer as ArrayBuffer),
  }));
}
