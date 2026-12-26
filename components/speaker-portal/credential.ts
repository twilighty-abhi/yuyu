/**
 * How a portal page proves who the speaker is to its Server Actions
 * (docs/SPEAKER_PORTAL.md): the `/speaker/{token}` link, or, from Account →
 * Speaking, the speaker id (the server checks the signed-in user's verified
 * address on every call).
 */
export type PortalCredential = { token: string } | { speakerId: string };

export function credentialFields(credential: PortalCredential): { token?: string; speakerId?: string } {
  return "token" in credential ? { token: credential.token } : { speakerId: credential.speakerId };
}

export function setCredential(formData: FormData, credential: PortalCredential) {
  if ("token" in credential) formData.set("token", credential.token);
  else formData.set("speakerId", credential.speakerId);
}
