import "server-only";

import { decryptInstanceConfigSecret, encryptPrefixedInstanceValue } from "@/lib/instanceConfigSecrets";
import { isApnsPushTokenShape } from "@/lib/wallet/apns";

/*
 * Apple pass push tokens at rest (docs/WALLET_PASSES.md, "Live updates"):
 * AES-GCM under the domain-separated instance key, with a purpose prefix
 * inside the ciphertext so another instance secret can never be read back
 * as a push token. Decrypted only to send a push.
 */

const PURPOSE = "wallet-apns-push-token:v1:";

export function encryptWalletPushToken(token: string): string {
  return encryptPrefixedInstanceValue(`${PURPOSE}${token}`);
}

/** The push token, or null when it cannot be read (a changed key, another kind of secret). */
export function decryptWalletPushToken(encrypted: string): string | null {
  try {
    const value = decryptInstanceConfigSecret(encrypted);
    if (!value.startsWith(PURPOSE)) return null;
    const token = value.slice(PURPOSE.length);
    return isApnsPushTokenShape(token) ? token : null;
  } catch {
    return null;
  }
}
