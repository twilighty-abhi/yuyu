import { safeHttpUrl } from "@/lib/safeHttpUrl";

/** Public links for Yuyu's open-source repository, shared by the footer and public pages. */
export const GITHUB_REPO = "twilighty-abhi/yuyu";
export const GITHUB_URL = `https://github.com/${GITHUB_REPO}`;
export const SETUP_GUIDE_URL = `${GITHUB_URL}/blob/main/docs/DEPLOYMENT_DOCKER.md`;
export const ISSUES_URL = `${GITHUB_URL}/issues`;
export const NEW_ISSUE_URL = `${GITHUB_URL}/issues/new`;
export const DISCUSSIONS_URL = `${GITHUB_URL}/discussions`;
export const CONTRIBUTING_URL = `${GITHUB_URL}/blob/main/CONTRIBUTING.md`;
export const LICENSE_URL = `${GITHUB_URL}/blob/main/LICENSE`;

/**
 * Yuyu's developer documentation (the public developer wiki, built from
 * Kunj-Company/yuyu-dev-wiki). It is the same for every instance, whoever
 * hosts it, so it is a fixed address rather than a setting.
 */
export const DEVELOPER_DOCS_URL = "https://yuyu-wiki.hi-480.workers.dev/";

/** Who built Yuyu, credited in the site and event footers. */
export const AUTHOR_NAME = "Abhiram";
export const AUTHOR_URL = "https://abhiramnj.com";

export const SOURCE_CODE_URL_MAX = 2048;

/**
 * A `SOURCE_CODE_URL` value as the link to render, or null when it is not
 * acceptable: an absolute `https:` address with a host, no credentials,
 * whitespace or control characters, within the length limit.
 */
export function parseSourceCodeUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > SOURCE_CODE_URL_MAX || /[\s\u0000-\u001F\u007F]/.test(trimmed)) return null;
  const href = safeHttpUrl(trimmed);
  if (!href) return null;
  const url = new URL(href);
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
  return href.length <= SOURCE_CODE_URL_MAX ? href : null;
}

/**
 * The "Source code" link in the site and event footers and the account menu.
 * Yuyu is licensed under the AGPL-3.0, whose section 13 requires anyone who
 * runs a modified copy as a network service to offer its users the
 * corresponding source: such an operator sets `SOURCE_CODE_URL` (a runtime
 * server variable, read by the root layout, never build-visible) to where
 * that source is published. Unset, it is the official repository.
 */
export function resolveSourceCodeUrl(value: string | null | undefined): string {
  return parseSourceCodeUrl(value) ?? GITHUB_URL;
}
