// PerfNext Desk desktop: Electron shell around https://desk.perfnext.com with native
// Windows notifications, System Tray background persistence, and Windows login auto-start.

import { app, BrowserWindow, ipcMain, Menu, nativeImage, session, Tray } from "electron";
import { join, resolve } from "node:path";
import { APP_ID, DEFAULT_INSTANCE_ORIGIN, devArg, devInstanceUrl, isDev, LEGACY_PROTOCOL, PROTOCOL, sandboxDir } from "./env";
import { buildMenu } from "./menu";
import { cancelOAuth, finishOAuth, startOAuth } from "./oauth";
import { appPath, externalUrl, normalizeAddress, resolveInstance } from "./origins";
import { pickerWindow, registerPickerIpc, showPicker } from "./picker";
import { clearNotifications, setBadge, setOnBadgeChange, showNotification } from "./notify";
import { type Instance, store } from "./store";
import { setupDevCapture } from "./devcapture";
import { checkInBackground, checkNow, restartToUpdate, setUpdateChannel, startUpdater, updateChannel, type UpdateState, updateState } from "./updater";
import { applyTheme, appIconPath, createInstanceWindow, type InstanceWindow, openOutside, reveal, trayIconPath } from "./window";

app.setName("PerfNext Desk");
if (process.platform === "win32") app.setAppUserModelId(APP_ID);
if (isDev) app.setPath("userData", sandboxDir ?? join(app.getPath("appData"), "perfnext-desk-dev"));
if (sandboxDir) app.dock?.hide();

// One running copy: a second launch (or deep link) hands its arguments to this one.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

if (!sandboxDir) {
  if (isDev && process.platform !== "darwin") {
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [resolve(process.argv[1] ?? ".")]);
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL);
    app.setAsDefaultProtocolClient(LEGACY_PROTOCOL);
  }
}

let current: InstanceWindow | null = null;
let tray: Tray | null = null;
let pendingLinks: string[] = [];
let quitting = false;
let unreadCount = 0;

function hasProtocolPrefix(raw: string): string | null {
  const low = raw.toLowerCase();
  if (low.startsWith(`${PROTOCOL}://`)) return `${PROTOCOL}://`;
  if (low.startsWith(`${LEGACY_PROTOCOL}://`)) return `${LEGACY_PROTOCOL}://`;
  return null;
}

function syncAutoStart(enabled: boolean) {
  store.setAutoStart(enabled);
  if (sandboxDir || !app.isPackaged) return;
  if (process.platform === "win32" || process.platform === "darwin") {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      ...(process.platform === "win32" ? { path: process.execPath, args: ["--hidden"] } : { openAsHidden: true }),
    });
  }
}

function refreshTray() {
  if (!tray || tray.isDestroyed()) return;
  tray.setToolTip(unreadCount > 0 ? `PerfNext Desk (${unreadCount} unread)` : "PerfNext Desk");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open PerfNext Desk", click: () => revealOrStart() },
      {
        label: "Start with Windows",
        type: "checkbox",
        checked: store.autoStart(),
        click: (item) => {
          syncAutoStart(item.checked);
          refreshTray();
          rebuildMenu();
        },
      },
      { label: "Switch server…", click: () => switchServer() },
      { type: "separator" },
      {
        label: "Quit PerfNext Desk",
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function createTray() {
  if (sandboxDir || process.platform !== "win32" || tray) return;
  const icon = nativeImage.createFromPath(trayIconPath());
  tray = new Tray(icon.isEmpty() ? trayIconPath() : icon);
  tray.on("click", () => revealOrStart());
  tray.on("double-click", () => revealOrStart());
  refreshTray();
}

function revealOrStart() {
  if (current && !current.win.isDestroyed()) return reveal(current.win);
  if (pickerWindow()) return reveal(pickerWindow());
  void start(false);
}

// ─── Deep links ──────────────────────────────────────────────────────────────

function handleLink(raw: string) {
  if (typeof raw !== "string" || raw.length > 4096 || !hasProtocolPrefix(raw)) return;
  if (!app.isReady()) {
    pendingLinks.push(raw);
    return;
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return;
  }
  const target = `${u.hostname}${u.pathname}`.replace(/\/+$/, "");
  if (target === "auth/callback") {
    finishOAuth(u);
    reveal(current?.win);
    return;
  }
  if (target === "open" && current) {
    const p = appPath(u.searchParams.get("path"), current.instance.appOrigin);
    if (p) current.navigate(p);
    reveal(current.win);
    return;
  }
  reveal(current?.win ?? pickerWindow());
}

app.on("open-url", (e, url) => {
  e.preventDefault();
  handleLink(url);
});

app.on("second-instance", (_e, argv) => {
  const link = argv.find((a) => !!hasProtocolPrefix(a));
  if (link) handleLink(link);
  else revealOrStart();
});

// ─── IPC from the instance page ──────────────────────────────────────────────

/** IPC is answered only for the instance window's top frame, on the instance's app origin. */
function fromInstance(e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): InstanceWindow | null {
  const c = current;
  if (!c || c.win.isDestroyed() || e.sender !== c.win.webContents) return null;
  const frame = e.senderFrame;
  if (!frame || frame !== e.sender.mainFrame) return null;
  try {
    return new URL(frame.url).origin === c.instance.appOrigin ? c : null;
  } catch {
    return null;
  }
}

const str = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);

function registerIpc() {
  ipcMain.on("od:info", (e) => {
    e.returnValue = { version: app.getVersion(), platform: process.platform };
  });

  ipcMain.on("od:notify", (e, n: unknown) => {
    const c = fromInstance(e);
    if (!c || !n || typeof n !== "object") return;
    const o = n as Record<string, unknown>;
    const id = str(o.id, 200);
    const title = str(o.title, 300);
    if (!id || !title) return;
    const body = typeof o.body === "string" ? o.body.slice(0, 1000) : undefined;
    const path = o.path === undefined ? undefined : appPath(o.path, c.instance.appOrigin) ?? undefined;
    showNotification(
      { id, title, body, path },
      (p) => {
        reveal(c.win);
        if (p && current === c) c.navigate(p);
      },
      c.win,
    );
  });

  ipcMain.on("od:badge", (e, count: unknown) => {
    const c = fromInstance(e);
    if (!c || typeof count !== "number" || !Number.isInteger(count) || count < 0) return;
    setBadge(Math.min(count, 99_999), c.win);
  });

  ipcMain.handle("od:oauth", async (e, startUrl: unknown) => {
    const c = fromInstance(e);
    if (!c) return { error: "invalid_request" };
    const r = await startOAuth(startUrl, c.instance.apiOrigin);
    if (!("error" in r) || r.error !== "cancelled") reveal(c.win);
    return r;
  });

  ipcMain.on("od:open-external", (e, url: unknown) => {
    if (!fromInstance(e)) return;
    const safe = externalUrl(url);
    if (safe) openOutside(safe);
  });

  ipcMain.on("od:switch-server", (e) => {
    if (fromInstance(e)) switchServer();
  });

  ipcMain.on("od:update-info", (e) => {
    e.returnValue = fromInstance(e) ? { state: updateState(), channel: updateChannel() } : { state: { status: "idle" }, channel: "stable" };
  });

  ipcMain.on("od:update-check", (e) => {
    if (fromInstance(e)) checkInBackground();
  });

  ipcMain.on("od:update-restart", (e) => {
    if (fromInstance(e)) restartToUpdate();
  });

  ipcMain.on("od:update-channel", (e, channel: unknown) => {
    if (!fromInstance(e) || (channel !== "stable" && channel !== "beta")) return;
    setUpdateChannel(channel);
  });

  ipcMain.on("od:theme", (e, pref: unknown) => {
    const c = fromInstance(e);
    if (!c || (pref !== "light" && pref !== "dark" && pref !== "system")) return;
    applyTheme(pref, c.win);
  });

  registerPickerIpc();
}

// ─── Session hardening ───────────────────────────────────────────────────────

function hardenSession() {
  const ses = session.defaultSession;
  ses.setUserAgent(`${ses.getUserAgent()} PerfNextDesk/${app.getVersion()} opendesk-desktop/${app.getVersion()}`);

  // Notifications and the clipboard, for the instance only. Nothing else.
  const allowed = new Set(["notifications", "clipboard-read", "clipboard-sanitized-write"]);
  const onInstance = (wc: Electron.WebContents | null, origin?: string) => {
    if (!current || !wc || wc !== current.win.webContents) return false;
    try {
      return new URL(origin || wc.getURL()).origin === current.instance.appOrigin;
    } catch {
      return false;
    }
  };
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    cb(allowed.has(permission) && details.isMainFrame !== false && onInstance(wc, details.requestingUrl));
  });
  ses.setPermissionCheckHandler((wc, permission, origin) => allowed.has(permission) && onInstance(wc, origin));
  ses.setDevicePermissionHandler(() => false);
}

app.on("web-contents-created", (_e, wc) => {
  wc.on("will-attach-webview", (e) => e.preventDefault());
});

// ─── Instance window ─────────────────────────────────────────────────────────

function rebuildMenu() {
  buildMenu({
    switchServer,
    autoStart: () => store.autoStart(),
    setAutoStart: (enabled) => {
      syncAutoStart(enabled);
      refreshTray();
      rebuildMenu();
    },
    checkForUpdates: () => void checkNow(current?.win ?? null),
    restartToUpdate,
    updateState,
    updateChannel,
    setUpdateChannel,
    reload: () => {
      const c = current;
      if (!c || c.win.isDestroyed()) return void BrowserWindow.getFocusedWindow()?.webContents.reload();
      if (c.win.webContents.getURL().startsWith(c.instance.appOrigin)) c.win.webContents.reload();
      else void c.win.loadURL(`${c.instance.appOrigin}/`);
    },
  });
}

function onUpdateState(state: UpdateState, statusChanged: boolean) {
  const c = current;
  if (c && !c.win.isDestroyed()) c.win.webContents.send("od:update", { state, channel: updateChannel() });
  if (statusChanged || state.status !== "downloading") rebuildMenu();
}

function open(instance: Instance, opts: { startHidden?: boolean } = {}) {
  if (current && !current.win.isDestroyed()) {
    if (current.instance.appOrigin === instance.appOrigin) {
      if (!opts.startHidden) reveal(current.win);
      return;
    }
    const old = current;
    current = null;
    cancelOAuth();
    clearNotifications();
    setBadge(0, old.win);
    old.win.destroy();
  }
  const opened: InstanceWindow = createInstanceWindow(instance, {
    startHidden: opts.startHidden,
    isQuitting: () => quitting,
    onClosed: () => {
      if (current === opened) current = null;
    },
  });
  current = opened;
  if (isDev) {
    opened.win.once("ready-to-show", () => console.log(`window id: ${opened.win.getMediaSourceId()}`));
    setupDevCapture(opened, () => app.quit());
  }
}

function switchServer() {
  showPicker({
    current: current?.instance,
    onChosen: (i) => {
      store.setInstance(i);
      open(i);
    },
  });
}

async function resolveDefaultInstance(): Promise<Instance> {
  const r = await resolveInstance(DEFAULT_INSTANCE_ORIGIN, { lenient: true });
  if ("instance" in r) return r.instance;
  return { appOrigin: DEFAULT_INSTANCE_ORIGIN, apiOrigin: DEFAULT_INSTANCE_ORIGIN };
}

async function start(startHidden = false) {
  const dev = devInstanceUrl();
  if (dev) {
    const n = normalizeAddress(dev);
    if ("error" in n) {
      console.error(`PERFNEXT_DESK_URL: ${n.error}`);
    } else {
      const r = await resolveInstance(n.origin, { lenient: true });
      if ("instance" in r) return open(r.instance, { startHidden });
      console.error(`PERFNEXT_DESK_URL: ${r.error}`);
    }
  }
  if (devArg("picker") === "1") {
    showPicker({
      onChosen: (i) => {
        store.setInstance(i);
        open(i, { startHidden });
      },
      onCancelled: () => {
        if (!current && process.platform !== "darwin" && process.platform !== "win32") app.quit();
      },
    });
    return;
  }
  const saved = store.instance();
  if (saved) return open(saved, { startHidden });

  const def = await resolveDefaultInstance();
  store.setInstance(def);
  open(def, { startHidden });
}

app.whenReady().then(async () => {
  const startHidden = process.argv.includes("--hidden") && !sandboxDir;
  applyTheme(store.theme(), null);
  syncAutoStart(store.autoStart());
  setOnBadgeChange((count) => {
    unreadCount = count;
    refreshTray();
  });
  hardenSession();
  registerIpc();
  createTray();
  rebuildMenu();
  startUpdater(onUpdateState);
  await start(startHidden);
  const links = pendingLinks;
  pendingLinks = [];
  links.forEach(handleLink);
  const argLink = process.argv.find((a) => !!hasProtocolPrefix(a));
  if (argLink) handleLink(argLink);
  void appIconPath();
});

app.on("activate", () => revealOrStart());

app.on("before-quit", () => {
  quitting = true;
  cancelOAuth();
});

app.on("window-all-closed", () => {
  if ((process.platform !== "darwin" && process.platform !== "win32") || quitting) app.quit();
});
