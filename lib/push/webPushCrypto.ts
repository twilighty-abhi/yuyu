import crypto from "crypto";

/*
 * Web push message encryption (RFC 8291, with the aes128gcm content coding
 * of RFC 8188) and VAPID authentication (RFC 8292), on Node's crypto only:
 * no third-party push library handles the keys. Pure functions; the worker
 * (lib/push/worker.ts) supplies the keys and sends the result.
 *
 * Every push is encrypted to the browser's own key (`p256dh`) and
 * authentication secret (`auth`), with a fresh sender key pair and salt, so
 * the push service relaying it cannot read it.
 */

export const P256_PUBLIC_KEY_BYTES = 65;
export const P256_PRIVATE_KEY_BYTES = 32;
export const WEB_PUSH_AUTH_BYTES = 16;
/** One record holds the whole message: 4096 bytes is what every push service accepts. */
const RECORD_SIZE = 4096;
/** Room for the 86-byte header, the 16-byte tag and the delimiter inside one record. */
export const WEB_PUSH_MAX_PLAINTEXT_BYTES = 3000;

export function base64UrlDecode(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

export function base64UrlEncode(value: Buffer | Uint8Array): string {
  return Buffer.from(value).toString("base64url");
}

/** True for an uncompressed P-256 public key (65 bytes, 0x04 prefix) that is a point on the curve. */
export function isP256PublicKey(key: Buffer): boolean {
  if (key.length !== P256_PUBLIC_KEY_BYTES || key[0] !== 0x04) return false;
  try {
    crypto.ECDH.convertKey(key, "prime256v1", undefined, undefined, "uncompressed");
    return true;
  } catch {
    return false;
  }
}

function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, length));
}

export type WebPushEncryptInput = {
  plaintext: Buffer;
  /** The browser's public key (`keys.p256dh`), 65 bytes. */
  userAgentPublicKey: Buffer;
  /** The browser's authentication secret (`keys.auth`), 16 bytes. */
  authSecret: Buffer;
  /** Tests only: a fixed salt and sender private key (RFC 8291 appendix A). */
  salt?: Buffer;
  senderPrivateKey?: Buffer;
};

/** The request body for one push: the aes128gcm header followed by one encrypted record. */
export function encryptWebPushPayload(input: WebPushEncryptInput): Buffer {
  if (!isP256PublicKey(input.userAgentPublicKey)) throw new Error("Invalid push subscription key.");
  if (input.authSecret.length !== WEB_PUSH_AUTH_BYTES) throw new Error("Invalid push subscription secret.");
  if (input.plaintext.length > WEB_PUSH_MAX_PLAINTEXT_BYTES) throw new Error("Push message too large.");

  const sender = crypto.createECDH("prime256v1");
  if (input.senderPrivateKey) sender.setPrivateKey(input.senderPrivateKey);
  else sender.generateKeys();
  const senderPublicKey = sender.getPublicKey(undefined, "uncompressed");
  const sharedSecret = sender.computeSecret(input.userAgentPublicKey);
  const salt = input.salt ?? crypto.randomBytes(16);

  // RFC 8291 section 3.4: the input keying material mixes in the auth secret and both public keys.
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), input.userAgentPublicKey, senderPublicKey]);
  const ikm = hkdf(input.authSecret, sharedSecret, keyInfo, 32);
  // RFC 8188 section 2.2 and 2.3.
  const contentKey = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12);

  const cipher = crypto.createCipheriv("aes-128-gcm", contentKey, nonce, { authTagLength: 16 });
  // A single, last record: the plaintext followed by the 0x02 delimiter, no padding.
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([input.plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(senderPublicKey.length, 20);
  return Buffer.concat([header, senderPublicKey, encrypted]);
}

export type VapidKeys = { publicKey: string; privateKey: string };

/** A new VAPID key pair: the uncompressed public key and the private scalar, base64url. */
export function generateVapidKeys(): VapidKeys {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    publicKey: base64UrlEncode(ecdh.getPublicKey(undefined, "uncompressed")),
    privateKey: base64UrlEncode(padPrivateKey(ecdh.getPrivateKey())),
  };
}

function padPrivateKey(key: Buffer): Buffer {
  if (key.length === P256_PRIVATE_KEY_BYTES) return key;
  const padded = Buffer.alloc(P256_PRIVATE_KEY_BYTES);
  key.copy(padded, P256_PRIVATE_KEY_BYTES - key.length);
  return padded;
}

/** True when the two halves belong together (checked before saving and before use). */
export function isVapidKeyPair(keys: VapidKeys): boolean {
  try {
    const privateKey = base64UrlDecode(keys.privateKey);
    const publicKey = base64UrlDecode(keys.publicKey);
    if (privateKey.length !== P256_PRIVATE_KEY_BYTES || !isP256PublicKey(publicKey)) return false;
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.setPrivateKey(privateKey);
    return ecdh.getPublicKey(undefined, "uncompressed").equals(publicKey);
  } catch {
    return false;
  }
}

function vapidSigningKey(keys: VapidKeys): crypto.KeyObject {
  const publicKey = base64UrlDecode(keys.publicKey);
  return crypto.createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: keys.privateKey,
      x: base64UrlEncode(publicKey.subarray(1, 33)),
      y: base64UrlEncode(publicKey.subarray(33, 65)),
    },
  });
}

/** VAPID tokens last 12 hours; services refuse more than 24. */
export const VAPID_TOKEN_SECONDS = 12 * 60 * 60;

/**
 * The `Authorization` header for a push to `endpoint` (RFC 8292): an ES256
 * JWT for the push service's origin, signed with the instance's private key,
 * and the public key the browser subscribed with.
 */
export function vapidAuthorizationHeader(input: { endpoint: string; subject: string; keys: VapidKeys; now?: Date }): string {
  const audience = new URL(input.endpoint).origin;
  const issuedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const header = base64UrlEncode(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = base64UrlEncode(Buffer.from(JSON.stringify({ aud: audience, exp: issuedAt + VAPID_TOKEN_SECONDS, sub: input.subject })));
  const signingInput = `${header}.${claims}`;
  const signature = crypto.sign("sha256", Buffer.from(signingInput), { key: vapidSigningKey(input.keys), dsaEncoding: "ieee-p1363" });
  return `vapid t=${signingInput}.${base64UrlEncode(signature)}, k=${input.keys.publicKey}`;
}
