// The application menu: edit, view, window menus, Windows auto-start toggle,
// Switch server, Check for updates and Help links.

import { app, Menu, shell } from "electron";
import { isDev } from "./env";
import type { UpdateChannel } from "./store";
import type { UpdateState } from "./updater";

export type MenuActions = {
  switchServer: () => void;
  autoStart: () => boolean;
  setAutoStart: (enabled: boolean) => void;
  checkForUpdates: () => void;
  restartToUpdate: () => void;
  updateState: () => UpdateState;
  updateChannel: () => UpdateChannel;
  setUpdateChannel: (c: UpdateChannel) => void;
  reload: () => void;
};

function updateItem(a: MenuActions): Electron.MenuItemConstructorOptions {
  const s = a.updateState();
  switch (s.status) {
    case "ready":
      return { label: `Restart to update to ${s.version}`, click: a.restartToUpdate };
    case "available":
    case "downloading":
      return { label: "Downloading update…", enabled: false };
    case "checking":
      return { label: "Checking for updates…", enabled: false };
    default:
      return { label: "Check for updates…", click: a.checkForUpdates };
  }
}

export function buildMenu(a: MenuActions) {
  const mac = process.platform === "darwin";
  const win = process.platform === "win32";
  const updates: Electron.MenuItemConstructorOptions[] = [
    updateItem(a),
    {
      label: "Get beta updates",
      type: "checkbox",
      checked: a.updateChannel() === "beta",
      click: (item) => a.setUpdateChannel(item.checked ? "beta" : "stable"),
    },
  ];
  const switchServer: Electron.MenuItemConstructorOptions = { label: "Switch server…", accelerator: "CmdOrCtrl+Shift+O", click: a.switchServer };
  const autoStartItem: Electron.MenuItemConstructorOptions | null = win
    ? {
        label: "Start with Windows",
        type: "checkbox",
        checked: a.autoStart(),
        click: (item) => a.setAutoStart(item.checked),
      }
    : null;

  const template: Electron.MenuItemConstructorOptions[] = [
    ...(mac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              ...updates,
              { type: "separator" },
              switchServer,
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          } satisfies Electron.MenuItemConstructorOptions,
        ]
      : []),
    {
      label: "File",
      submenu: mac
        ? [{ role: "close" }]
        : [
            switchServer,
            ...(autoStartItem ? [autoStartItem] : []),
            { type: "separator" },
            { role: "quit", label: "Quit PerfNext Desk" },
          ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Reload", accelerator: "CmdOrCtrl+R", click: a.reload },
        ...(isDev ? ([{ role: "forceReload" }, { role: "toggleDevTools" }] as Electron.MenuItemConstructorOptions[]) : []),
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        { label: "Open PerfNext Desk Web", click: () => void shell.openExternal("https://desk.perfnext.com") },
        { label: "Visit PerfNext", click: () => void shell.openExternal("https://perfnext.com") },
        ...(mac ? [] : ([{ type: "separator" }, ...updates, { role: "about", label: "About PerfNext Desk" }] as Electron.MenuItemConstructorOptions[])),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
