// SPDX-License-Identifier: Apache-2.0
// Shared Wasm memory allocation and guest RAM sizing for the configured memory setting.
//   node tests/emulator-tuning.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { check, finish } from './common.mjs';

const worker = fs.readFileSync('files/microterm-worker.js', 'utf8');
const manifest = JSON.parse(fs.readFileSync('files.json', 'utf8'));
const digest = s => createHash('sha256').update(s).digest('hex');

// Extract the exact functions and boot sizing expression from the shipped worker.
const fn = name => {
  const at = worker.indexOf(`function ${name}(`);
  if (at < 0) throw new Error('missing ' + name);
  let depth = 0, started = false;
  for (let i = at; i < worker.length; i++) {
    if (worker[i] === '{') { depth++; started = true; }
    else if (worker[i] === '}' && --depth === 0 && started) return worker.slice(at, i + 1);
  }
  throw new Error('unterminated ' + name);
};
const bootBlock = /  const headroom = 256;\n  const ceiling = .*?\n  const guestRamMiB = [\s\S]*?;\n/.exec(worker);
check('boot sizing expression is present', !!bootBlock);
const source = [fn('resolveDesktopGuestRamMiB'), fn('resolveIOSGuestRamMiB'), fn('allocateSharedWasmMemory'),
  'function pickGuestRam(message, grantedWasmMiB) {' + bootBlock[0] + '  return guestRamMiB;\n}'].join('\n').replace(/WebAssembly\.Memory/g, '__WebAssembly.Memory');

function sandbox(attempts) {
  const tried = [];
  const ctx = vm.createContext({
    SharedArrayBuffer: class { constructor(bytes) { this.byteLength = bytes; } }, Math, Number, Error,
    WebAssembly: undefined,
    __WebAssembly: {
      Memory: function ({ initial }) {
        tried.push(initial);
        if (attempts && !attempts.includes(initial)) throw new RangeError('refused');
        return { buffer: new SharedArrayBuffer(initial * 65536) };
      },
    },
  });
  vm.runInContext(source, ctx);
  return { ctx, tried };
}

let s = sandbox([]);
try { s.ctx.allocateSharedWasmMemory(false, 24576); } catch {}
check('1 GiB setting requests 24576 pages first and never a larger cap', JSON.stringify(s.tried) === '[24576,16384,8192]', s.tried);
s = sandbox([16384]);
check('falls back to smaller caps when the requested one is refused', s.ctx.allocateSharedWasmMemory(false, 24576).grantedWasmMiB === 1024 && JSON.stringify(s.tried) === '[24576,16384]', s.tried);
s = sandbox([]);
try { s.ctx.allocateSharedWasmMemory(false, 16384); } catch {}
check('0.5 GiB setting requests 16384 pages', JSON.stringify(s.tried) === '[16384,8192]', s.tried);

s = sandbox();
check('1 GiB guest memory is honored when 1536 MiB Wasm memory is granted', s.ctx.pickGuestRam({ guestRamMiB: 1024, maxMemoryPages: 24576, isIOS: false }, 1536) === 1024);
check('0.5 GiB guest memory is honored when 1024 MiB is granted', s.ctx.pickGuestRam({ guestRamMiB: 512, maxMemoryPages: 16384, isIOS: false }, 1024) === 512);
check('guest memory is clamped when Wasm memory falls back under pressure', s.ctx.pickGuestRam({ guestRamMiB: 1024, maxMemoryPages: 24576, isIOS: false }, 1024) === 768);
check('iOS path keeps its conservative 384 MiB at 1024 MiB granted', s.ctx.pickGuestRam({ isIOS: true }, 1024) === 384);
check('iOS path clamps to ceiling when granted memory is small', s.ctx.pickGuestRam({ isIOS: true }, 512) === 256);

check('files.json matches the modified worker', digest(worker) === manifest.files['microterm-worker.js'].sha256);
check('WASM_TAG is unchanged', worker.includes("self.WASM_TAG = '" + manifest.files['tinyarm.wasm'].sha256.slice(0, 16) + "'"));
check('patch file exists and is applied in build.py', fs.existsSync('patches/noctis-memory-tuning-web.patch') && fs.readFileSync('scripts/build.py', 'utf8').includes("apply(tree, 'noctis-memory-tuning-web.patch')"));
check('patch hunks are present in the shipped worker', (() => {
  const lines = fs.readFileSync('patches/noctis-memory-tuning-web.patch', 'utf8').split('\n');
  const added = lines.filter(l => l.startsWith('+') && !l.startsWith('+++')).map(l => l.slice(1).trim());
  const removed = lines.filter(l => l.startsWith('-') && !l.startsWith('---')).map(l => l.slice(1).trim());
  return added.length >= 5 && added.every(l => worker.includes(l)) && removed.every(l => !worker.includes(l));
})());

finish();
