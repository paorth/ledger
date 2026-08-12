/**
 * The crypto path, exercised end to end with WebCrypto.
 *
 * WebAuthn itself can't run headless, so the authenticator is stood in for by a
 * fixed PRF output — the point is that a token encrypted under a key derived
 * from it comes back byte-identical, and that a different secret cannot read it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

const crypto = webcrypto as unknown as Crypto;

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
    const raw = atob(padded);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  },
};

async function keyFromPrf(prf: ArrayBuffer, salt: Uint8Array<ArrayBuffer>) {
  const material = await crypto.subtle.importKey('raw', prf, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: bytes('ledger-session') },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

const SALT = bytes('a-fixed-salt-for-tests-0123456789');
const PRF = bytes('pretend-authenticator-secret-32b').buffer;
const TOKEN = 'v1.MvQ8-refresh-token_with.dots-and_dashes==';

test('base64url survives a round trip', () => {
  const encoded = b64url.encode(bytes(TOKEN).buffer);
  assert.equal(new TextDecoder().decode(b64url.decode(encoded)), TOKEN);
});

test('base64url output is URL-safe', () => {
  // A stray + or / in localStorage is survivable; the padding rules are not,
  // and the whole point of base64url is losing them.
  const encoded = b64url.encode(crypto.getRandomValues(new Uint8Array(64)).buffer);
  assert.ok(!/[+/=]/.test(encoded), encoded);
});

test('a token encrypted under the PRF key comes back intact', async () => {
  const key = await keyFromPrf(PRF, SALT);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes(TOKEN));

  const same = await keyFromPrf(PRF, SALT);
  const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, same, ct);
  assert.equal(new TextDecoder().decode(out), TOKEN);
});

test('the ciphertext does not contain the token', async () => {
  const key = await keyFromPrf(PRF, SALT);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes(TOKEN));
  assert.ok(!b64url.encode(ct).includes('refresh-token'));
});

test('a different authenticator secret cannot decrypt it', async () => {
  const key = await keyFromPrf(PRF, SALT);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes(TOKEN));

  const attacker = await keyFromPrf(bytes('a-different-secret-entirely-32by').buffer, SALT);
  await assert.rejects(() =>
    crypto.subtle.decrypt({ name: 'AES-GCM', iv }, attacker, ct));
});

test('clearing the salt makes the stored blob unreadable', async () => {
  // Guards the failure mode where a re-derived key silently returns garbage
  // instead of failing loudly.
  const key = await keyFromPrf(PRF, SALT);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes(TOKEN));

  const wrongSalt = await keyFromPrf(PRF, bytes('a-completely-different-salt-here'));
  await assert.rejects(() =>
    crypto.subtle.decrypt({ name: 'AES-GCM', iv }, wrongSalt, ct));
});

test('a tampered ciphertext is rejected, not silently accepted', async () => {
  const key = await keyFromPrf(PRF, SALT);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes(TOKEN)));
  ct[4] = (ct[4] ?? 0) ^ 0xff;
  await assert.rejects(() => crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));
});
