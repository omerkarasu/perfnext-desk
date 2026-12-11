// Renders PerfNext Desk PNG & ICO assets from the PerfNext P brand icon: `pnpm icons` (runs in Electron).
//   brand/icons/icon-{16,32,48,192,512}.png & apple-touch-icon.png
//   web/public/{icon-32,icon-192,icon-512,apple-touch-icon}.png
//   desktop/build/icon.png (1024px macOS), icon-win.png (512px Windows), tray-icon.png (32px Tray), icon.ico, icons/512x512.png

const { app, BrowserWindow, nativeImage } = require("electron");
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..");
const repo = join(root, "..");
const brand = join(repo, "brand");
const appIconSvg = readFileSync(join(brand, "icons", "app-icon.svg"), "utf8");
const markSvg = readFileSync(join(brand, "logo", "mark.svg"), "utf8");

/** Packs multiple PNG buffers (sorted ascending by size) into a standard Windows .ico file. */
function packIco(frames) {
  const count = frames.length;
  const headerSize = 6;
  const dirEntrySize = 16;
  let offset = headerSize + dirEntrySize * count;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const dirs = [];
  for (const f of frames) {
    const entry = Buffer.alloc(dirEntrySize);
    const dim = f.size >= 256 ? 0 : f.size;
    entry.writeUInt8(dim, 0);
    entry.writeUInt8(dim, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(f.buf.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += f.buf.length;
    dirs.push(entry);
  }
  return Buffer.concat([header, ...dirs, ...frames.map((f) => f.buf)]);
}

async function renderSvgToPng(win, svgText, size) {
  const b64Svg = Buffer.from(svgText, "utf8").toString("base64");
  const dataUrl = await win.webContents.executeJavaScript(`
    new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas");
        c.width = ${size};
        c.height = ${size};
        const ctx = c.getContext("2d");
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, 0, 0, ${size}, ${size});
        resolve(c.toDataURL("image/png"));
      };
      img.onerror = (e) => reject(new Error("SVG load failed"));
      img.src = "data:image/svg+xml;base64,${b64Svg}";
    })
  `);
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
  return Buffer.from(base64, "base64");
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 256, height: 256, show: false });
  try {
    await win.loadURL("about:blank");
    const [
      png1024,
      png512,
      png256,
      png192,
      png180,
      png128,
      png64,
      png48,
      png32,
      png24,
      png16,
      mark256,
    ] = await Promise.all([
      renderSvgToPng(win, appIconSvg, 1024),
      renderSvgToPng(win, appIconSvg, 512),
      renderSvgToPng(win, appIconSvg, 256),
      renderSvgToPng(win, appIconSvg, 192),
      renderSvgToPng(win, appIconSvg, 180),
      renderSvgToPng(win, appIconSvg, 128),
      renderSvgToPng(win, appIconSvg, 64),
      renderSvgToPng(win, appIconSvg, 48),
      renderSvgToPng(win, appIconSvg, 32),
      renderSvgToPng(win, appIconSvg, 24),
      renderSvgToPng(win, appIconSvg, 16),
      renderSvgToPng(win, markSvg, 256),
    ]);

    mkdirSync(join(brand, "icons"), { recursive: true });
    writeFileSync(join(brand, "icons", "icon-512.png"), png512);
    writeFileSync(join(brand, "icons", "icon-192.png"), png192);
    writeFileSync(join(brand, "icons", "apple-touch-icon.png"), png180);
    writeFileSync(join(brand, "icons", "icon-48.png"), png48);
    writeFileSync(join(brand, "icons", "icon-32.png"), png32);
    writeFileSync(join(brand, "icons", "icon-16.png"), png16);

    mkdirSync(join(repo, "web", "public"), { recursive: true });
    writeFileSync(join(repo, "web", "public", "icon-512.png"), png512);
    writeFileSync(join(repo, "web", "public", "icon-192.png"), png192);
    writeFileSync(join(repo, "web", "public", "apple-touch-icon.png"), png180);
    writeFileSync(join(repo, "web", "public", "icon-32.png"), png32);

    writeFileSync(join(brand, "logo", "mark.png"), mark256);

    mkdirSync(join(root, "build", "icons"), { recursive: true });
    writeFileSync(join(root, "build", "icon.png"), png1024);
    writeFileSync(join(root, "build", "icon-win.png"), png512);
    writeFileSync(join(root, "build", "tray-icon.png"), png32);
    writeFileSync(join(root, "build", "icons", "512x512.png"), png512);
    writeFileSync(
      join(root, "build", "icon.ico"),
      packIco([
        { size: 16, buf: png16 },
        { size: 24, buf: png24 },
        { size: 32, buf: png32 },
        { size: 48, buf: png48 },
        { size: 64, buf: png64 },
        { size: 128, buf: png128 },
        { size: 256, buf: png256 },
      ]),
    );

    const check = nativeImage.createFromPath(join(root, "build", "icon-win.png"));
    console.log("PerfNext icons written; icon-win size:", check.getSize(), "ico bytes:", readFileSync(join(root, "build", "icon.ico")).length);
  } finally {
    win.destroy();
    app.quit();
  }
});
