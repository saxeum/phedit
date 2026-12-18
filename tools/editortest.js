'use strict';
// Dev utility: assertion-style checks for editing and navigation behaviour.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');

setTimeout(() => { console.error('watchdog'); app.exit(2); }, 40000);

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 800, height: 500, show: true });
  await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
  // The page boots asynchronously (webfont, atlas, engine), so wait for the
  // renderer to exist instead of guessing at a delay.
  for (let i = 0; i < 100; i++) {
    const ready = await win.webContents.executeJavaScript('Boolean(window.__textRenderer)');
    if (ready) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  const result = await win.webContents.executeJavaScript(`(() => {
   try {
    const r = window.__textRenderer;
    const ed = () => r.source; // local Editor when no engine is attached
    const key = (k) => { r._onKeyDown({ key: k, preventDefault() {} }); };
    const type = (s) => { for (const ch of s) key(ch); };
    const reset = (s = '') => { ed().lines = s ? s.split('\\n') : ['']; ed().row = 0; ed().col = 0; ed().scroll = 0; r.invalidate(); };
    const out = [];
    const check = (name, actual, expected) => {
      const a = JSON.stringify(actual), e = JSON.stringify(expected);
      if (a !== e) out.push(name + ': got ' + a + ' want ' + e);
    };
    const dump = () => ({ lines: ed().lines, row: ed().row, col: ed().col });

    reset(); type('abc'); key('Home'); key('Delete');
    check('home+delete', dump(), { lines: ['bc'], row: 0, col: 0 });

    reset(); type('abc'); key('End'); key('Backspace');
    check('end+backspace', dump(), { lines: ['ab'], row: 0, col: 2 });

    reset(); type('a'); key('Enter'); type('b'); key('Backspace'); key('Backspace');
    check('join on backspace', dump(), { lines: ['a'], row: 0, col: 1 });

    reset(); type('ab'); key('Home'); key('ArrowLeft');
    check('left crosses lines', dump(), { lines: ['ab'], row: 0, col: 0 });

    reset('one\\ntwo'); key('ArrowDown'); key('ArrowRight'); type('!');
    check('down+right+insert', dump(), { lines: ['one', 't!wo'], row: 1, col: 2 });

    reset('one\\ntwo'); key('ArrowDown'); key('End'); key('ArrowUp'); key('End');
    check('up keeps column', dump(), { lines: ['one', 'two'], row: 0, col: 3 });

    reset('a'.repeat(200));
    r._ensureScene();
    const segs = r.layout.segs.length;
    key('End'); r._ensureScene();
    check('wrap segments > 1', segs > 1, true);
    check('end lands on last segment', r._visualPos().vrow, segs - 1);
    key('ArrowUp'); r._ensureScene();
    const afterUp = r._visualPos();
    check('up stays inside wrap', afterUp.vrow < segs - 1, true);

    reset('x\\ny'); key('ArrowDown'); key('Home'); key('Backspace');
    check('backspace at col0 joins up', dump(), { lines: ['xy'], row: 0, col: 1 });

    reset(); type('a\\tb');
    check('literal tab expands', dump(), { lines: ['a    b'], row: 0, col: 6 });

    reset('ab'); key('Home'); key('Tab');
    check('tab key inserts spaces', dump(), { lines: ['    ab'], row: 0, col: 4 });

    reset('ab'); ed().col = 1; const before = r.atlas.glyphs.size;
    key(' ');
    check('undo-less insert', dump(), { lines: ['a b'], row: 0, col: 2 });
    return { out };
   } catch (err) {
    return { error: String(err && err.stack ? err.stack : err) };
   }
  })()`);

  if (result.error) {
    console.log('page error:');
    console.log(result.error);
    app.exit(2);
    return;
  }
  const failures = result.out;

  if (failures.length) {
    console.log('FAIL');
    for (const f of failures) console.log('  ' + f);
    app.exit(1);
  } else {
    console.log('all editor checks passed');
    app.quit();
  }
});
