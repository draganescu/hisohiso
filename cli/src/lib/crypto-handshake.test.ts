import { describe, expect, test } from 'bun:test';
import * as cli from './crypto.js';

// The app's copy lives outside this package, so load it by path at run time
// (a static import would pull it into the CLI's typecheck). It needs the
// app's own node_modules; when those are not installed the app pairings are
// skipped rather than failed.
const APP_CRYPTO = '../../../app/src/lib/crypto.ts';
const app = await import(APP_CRYPTO).then((m) => m as typeof cli, () => null);

type Impl = typeof cli;
const impls: Array<[string, Impl | null, Impl | null]> = [
  ['cli knocker, cli approver', cli, cli],
  ['app knocker, cli approver', app, cli],
  ['cli knocker, app approver', cli, app],
];

const MSG_ID = 'knock-msg-1';
const BUNDLE = JSON.stringify({ token: 't0ken', subscriber_jwt: 'jwt' });

describe('hybrid join handshake', () => {
  for (const [name, knockerImpl, approverImpl] of impls) {
    test.skipIf(!knockerImpl || !approverImpl)(`${name}: token unwraps and claim tags match`, async () => {
      if (!knockerImpl || !approverImpl) return;
      const knocker = await knockerImpl.generateEphemeralKeyPair();
      const knockKey = approverImpl.knockKeyFromFields(knocker.publicKey, knocker.kemPublicKey)!;
      const binding = await approverImpl.beginApprove(knockKey, MSG_ID);
      const wrapped = await binding.wrap(BUNDLE);

      expect(typeof wrapped.kem_ct).toBe('string');
      expect(cli.base64UrlDecode(wrapped.kem_ct!).length).toBe(1088);
      expect(cli.base64UrlDecode(knocker.kemPublicKey).length).toBe(1184);

      const { plaintext, claimTag } = await knockerImpl.unwrapAndDeriveClaim(knocker, wrapped, MSG_ID);
      expect(plaintext).toBe(BUNDLE);
      expect(await cli.sha256Hex(claimTag)).toBe(binding.claimTagHash);
    });
  }

  test('the ML-KEM secret is really part of the key: dropping kem_ct fails', async () => {
    const knocker = await cli.generateEphemeralKeyPair();
    const binding = await cli.beginApprove(cli.knockKeyFromFields(knocker.publicKey, knocker.kemPublicKey)!, MSG_ID);
    const wrapped = await binding.wrap(BUNDLE);
    const { kem_ct: _dropped, ...ecdhOnly } = wrapped;
    await expect(cli.unwrapAndDeriveClaim(knocker, ecdhOnly, MSG_ID)).rejects.toThrow();
  });

  test('a tampered kem_ct fails', async () => {
    const knocker = await cli.generateEphemeralKeyPair();
    const binding = await cli.beginApprove(cli.knockKeyFromFields(knocker.publicKey, knocker.kemPublicKey)!, MSG_ID);
    const wrapped = await binding.wrap(BUNDLE);
    const bytes = cli.base64UrlDecode(wrapped.kem_ct!);
    bytes[0] ^= 1;
    await expect(
      cli.unwrapAndDeriveClaim(knocker, { ...wrapped, kem_ct: cli.base64UrlEncode(bytes) }, MSG_ID)
    ).rejects.toThrow();
  });

  test('a different knocker cannot unwrap', async () => {
    const knocker = await cli.generateEphemeralKeyPair();
    const other = await cli.generateEphemeralKeyPair();
    const binding = await cli.beginApprove(cli.knockKeyFromFields(knocker.publicKey, knocker.kemPublicKey)!, MSG_ID);
    const wrapped = await binding.wrap(BUNDLE);
    await expect(cli.unwrapAndDeriveClaim(other, wrapped, MSG_ID)).rejects.toThrow();
  });
});

describe('pairing with older, ECDH-only clients', () => {
  test('old knocker (no ML-KEM key) → new approver wraps ECDH-only', async () => {
    const knocker = await cli.generateEphemeralKeyPair();
    const knockKey = cli.knockKeyFromFields(knocker.publicKey, undefined)!;
    expect(knockKey).toBe(knocker.publicKey);
    const binding = await cli.beginApprove(knockKey, MSG_ID);
    const wrapped = await binding.wrap(BUNDLE);
    expect(wrapped.kem_ct).toBeUndefined();
    const { plaintext, claimTag } = await cli.unwrapAndDeriveClaim(knocker, wrapped, MSG_ID);
    expect(plaintext).toBe(BUNDLE);
    expect(await cli.sha256Hex(claimTag)).toBe(binding.claimTagHash);
  });

  test('new knocker → old approver (ignores the ML-KEM key) still unwraps', async () => {
    const knocker = await cli.generateEphemeralKeyPair();
    // An old approver only ever reads knock_pubkey.
    const binding = await cli.beginApprove(knocker.publicKey, MSG_ID);
    const wrapped = await binding.wrap(BUNDLE);
    expect(wrapped.kem_ct).toBeUndefined();
    const { plaintext } = await cli.unwrapAndDeriveClaim(knocker, wrapped, MSG_ID);
    expect(plaintext).toBe(BUNDLE);
  });

  test('an unusable ML-KEM key falls back to ECDH-only instead of failing the join', async () => {
    const knocker = await cli.generateEphemeralKeyPair();
    const binding = await cli.beginApprove(cli.knockKeyFromFields(knocker.publicKey, 'AAAA')!, MSG_ID);
    const wrapped = await binding.wrap(BUNDLE);
    expect(wrapped.kem_ct).toBeUndefined();
    const { plaintext } = await cli.unwrapAndDeriveClaim(knocker, wrapped, MSG_ID);
    expect(plaintext).toBe(BUNDLE);
  });

  test('knockKeyFromFields rejects a knock with no pubkey', () => {
    expect(cli.knockKeyFromFields(undefined, 'x')).toBeUndefined();
    expect(cli.knockKeyFromFields('', 'x')).toBeUndefined();
  });
});
