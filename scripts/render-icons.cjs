// Renders scripts/icons.svg.cjs into resources/ with Chromium (no extra tools needed):
//   npx electron scripts/render-icons.cjs
// Writes icon.png (1024), icon.icns (via iconutil), trayTemplate(@2x), trayActiveTemplate(@2x), dot-*(@2x).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { app, BrowserWindow } = require('electron');
const art = require('./icons.svg.cjs');

const out = path.resolve(__dirname, '../resources');

async function render(win, svg, size) {
  const url = await win.webContents.executeJavaScript(`(async () => {
    const img = new Image();
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(${JSON.stringify(svg)});
    await img.decode();
    const c = document.createElement('canvas');
    c.width = c.height = ${size};
    c.getContext('2d').drawImage(img, 0, 0, ${size}, ${size});
    return c.toDataURL('image/png');
  })()`);
  return Buffer.from(url.split(',')[1], 'base64');
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL('data:text/html,<html><body></body></html>');
  const write = async (name, svg, size) => fs.writeFileSync(path.join(out, name), await render(win, svg, size));

  const icon = art.appIcon();
  await write('icon.png', icon, 1024);

  // .icns from a full iconset
  const set = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-icon-')) + '/icon.iconset';
  fs.mkdirSync(set);
  for (const s of [16, 32, 128, 256, 512]) {
    fs.writeFileSync(path.join(set, `icon_${s}x${s}.png`), await render(win, icon, s));
    fs.writeFileSync(path.join(set, `icon_${s}x${s}@2x.png`), await render(win, icon, s * 2));
  }
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', set, '-o', path.join(out, 'icon.icns')]);
  fs.rmSync(path.dirname(set), { recursive: true, force: true });

  for (const [scale, suffix] of [[1, ''], [2, '@2x']]) {
    await write(`trayTemplate${suffix}.png`, art.trayGlyph(false), 18 * scale);
    await write(`trayActiveTemplate${suffix}.png`, art.trayGlyph(true), 18 * scale);
    for (const [name, color] of [['green', '#30D158'], ['yellow', '#FFD60A'], ['red', '#FF453A'], ['grey', '#98989D']]) {
      await write(`dot-${name}${suffix}.png`, art.dot(color), 16 * scale);
    }
  }
  console.log('icons written to', out);
  app.quit();
});
