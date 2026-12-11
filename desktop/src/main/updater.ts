// Auto-update when PERFNEXT_UPDATE_URL is configured; skipped otherwise so packaged builds
// never overwrite PerfNext Desk with upstream OpenDesk releases.

import { app, dialog, autoUpdater as squirrel, Notification } from "electron";
import { autoUpdater, type ProgressInfo, type UpdateInfo } from "electron-updater";
import { devArg, isDev, RELEASE_NOTES_URL, UPDATE_INTERVAL_MS, UPDATE_URL } from "./env";
import { store, type UpdateChannel } from "./store";
import { newerVersion } from "./versions";
import { appIconPath } from "./window";

export type UpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "available"; version: string }
  | { status: "downloading"; version: string; percent: number }
  | { status: "ready"; version: string; notes_url: string }
  | { status: "error" };

type Ready = Extract<UpdateState, { status: "ready" }>;

const LAST_LOOK_MS = 8_000;

let state: UpdateState = { status: "idle" };
let started = false;
let onStateChange: ((s: UpdateState, statusChanged: boolean) => void) | null = null;
let ready: Ready | null = null;
let fetching: string | null = null;
let installing = false;

function set(next: UpdateState) {
  const statusChanged = next.status !== state.status;
  state = next;
  onStateChange?.(state, statusChanged);
}

function quiet() {
  return !!ready && !installing;
}

export function updateState(): UpdateState {
  return state;
}

export function updateReady() {
  return state.status === "ready";
}

export function updateChannel(): UpdateChannel {
  return store.updateChannel();
}

function applyChannel(c: UpdateChannel) {
  autoUpdater.channel = c === "beta" ? "beta" : "latest";
  autoUpdater.allowPrerelease = c === "beta";
  autoUpdater.allowDowngrade = false;
}

export function setUpdateChannel(c: UpdateChannel) {
  if (c === store.updateChannel()) return;
  store.setUpdateChannel(c);
  if (!started) return void onStateChange?.(state, false);
  applyChannel(c);
  if (!ready) set({ status: "idle" });
  else onStateChange?.(state, false);
  checkInBackground();
}

export function checkInBackground() {
  if (!started || state.status === "checking" || fetching) return;
  void autoUpdater.checkForUpdates().catch(() => {});
}

function staged(): Promise<void> {
  if (process.platform !== "darwin") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => {
      squirrel.off("error", fail);
      resolve();
    };
    const fail = (e: Error) => {
      squirrel.off("update-downloaded", done);
      reject(e);
    };
    squirrel.once("update-downloaded", done);
    squirrel.once("error", fail);
  });
}

let installedAt = 0;

function install() {
  if (!ready || Date.now() - installedAt < 10_000) return;
  installedAt = Date.now();
  autoUpdater.quitAndInstall(true, true);
  setTimeout(() => (installing = false), 10_000).unref();
}

export function startUpdater(onChange: (s: UpdateState, statusChanged: boolean) => void) {
  onStateChange = onChange;
  if (started) return;
  if (!app.isPackaged || !UPDATE_URL) {
    demoState();
    return;
  }
  started = true;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;
  applyChannel(store.updateChannel());

  autoUpdater.on("checking-for-update", () => {
    if (!ready) set({ status: "checking" });
  });
  autoUpdater.on("update-not-available", () => {
    if (!ready) set({ status: "idle" });
  });
  autoUpdater.on("update-available", (info: UpdateInfo) => {
    if (fetching || (ready && !newerVersion(info.version, ready.version))) return;
    fetching = info.version;
    if (installing) set({ status: "downloading", version: info.version, percent: 0 });
    else if (!ready) set({ status: "available", version: info.version });
    void autoUpdater.downloadUpdate().catch(() => {});
  });
  autoUpdater.on("download-progress", (p: ProgressInfo) => {
    if (!fetching || quiet()) return;
    const percent = Math.max(0, Math.min(100, Math.floor(p.percent ?? 0)));
    if (state.status === "downloading" && state.percent === percent) return;
    set({ status: "downloading", version: fetching, percent });
  });
  autoUpdater.on("update-downloaded", (info: UpdateInfo) => {
    staged().then(
      () => {
        fetching = null;
        const next: Ready = { status: "ready", version: info.version, notes_url: RELEASE_NOTES_URL(info.version) };
        const fresh = next.version !== ready?.version;
        ready = next;
        set(next);
        if (installing) return install();
        if (!fresh || !Notification.isSupported()) return;
        const n = new Notification({
          title: "Update ready",
          body: `PerfNext Desk ${info.version} installs when you restart.`,
          icon: appIconPath(),
          silent: process.platform !== "win32",
        });
        n.on("click", () => restartToUpdate());
        n.show();
      },
      () => {},
    );
  });
  autoUpdater.on("error", (e) => {
    console.warn("update check failed:", e?.message ?? String(e));
    fetching = null;
    if (ready) {
      set(ready);
      if (installing) install();
    } else set({ status: "error" });
  });

  checkInBackground();
  setInterval(checkInBackground, UPDATE_INTERVAL_MS).unref();
}

export function restartToUpdate() {
  if (!ready || installing) return;
  installing = true;
  if (fetching) {
    set({ status: "downloading", version: fetching, percent: 0 });
    return;
  }
  const look = autoUpdater.checkForUpdates().catch(() => null);
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), LAST_LOOK_MS));
  void Promise.race([look, timeout]).then(() => {
    if (!fetching) install();
  });
}

export async function checkNow(parent: Electron.BrowserWindow | null) {
  const show = (message: string, detail?: string) =>
    parent && !parent.isDestroyed() ? dialog.showMessageBox(parent, { message, detail, buttons: ["OK"] }) : dialog.showMessageBox({ message, detail, buttons: ["OK"] });
  if (!app.isPackaged || !UPDATE_URL) {
    await show("PerfNext Desk is up to date", `Version ${app.getVersion()}`);
    return;
  }
  if (ready) {
    const r = await dialog.showMessageBox({ message: `PerfNext Desk ${ready.version} is ready`, detail: "Restart PerfNext Desk to install it.", buttons: ["Restart now", "Later"], defaultId: 0, cancelId: 1 });
    if (r.response === 0) restartToUpdate();
    return;
  }
  if (fetching) {
    await show(`PerfNext Desk ${fetching} is downloading`, "You'll be asked to restart when it's ready.");
    return;
  }
  try {
    const r = await autoUpdater.checkForUpdates();
    if (r?.isUpdateAvailable) await show(`PerfNext Desk ${r.updateInfo.version} is downloading`, "You'll be asked to restart when it's ready.");
    else
      await show(
        "PerfNext Desk is up to date",
        `Version ${app.getVersion()}${store.updateChannel() === "beta" ? ", on beta updates" : ""}`,
      );
  } catch {
    await show("Couldn't check for updates", "Check your connection and try again.");
  }
}

function demoState() {
  if (!isDev) return;
  const demo = devArg("update");
  if (demo === "ready") set({ status: "ready", version: "9.9.9", notes_url: RELEASE_NOTES_URL("9.9.9") });
  else if (demo === "downloading") set({ status: "downloading", version: "9.9.9", percent: 42 });
}
