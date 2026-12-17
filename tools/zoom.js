'use strict';
// Dev utility: crop a region of a PNG and scale it with nearest-neighbour.
// usage: electron tools/zoom.js in.png out.png x y w h scale
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const [inFile, outFile, x, y, w, h, scale] = process.argv.slice(2);

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 400, height: 300, show: false });
  const dataUrl = 'data:image/png;base64,' +
    fs.readFileSync(path.resolve(inFile)).toString('base64');
  await win.loadURL('data:text/html,<canvas id=c></canvas>');
  const out = await win.webContents.executeJavaScript(`(async () => {
    const img = new Image();
    img.src = ${JSON.stringify(dataUrl)};
    await img.decode();
    const c = document.getElementById('c');
    c.width = ${w} * ${scale};
    c.height = ${h} * ${scale};
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, ${x}, ${y}, ${w}, ${h}, 0, 0, c.width, c.height);
    return c.toDataURL('image/png');
  })()`);
  fs.writeFileSync(path.resolve(outFile),
    Buffer.from(out.split(',')[1], 'base64'));
  app.quit();
});
