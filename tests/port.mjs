// SPDX-License-Identifier: Apache-2.0
// Bytes for the machine: the page writes them into the emulator's ring straight, without
// the text (hexadecimal) that the ring's messages are made of. Here both ways are taken,
// for many lengths and places, and must leave the same ring.
//
//   node tests/port.mjs [provider.js]
import vm from 'vm';
import { check, finish, load } from './common.mjs';

const { page } = load();
const code = page.slice(page.indexOf('<script>') + 8, page.lastIndexOf('</script>'));
const cut = (from, to) => {
  const start = code.indexOf(from),
    end = code.indexOf(to);
  if (start < 0 || end < start) throw new Error(`the page has changed: ${from} ... ${to}`);
  return code.slice(start, end);
};
const src =
  'const enc = new TextEncoder(), PORT = 64; let ring, ringCtl;\n' +
  cut('function feed(', '// Straight into') +
  cut('const PORT_HEAD', 'const nibble') +
  `
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
function asText(u8) {
  for (let i = 0; i < u8.length; i += 16384) {
    let s = '';
    for (const b of u8.subarray(i, i + 16384)) s += HEX[b];
    feed('I|' + PORT + '|' + s);
  }
}
set = { toPort, asText, use(r, c) { ring = r; ringCtl = c; } };`;
const g = { TextEncoder, Uint8Array, Array, Atomics, set: null };
vm.createContext(g);
vm.runInContext(src, g);
let n = 0,
  bad = 0;
for (const len of [0, 1, 2, 8, 9, 255, 256, 4096, 16383, 16384, 16385, 32768, 40000])
  for (const at of [
    0,
    1,
    5,
    (1 << 20) - 1,
    (1 << 20) - 2,
    (1 << 20) - 9,
    (1 << 20) - 12,
    (1 << 20) - 13,
    (1 << 20) - 14,
    (1 << 20) - 20001,
  ]) {
    const u = new Uint8Array(len).map((_, i) => ((i * 2654435761) >>> 13) & 255),
      out = [];
    for (const f of [g.set.asText, g.set.toPort]) {
      const r = new Uint8Array(1 << 20),
        c = new Int32Array(new SharedArrayBuffer(16));
      c[1] = at;
      g.set.use(r, c);
      f(u);
      out.push(c[1] + ':' + Buffer.from(r).toString('latin1'));
    }
    n++;
    if (out[0] !== out[1]) bad++;
  }
check(n + ' cases', bad === 0, bad + ' differ');
finish();
