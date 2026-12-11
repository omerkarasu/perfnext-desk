// electron-builder: Windows NSIS, macOS dmg + zip, Linux AppImage + deb.

const env = process.env;
const { version } = require("./package.json");

const notarize =
  !!(env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER) ||
  !!(env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID);

const azureSignOptions =
  env.AZURE_TRUSTED_SIGNING_ENDPOINT && env.AZURE_TRUSTED_SIGNING_ACCOUNT && env.AZURE_TRUSTED_SIGNING_PROFILE && env.AZURE_TRUSTED_SIGNING_PUBLISHER
    ? {
        publisherName: env.AZURE_TRUSTED_SIGNING_PUBLISHER,
        endpoint: env.AZURE_TRUSTED_SIGNING_ENDPOINT,
        codeSigningAccountName: env.AZURE_TRUSTED_SIGNING_ACCOUNT,
        certificateProfileName: env.AZURE_TRUSTED_SIGNING_PROFILE,
      }
    : undefined;

const channel = /-/.test(version) ? "beta" : "latest";

/** @type {import("electron-builder").Configuration} */
module.exports = {
  appId: "com.perfnext.desk",
  productName: "PerfNext Desk",
  executableName: "PerfNext Desk",
  copyright: "Copyright © PerfNext",
  directories: { output: "release", buildResources: "build" },
  files: ["dist/**", "!dist/**/*.map", "build/icon-win.png", "build/tray-icon.png", "package.json"],
  extraResources: [
    { from: "build/icon.ico", to: "icon.ico" },
    { from: "build/icon-win.png", to: "icon-win.png" },
    { from: "build/tray-icon.png", to: "tray-icon.png" },
  ],
  asar: true,
  electronFuses: {
    runAsNode: false,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
  },
  electronLanguages: ["en", "en-US", "en-GB", "tr"],
  protocols: [{ name: "PerfNext Desk", schemes: ["perfnext-desk", "opendesk"] }],
  artifactName: "perfnext-desk-${version}-${os}-${arch}.${ext}",
  publish: env.PERFNEXT_UPDATE_URL ? [{ provider: "generic", url: env.PERFNEXT_UPDATE_URL, channel }] : [],
  generateUpdatesFilesForAllChannels: true,

  mac: {
    category: "public.app-category.business",
    icon: "build/icon.png",
    target: [
      { target: "dmg", arch: ["universal"] },
      { target: "zip", arch: ["universal"] },
    ],
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: "build/entitlements.mac.plist",
    entitlementsInherit: "build/entitlements.mac.plist",
    darkModeSupport: true,
    identity: env.CSC_LINK ? undefined : null,
    notarize,
    extendInfo: { NSUserNotificationAlertStyle: "banner" },
  },
  dmg: { artifactName: "perfnext-desk-${version}-mac.${ext}" },

  win: {
    icon: "build/icon.ico",
    target: [{ target: "nsis", arch: ["x64"] }],
    ...(azureSignOptions ? { azureSignOptions } : {}),
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    runAfterFinish: true,
    shortcutName: "PerfNext Desk",
    uninstallDisplayName: "PerfNext Desk",
    artifactName: "perfnext-desk-${version}-setup.${ext}",
  },

  linux: {
    icon: "build/icons",
    category: "Office",
    synopsis: "PerfNext Desk — Shared inboxes, live chat and knowledge base",
    maintainer: "PerfNext <info@perfnext.com>",
    target: [
      { target: "AppImage", arch: ["x64", "arm64"] },
      { target: "deb", arch: ["x64", "arm64"] },
    ],
    mimeTypes: ["x-scheme-handler/perfnext-desk", "x-scheme-handler/opendesk"],
  },
};
