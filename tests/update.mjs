// SPDX-License-Identifier: Apache-2.0
// Updates of the emulator files, with a stand-in that keeps files as the app does: by
// checksum, and with each new page only those that the page names.
//
//   node tests/update.mjs [provider.js]
import vm from 'vm';
import { check, finish, load } from './common.mjs';

const { source } = load();
const NAMES = ['a.js', 'unused.js', 'tinyarm-jit.js', 't.wasm', 'rootfs-000.bin.gz'],
  sha = x => x.padEnd(64, '0');
const set = (v, o = {}) =>
  Object.fromEntries(
    NAMES.map(n => [
      n,
      sha((n === 'unused.js' || n.startsWith('rootfs') ? 'same' : v) + NAMES.indexOf(n) + (o[n] || '')),
    ]),
  );
const listOf = s => ({
  manifest: { id: 'm' },
  files: Object.fromEntries(Object.entries(s).map(([n, h]) => [n, { sha256: h }])),
});
// server: list (its files.json), files (what each address really gives), up. works(sums):
// whether the emulator starts with these files.
function world(server, works) {
  const store = new Map(),
    folder = new Set();
  let page = null,
    o;
  const log = [];
  const get = name => {
    const f = o.files[name];
    if (typeof f === 'string') return 'text';
    if (!f) return null;
    if (folder.has(f.sha256)) return f.sha256;
    if (!server.up) return null;
    const real = server.files[f.url.split('/files/')[1]];
    log.push(name);
    if (real === f.sha256 && f.keep) folder.add(real);
    return real;
  };
  const host = {
    app: { osVersion: '26.6.2', memoryMB: 7600, platform: 'ios' },
    phone: {},
    sleep: ms => new Promise(r => setTimeout(r, ms / 500)),
    store: {
      get: k => (store.has(k) ? JSON.parse(store.get(k)) : null),
      set: (k, v) => store.set(k, JSON.stringify(v)),
      delete: k => store.delete(k),
    },
    fetch: async u => {
      if (!server.up) throw new Error('offline');
      return u.endsWith('files.json')
        ? { ok: true, status: 200, json: JSON.parse(JSON.stringify(server.list)) }
        : { ok: true, text: 'a'.repeat(64) };
    },
    browser: {
      open: async x => {
        const reused = !!page && page.up;
        if (!reused) {
          o = x;
          const named = new Set(
            Object.values(x.files)
              .filter(f => f.keep)
              .map(f => f.sha256),
          );
          for (const h of [...folder]) if (!named.has(h)) folder.delete(h);
          page = { up: true };
        }
        const p = page;
        return {
          reused,
          alive: async () => p.up,
          close: async () => {
            p.up = false;
          },
          messages: async () => ({
            async *[Symbol.asyncIterator]() {
              await new Promise(() => {});
            },
          }),
          evaluate: async (c, a) => {
            if (c === 'resumes') return false;
            for (const n of a.bring || [])
              if (get(n) === null && ![1, 2, 3].some(i => get('place' + i + '/' + n) != null))
                throw new Error('could not be downloaded: ' + n);
            const used = {};
            for (const n of ['a.js', 'tinyarm-jit-host.js', 't.wasm']) {
              const h = get(o.files[n] ? n : n.replace('-host', ''));
              if (h === null) throw new Error('not there: ' + n);
              used[n] = h;
            }
            if (!works(used)) throw new Error('CompileError');
            w.ran = used;
            return { version: 9 };
          },
        };
      },
    },
  };
  let C;
  vm.runInNewContext(source, {
    host,
    console: { log() {}, warn() {} },
    ComputerProvider: class {},
    registerComputerProvider: c => (C = c),
    URL,
  });
  const w = {
    store,
    folder,
    log,
    C,
    stop() {
      page.up = false;
    },
    async go(c, fresh) {
      log.length = 0;
      w.ran = null;
      try {
        await c.connect({ config: { source: 'http://files.test', cores: 4 } }, fresh);
        return '';
      } catch (e) {
        return e.message;
      }
    },
  };
  // as 1.0.1 leaves a computer: its list, the files its page asked for, no word about what was brought
  w.was101 = s => {
    store.set('installed', '"x"');
    store.set('files', JSON.stringify({ base: 'http://files.test', ...listOf(s) }));
    for (const n of ['a.js', 'tinyarm-jit.js', 't.wasm']) folder.add(s[n]);
  };
  return w;
}
const A = set('old'),
  B = set('new'),
  X = set('new', { 't.wasm': 'broken' }),
  good = u => !u['t.wasm'].includes('broken') && new Set([u['a.js'].slice(0, 3), u['t.wasm'].slice(0, 3)]).size === 1,
  is = (w, v) => w.ran && w.ran['t.wasm'].startsWith(v);
{
  const s = { up: false, list: listOf(B), files: B },
    w = world(s, good);
  w.was101(A);
  const c = new w.C();
  let m = await w.go(c);
  check('updated without a network: runs with the files it has', !m && is(w, 'old'), m);
  w.stop();
  m = await w.go(new w.C());
  check('and at the next start of the app', !m && is(w, 'old'), m);
  s.up = true;
  w.stop();
  m = await w.go(new w.C());
  check('network back: the new files', !m && is(w, 'new'), m);
  w.stop();
  s.up = false;
  m = await w.go(new w.C());
  check('offline again: they are here', !m && is(w, 'new') && !w.log.length, [m, w.log]);
  check('the old ones are gone by then', ![...w.folder].some(h => h.startsWith('old')), [...w.folder]);
}
{
  const s = { up: true, list: listOf(X), files: X },
    w = world(s, good);
  w.was101(A);
  const c = new w.C();
  let m = await w.go(c);
  check('a broken new file: the old ones in the same command', !m && is(w, 'old'), m);
  w.stop();
  m = await w.go(c);
  check('and for the next page', !m && is(w, 'old') && !w.log.length, [m, w.log]);
  w.stop();
  m = await w.go(new w.C());
  check('and when the app runs anew', !m && is(w, 'old'), m);
  s.list = listOf(B);
  s.files = B;
  w.stop();
  m = await w.go(new w.C());
  check('repaired there: the new files', !m && is(w, 'new'), m);
}
{
  const s = { up: true, list: listOf(B), files: { ...B, 't.wasm': undefined } },
    w = world(s, good);
  w.was101(A);
  s.files['t.wasm'] = null;
  const m = await w.go(new w.C());
  check('a file of the new set cannot be loaded: the old ones', !m && is(w, 'old'), m);
}
{
  const s = { up: true, list: listOf(B), files: { ...B, 'a.js': A['a.js'] } },
    w = world(s, good);
  w.was101(A);
  const m = await w.go(new w.C());
  check(
    'an address that still gives one old file: the old ones, no mixture',
    !m && is(w, 'old') && w.ran['a.js'] === A['a.js'],
    m,
  );
}
{
  const s = { up: true, list: listOf(A), files: A },
    w = world(s, good);
  w.store.set('x', '1');
  let m = await w.go(new w.C());
  check('a new computer', !m && is(w, 'old'), m);
  s.list = listOf(X);
  s.files = X;
  w.stop();
  m = await w.go(new w.C(), true);
  check('a test of the computer with broken files says so', /Compile/.test(m), m);
  w.stop();
  m = await w.go(new w.C());
  check('and it still runs afterwards', !m && is(w, 'old'), m);
}
finish();
