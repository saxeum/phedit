'use strict';
// Drives the real app (NVIM=1) and asserts the Neovim engine works end to end.
// usage: NVIM=1 NVIM_TEST=tools/nvimtest.js npx electron .
const path = require('node:path');
const fs = require('node:fs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = async function run({ win, app }) {
  const js = (code) => win.webContents.executeJavaScript(code);
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.resolve(name), img.toPNG());
  };

  // Wait for the nvim source to take over the renderer.
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    ready = await js('!!(window.__textRenderer && window.__textRenderer.source && window.__textRenderer.source.applyDelta)');
    if (!ready) await sleep(100);
  }
  if (!ready) throw new Error('nvim source never attached');

  const state = () => js(`(() => {
    const s = window.__textRenderer.source;
    return {
      lines: s.lines, row: s.row, col: s.col, byteCol: s.byteCol, mode: s.mode,
      name: s.name, cursorStyle: s.cursorStyle, status: s.statusLabel,
      grid: [s.gridCols, s.gridRows],
    };
  })()`);

  const press = (keys) => js(`(() => {
    for (const key of ${JSON.stringify(keys)}) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
    return 'ok';
  })()`);

  const type = async (text) => {
    for (const ch of text) {
      await press(ch === '\n' ? ['Enter'] : ch === '\t' ? ['Tab'] : [ch]);
    }
  };

  const results = [];
  const check = (name, cond, info) => {
    const line = `${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ` -> ${JSON.stringify(info)}`}`;
    results.push(line);
    console.log(line); // stream progress: a hang shows where it stopped
  };

  // 1. insert mode typing straight into nvim
  let s = await state();
  check('engine attached, empty buffer', s.lines.length === 1 && s.lines[0] === '', s);
  check('starts in normal mode with block caret', s.mode === 'n' && s.cursorStyle === 'block', s);

  await press(['i']);
  await type('hello from neovim');
  await sleep(120);
  s = await state();
  check('insert mode + bar caret', s.mode === 'i' && s.cursorStyle === 'bar', s);
  check('typed text landed in the buffer', s.lines[0] === 'hello from neovim', s);
  check('cursor tracks the caret', s.row === 0 && s.col === 17, s);
  await shot('nvim-insert.png');

  // 2. escape, new line, normal-mode operators
  await press(['Escape']);
  await press(['o']);
  await type('second line');
  await press(['Escape']);
  await sleep(120);
  s = await state();
  check('o opened a new line', s.lines.length === 2 && s.lines[1] === 'second line', s);
  check('back to normal mode / block caret', s.mode === 'n' && s.cursorStyle === 'block', s);

  await press(['g', 'g']);
  await press(['d', 'd']);
  await sleep(120);
  s = await state();
  check('dd deleted line 1', s.lines.length === 1 && s.lines[0] === 'second line', s);

  await press(['u']);
  await sleep(120);
  s = await state();
  check('u restored line 1', s.lines.length === 2 && s.lines[0] === 'hello from neovim', s);

  // 3. ex command through the colon
  await press([':']);
  await type('set nohlsearch');
  await press(['Enter']);
  await sleep(120);
  s = await state();
  check('ex command returns to normal mode', s.mode === 'n', s);

  // 4. yank/put round trip (registers live on the nvim side)
  await press(['g', 'g']);
  await press(['y', 'y']);
  await press(['p']);
  await sleep(150);
  s = await state();
  check('yy/p duplicated the line', s.lines.length === 3 && s.lines[1] === 'hello from neovim', s);

  // 5. multibyte: cursor columns must be code points, not bytes
  await press(['g', 'g']);
  await press(['d', 'd']);
  await press(['g', 'g']);
  await press(['A']);
  await type(' \u00e9\u4e16\u754c');
  await press(['Escape']);
  await sleep(150);
  s = await state();
  const mb = s.lines[0];
  check('multibyte insert ok', mb === '\u00e9\u4e16\u754c' || mb.endsWith('\u00e9\u4e16\u754c'), s);
  // normal mode leaves the cursor *on* the last character, and the column is a
  // code point index (byte offsets would be larger for these characters)
  check('cursor column is in code points (not bytes)',
    s.col === Array.from(mb).length - 1 && s.col !== new TextEncoder().encode(mb).length - 1,
    { col: s.col, cps: Array.from(mb).length, bytes: new TextEncoder().encode(mb).length });

  // 6. clicking: place the caret with a pointer event
  await js(`(() => {
    const c = document.getElementById('screen');
    const r = c.getBoundingClientRect();
    const R = window.__textRenderer;
    const L = R.layout;
    c.dispatchEvent(new PointerEvent('pointerdown', {
      clientX: r.left + (L.marginX + R.cellW * 3) / window.devicePixelRatio,
      clientY: r.top + (L.marginY + L.lineH * 0.5) / window.devicePixelRatio,
      bubbles: true,
    }));
  })()`);
  await sleep(150);
  s = await state();
  check('click moved the cursor into line 1', s.row === 0 && s.col >= 2 && s.col <= 4, s);

  // 7. a longer buffer, wrapping + scrolling
  await press(['g', 'g']);
  const bigCommand = ':call setline(1, map(range(1,200), {i,v -> "line " .. v .. " " .. repeat("x", v % 40)}))<CR>';
  console.log('  sending:', JSON.stringify(bigCommand));
  console.log('  mode before big command:', await js('window.__textRenderer.source.mode'),
    'cursor:', await js('JSON.stringify([window.__textRenderer.source.row, window.__textRenderer.source.col])'));
  await js(`window.nvimApi.input(${JSON.stringify(bigCommand)})`);
  await sleep(400);
  s = await state();
  const truth = await js('window.nvimApi.reload().then((p) => p.lines.length)');
  if (s.lines.length !== 200) {
    const messages = await js(`window.nvimApi.execLua('return vim.fn.execute("messages")', [])`);
    console.log('  nvim messages:', JSON.stringify(messages).slice(0, 400));
    console.log('  cmdline:', await js(`window.nvimApi.execLua('return vim.fn.getcmdline()', [])`));
    console.log('  cmdtype:', await js(`window.nvimApi.execLua('return vim.fn.getcmdtype()', [])`));
  }
  check('200-line buffer replaced the text', s.lines.length === 200,
    { cached: s.lines.length, nvim: truth, mode: s.mode });
  await press(['G']);
  await sleep(250);
  s = await state();
  const scroll = await js('window.__textRenderer.source.scroll');
  check('G scrolls the view to the end', scroll > 0, { scroll, row: s.row });
  await shot('nvim-long.png');

  await press(['g', 'g']);
  await sleep(250);
  await shot('nvim-normal.png');

  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL'));
  console.log(failed.length ? `${failed.length} FAILED` : 'all nvim checks passed');
  app.exit(failed.length ? 1 : 0);
};
