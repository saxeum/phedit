'use strict';
// Minimal TTF cmap reader (formats 4 and 12) -> set of codepoints.
const fs = require('node:fs');

function readCmap(file) {
  const b = fs.readFileSync(file);
  const numTables = b.readUInt16BE(4);
  let cmapOff = -1;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    const tag = b.toString('ascii', rec, rec + 4);
    if (tag === 'cmap') cmapOff = b.readUInt32BE(rec + 8);
  }
  if (cmapOff < 0) throw new Error('no cmap');
  const cps = new Set();
  const n = b.readUInt16BE(cmapOff + 2);
  for (let i = 0; i < n; i++) {
    const p = cmapOff + 4 + i * 8;
    const off = cmapOff + b.readUInt32BE(p + 4);
    const format = b.readUInt16BE(off);
    if (format === 4) {
      const segX2 = b.readUInt16BE(off + 6);
      const endO = off + 14, startO = endO + segX2 + 2;
      const deltaO = startO + segX2, rangeO = deltaO + segX2;
      for (let s = 0; s < segX2; s += 2) {
        const end = b.readUInt16BE(endO + s);
        const start = b.readUInt16BE(startO + s);
        const delta = b.readInt16BE(deltaO + s);
        const ro = b.readUInt16BE(rangeO + s);
        for (let c = start; c <= end && c !== 0xffff; c++) {
          let g;
          if (ro === 0) g = (c + delta) & 0xffff;
          else {
            const gi = rangeO + s + ro + (c - start) * 2;
            if (gi + 1 >= b.length) continue;
            g = b.readUInt16BE(gi);
            if (g) g = (g + delta) & 0xffff;
          }
          if (g) cps.add(c);
        }
      }
    } else if (format === 12) {
      const groups = b.readUInt32BE(off + 12);
      for (let g = 0; g < groups; g++) {
        const p2 = off + 16 + g * 12;
        const s = b.readUInt32BE(p2), e = b.readUInt32BE(p2 + 4);
        for (let c = s; c <= e; c++) cps.add(c);
      }
    }
  }
  return cps;
}

const cps = readCmap(process.argv[2]);
console.log('codepoints:', cps.size);
const probes = process.argv.slice(3).map((h) => parseInt(h, 16));
for (const p of probes) console.log(`U+${p.toString(16).toUpperCase().padStart(4, '0')}`, cps.has(p) ? 'yes' : 'NO');
const planes = { bmp: 0, smp: 0, pua15: 0, pua16: 0 };
for (const c of cps) {
  if (c <= 0xffff) planes.bmp++; else planes.smp++;
  if (c >= 0xf0000 && c <= 0xffffd) planes.pua15++;
  if (c >= 0x100000 && c <= 0x10fffd) planes.pua16++;
}
console.log(planes);
