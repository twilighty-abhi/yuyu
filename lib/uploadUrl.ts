const UPLOAD_PREFIX = "/api/uploads/";

/**
 * The delivery path of an upload and nothing else: plain key segments with an
 * optional file extension. Dot segments, a query string, a fragment, percent
 * encoding and backslashes are refused, because a browser resolves
 * "/api/uploads/x/../../exports/account" to a different application route.
 */
const UPLOAD_PATH = /^\/api\/uploads\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\.[A-Za-z0-9]+)?$/;

/** The site-relative delivery path for a stored upload URL, or null. */
function uploadPath(value: string): string | null {
  if (value.startsWith("/")) return UPLOAD_PATH.test(value) ? value : null;
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL?.replace(/\/$/, "");
  if (!baseUrl || !value.startsWith(`${baseUrl}/`)) return null;
  const path = value.slice(baseUrl.length);
  return UPLOAD_PATH.test(path) ? path : null;
}

const ANY_ORIGIN = /^https?:\/\/[^/?#\\@]+(?=\/)/i;

/**
 * For showing a value already stored in the database: true when its path is a
 * plain upload delivery path, whatever origin it was saved under, so a domain
 * change does not hide stored images. Checked the same way as
 * `scripts/clear-invalid-upload-urls.mjs`. New input goes through
 * `isUploadedImageUrl` (current base URL only).
 */
export function hasPlainUploadPath(value: string): boolean {
  if (value.startsWith("/")) return UPLOAD_PATH.test(value);
  const origin = ANY_ORIGIN.exec(value);
  return origin ? UPLOAD_PATH.test(value.slice(origin[0].length)) : false;
}

/** True only for application-controlled upload delivery URLs. */
export function isUploadedImageUrl(value: string) {
  return uploadPath(value) !== null;
}

export function uploadKeyFromUrl(value: string) {
  return uploadPath(value)?.slice(UPLOAD_PREFIX.length) ?? null;
}

export function isOrganisationUploadUrl(
  value: string,
  organisationId: string,
  category: string,
) {
  return (
    uploadKeyFromUrl(value)?.startsWith(
      `organisations/${organisationId}/${category}/`,
    ) ?? false
  );
}

export function isUserUploadUrl(value: string, userId: string) {
  return (
    uploadKeyFromUrl(value)?.startsWith(`users/${userId}/profile-images/`) ??
    false
  );
}
