// Build-wide constants and the development switches. Development behaviour
// (http to local addresses, the URL override, devtools, screenshots) is on only
// in an unpackaged build.

import { app } from "electron";

export const APP_ID = "com.perfnext.desk";
export const PROTOCOL = "perfnext-desk";
export const LEGACY_PROTOCOL = "opendesk";
export const DEFAULT_INSTANCE_ORIGIN = "https://desk.perfnext.com";
export const CLOUD_ORIGIN = "https://desk.perfnext.com";
/** Addresses people type for PerfNext Desk. */
export const CLOUD_HOSTS = new Set(["desk.perfnext.com", "perfnext.com", "www.perfnext.com"]);
export const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const UPDATE_URL = process.env.PERFNEXT_UPDATE_URL || "";
/** Each desktop release's notes, by version. */
export const RELEASE_NOTES_URL = (_version: string) => "https://desk.perfnext.com";
export const OAUTH_TIMEOUT_MS = 10 * 60 * 1000;

export const isDev = !app.isPackaged;

/** `--name=value` from the command line, development builds only. */
export function devArg(name: string): string | undefined {
  if (!isDev) return undefined;
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

/**
 * `OPENDESK_DESKTOP_SANDBOX=<dir>` (development builds): a throwaway run for automated testing.
 */
export const sandboxDir = isDev ? process.env.OPENDESK_DESKTOP_SANDBOX || undefined : undefined;

/** `PERFNEXT_DESK_URL` / `OPENDESK_DESKTOP_URL`: open this instance directly, skipping the server picker (development builds). */
export function devInstanceUrl(): string | undefined {
  if (!isDev) return undefined;
  return process.env.PERFNEXT_DESK_URL || process.env.OPENDESK_DESKTOP_URL || devArg("url");
}
