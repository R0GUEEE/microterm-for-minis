// SPDX-License-Identifier: Apache-2.0
// The provider file's own logic with a made-up app: memory, the steps of JIT, what happens
// when the page ends, where files come from, updates.
//
//   node tests/provider.mjs [provider.js]
import vm from 'vm';
import { check, failure, finish, later, load } from './common.mjs';

const { source, page } = load();

// An app with one computer. `die` says whether iOS ends the page at a start, `resumes`
// whether there is a saved machine, `web` answers for files.json. `args` has what the
// page was started with each time, `opened` the files that it was given.
function world({ mem, os = '18.3', platform = 'ios', die = () => false, resumes = false, web = null } = {}) {
  const store = new Map(),
    args = [];
  let shown = null,
    w;
  const host = {
    app: { osVersion: os, memoryMB: mem, platform },
    phone: {},
    uuid: () => 'id' + Math.random(),
    sleep: ms => new Promise(r => setTimeout(r, ms / 500)),
    store: {
      get: k => (store.has(k) ? JSON.parse(store.get(k)) : null),
      set: (k, v) => store.set(k, JSON.stringify(v)),
      delete: k => store.delete(k),
    },
    fetch: async u =>
      web && u.endsWith('files.json')
        ? web(u)
        : u.endsWith('files.json')
          ? { ok: true, status: 200, json: { manifest: { id: 'm' }, files: {} } }
          : { ok: true, text: 'a'.repeat(64) },
    browser: {
      open: async o => {
        w.opened = o;
        const reused = !!shown && shown.up;
        if (!reused)
          shown = {
            up: true,
            alive: async function () {
              return this.up;
            },
            close: async function () {
              this.up = false;
              this.over();
            },
            over() {},
            messages: async function (n) {
              if (n === 'phone') {
                const p = this;
                return {
                  async *[Symbol.asyncIterator]() {
                    const e = await new Promise(r => {
                      p.over = r;
                    });
                    if (e) throw e;
                  },
                };
              }
              return {
                async *[Symbol.asyncIterator]() {
                  yield { x: 0 };
                },
                return() {},
              };
            },
            evaluate: async function (c, a) {
              if (c === 'resumes') return w.resumes;
              if (c === 'start(arg)') {
                if (!this.booting) {
                  a.host = w.opened.files['tinyarm-jit.js'];
                  a.step = !a.jit ? 2 : /~68/.test(a.host) ? 1 : 0;
                  args.push(a);
                  this.booting = (async () => {
                    if (w.slow) await new Promise(r => setTimeout(r, 20));
                    if (w.fail) throw new Error(w.fail);
                    if (w.die(a)) {
                      this.up = false;
                      w.resumes = false;
                      throw new Error('the page is gone');
                    }
                    return { version: 9 };
                  })();
                }
                return this.booting;
              }
            },
          };
        const p = Object.create(shown);
        p.reused = reused;
        for (const k of ['alive', 'close', 'evaluate', 'messages']) p[k] = shown[k].bind(shown);
        return p;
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
    Date: { now: () => Date.now() + (w ? w.now : 0) },
  });
  w = {
    C,
    args,
    store,
    resumes,
    die,
    now: 0,
    kill() {
      shown.up = false;
    },
    crash() {
      shown.up = false;
      shown.over(new Error('the page has ended'));
    },
    async shut() {
      shown.up = false;
      shown.over(new Error('the browser was closed'));
    },
    cfg: Object.fromEntries(C.fields.filter(f => f.default !== undefined).map(f => [f.key, f.default])),
    start(c = {}) {
      return new C().connect({ config: { source: 'http://files.test', ...w.cfg, ...c } });
    },
  };
  return w;
}
for (const [mem, os, gb, set] of [
  [undefined, '', 1024],
  [undefined, '18.3', 512],
  [3752, '18.3', 512],
  [3752, '26.5', 512],
  [5600, '18.6', 512],
  [5600, '26.1', 1024],
  [7600, '27.3', 1024],
  [3752, '18.3', 512, 1],
  [7600, '18.3', 512, 1],
  [7600, '18.3', 512, 2],
  [7600, '18.3', 512, 0.75],
  [3752, '18.3', 512, 0.6],
  [7600, '18.7.2', 512],
  [7600, '26.0', 1024],
  [3752, '18.3', 512, 0.2],
  [7600, '27.3', 768, 0.75],
  [7600, '18.3', 512, 0.5],
  [3752, '26.5', 1024, 1],
  [7600, '27.3', 512, 0.5],
  [7600, '27.0', 1024, 2],
]) {
  const w = world({ mem, os });
  await w.start(set ? { memory: set } : {});
  check(
    `phone ${mem} MB, iOS ${os || 'unknown'}, setting ${set}: ${gb} MB`,
    w.args[0].memoryMB === gb,
    w.args[0].memoryMB,
  );
}
for (const [mem, os, gb, set] of [
  [16384, '15.7', 1024],
  [16384, '15.7', 1024, 1],
  [8192, '26.1', 1024],
]) {
  const w = world({ mem, os, platform: 'macos' });
  await w.start(set ? { memory: set } : {});
  check(`macOS ${os}, set to ${set || 'nothing'}: ${gb} MB`, w.args[0].memoryMB === gb, w.args[0].memoryMB);
}
const steps = w => w.args.map(a => a.step).join();
for (const [os, first] of [
  ['18.3', 0],
  ['26.5', 0],
  ['27.0', 1],
  ['27.0.1', 1],
  ['27.2.1', 1],
  ['27.3', 0],
  ['27.10', 0],
  ['28.0', 0],
  ['', 0],
]) {
  const w = world({ os });
  await w.start();
  check(`iOS ${os || 'unknown'}: starts at step ${first}`, steps(w) === '' + first, steps(w));
}
{
  const w = world({ os: '27.0.1' });
  await w.start();
  const f = w.opened.files['tinyarm-jit.js'];
  let bits = 0;
  const g = {
    TinyArmJitHost: class {
      caps() {
        return 103;
      }
    },
    importScripts(n) {
      if (n !== 'tinyarm-jit-host.js') throw 1;
    },
  };
  vm.runInNewContext(f, g);
  check(
    'no tail calls, the small pool: 103 -> 291',
    new g.TinyArmJitHost().caps() === ((103 & ~68) | 256),
    new g.TinyArmJitHost().caps(),
  );
  const v = world();
  await v.start();
  const h = {
    TinyArmJitHost: class {
      constructor(c) {
        this.c = c;
      }
      caps() {
        return this.c;
      }
    },
    importScripts() {},
  };
  vm.runInNewContext(v.opened.files['tinyarm-jit.js'], h);
  check(
    'elsewhere tail calls stay: 103 -> 295, off stays 0, a Mac stays',
    new h.TinyArmJitHost(103).caps() === ((103 & ~64) | 256) &&
      new h.TinyArmJitHost(0).caps() === 0 &&
      new h.TinyArmJitHost(167).caps() === 167,
  );
}
{
  const w = world({ die: a => a.step === 0 });
  check(
    'ended with tail calls: goes on in the same start without them',
    (await failure(w.start())) === '' && steps(w) === '0,1',
    steps(w),
  );
  w.kill();
  await w.start();
  check('stays there', steps(w) === '0,1,1');
}
{
  const w = world({ die: a => a.jit });
  check(
    'ended with JIT: goes on without, in the same start',
    (await failure(w.start())) === '' && steps(w) === '0,1,2',
    steps(w),
  );
  const P = new w.C();
  P.connect = async () => ({
    messages: async () => ({
      async *[Symbol.asyncIterator]() {
        yield { x: 0 };
      },
      return() {},
    }),
    evaluate: async () => {},
  });
  P.request = () => ({});
  const run = async (jit = true) => {
    const o = [];
    for await (const m of P.exec(
      { command: 'true' },
      { config: { ...w.cfg, source: 'http://files.test', jit }, signal: { aborted: false, addEventListener() {} } },
    ))
      o.push(m);
    return o;
  };
  const a = await run(),
    b = await run();
  check(
    'the first command says so, once',
    /without JIT/.test(a[0].stderr) && a.length === 2 && b.length === 1,
    JSON.stringify([a, b]),
  );
  w.kill();
  w.die = () => false;
  await w.start();
  check('stays off', w.args.at(-1).step === 2);
  w.kill();
  await w.start({ jit: false });
  check('switched off by the user: nothing is said', (await run(false)).length === 1);
  w.kill();
  await w.start();
  check('off and on again: from the start', w.args.at(-1).step === 0);
}
{
  const w = world(),
    c = new w.C(),
    cfg = { config: { source: 'http://files.test', ...w.cfg } };
  await c.connect(cfg);
  await c.connect(cfg);
  w.crash();
  await later(5);
  await c.connect(cfg);
  check('ended right after its start: the next one goes a step down', steps(w) === '0,1', steps(w));
  w.now += 11000;
  w.crash();
  await later(5);
  await c.connect(cfg);
  check('ended later, as when memory is short: stays', steps(w) === '0,1,1', steps(w));
  await w.shut();
  await later(5);
  await c.connect(cfg);
  check('closed by the app right after a start: stays', steps(w) === '0,1,1,1', steps(w));
  const k = w.store.get('jit');
  w.store.set('jit', JSON.stringify({ ...JSON.parse(k), since: Date.now() - 8 * 86400000 }));
  await w.shut();
  await c.connect(cfg);
  check('a week later: everything is tried again', w.args.at(-1).step === 0 && !w.store.has('jit'));
}
{
  const w = world({ resumes: true }),
    c = new w.C(),
    cfg = { config: { source: 'http://files.test', ...w.cfg } };
  await c.connect(cfg);
  w.crash();
  w.resumes = false;
  await later(5);
  await c.connect(cfg);
  check('a saved machine that ends right after it came back: a new one, same JIT', steps(w) === '0,0', steps(w));
  w.crash();
  await later(5);
  await c.connect(cfg);
  check('and a new one that ends as well: a step down', steps(w) === '0,0,1', steps(w));
}
{
  const w = world({ die: a => a.jit });
  await w.start();
  w.kill();
  w.die = () => false;
  await w.start({ memory: 0.5 });
  check('another setting: JIT is tried again', w.args.at(-1).step === 0);
}
{
  const w = world({ resumes: true });
  let n = 0;
  w.die = () => !n++;
  check(
    'a saved machine that ends the page: a new one with the same JIT',
    (await failure(w.start())) === '' && steps(w) === '0,0' && !w.store.has('jit'),
    steps(w),
  );
}
{
  const w = world({ die: () => true });
  const m = await failure(w.start());
  check('without JIT too: says what to lower', /Lower Memory/.test(m) && steps(w) === '0,1,2', m + steps(w));
}
{
  const w = world({ die: () => true, resumes: true });
  const m = await failure(w.start());
  check('after a saved machine as well', /Lower Memory/.test(m) && steps(w) === '0,0,1,2', steps(w));
}
{
  const w = world({ die: a => a.step === 0 });
  w.slow = true;
  const c = new w.C(),
    cfg = { config: { source: 'http://files.test', ...w.cfg } };
  await Promise.all([c.connect(cfg), c.connect(cfg), c.connect(cfg)]);
  check('three commands at once: one step for one page', steps(w) === '0,1', steps(w));
}
{
  const w = world({ die: a => a.jit });
  const m = await failure(w.start({ jit: false }));
  check('switched off by the user', m === '' && steps(w) === '2', steps(w));
}
{
  const w = world();
  w.fail = 'in the page: the system could not be downloaded: 404';
  const m = await failure(w.start());
  check('another failure stays as it is, JIT stays on', /404/.test(m) && !w.store.has('jit') && w.args.length === 1, m);
}
{
  const w = world(),
    c = new w.C(),
    cfg = { config: { source: 'http://files.test', ...w.cfg } };
  w.fail = 'no network';
  const r = await Promise.all([
    failure(c.connect(cfg)),
    failure(c.connect(cfg)),
    later(1).then(() => failure(c.connect(cfg))),
  ]);
  check(
    'three commands wait for a start that fails: all say why, JIT stays on',
    r.every(m => m === 'no network') && !w.store.has('jit'),
    JSON.stringify([r, w.store.get('jit')]),
  );
  w.fail = '';
  await c.connect(cfg);
  w.crash();
  await later(5);
  await c.connect(cfg);
  check('and a page that iOS ends later is still noticed', w.args.at(-1).step === 1, steps(w));
}
{
  const w = world({ os: '17.0' });
  await w.start();
  check('the page is told the system', w.args[0].os === 'iOS 17.0');
}
const LIST = {
  manifest: { id: 'm' },
  files: {
    'a.js': { sha256: '1'.repeat(64) },
    'tinyarm-jit.js': { sha256: '3'.repeat(64) },
    'rootfs-000.bin.gz': { sha256: '2'.repeat(64) },
  },
};
{
  const raw = 'https://raw.githubusercontent.com/o/r/main',
    asked = [];
  const w = world({
    web: async u => {
      asked.push(u);
      return u.startsWith(raw) ? { ok: false, status: 429 } : { ok: true, status: 200, json: LIST };
    },
  });
  await w.start({ source: raw });
  check(
    '429 from GitHub: the list comes from jsDelivr',
    asked[1] === 'https://cdn.jsdelivr.net/gh/o/r@main/files.json',
    asked,
  );
  const f = w.opened.files;
  check(
    'the JIT host is ours, the real one beside it',
    /tinyarm-jit-host/.test(f['tinyarm-jit.js']) &&
      f['tinyarm-jit-host.js'].url.endsWith('/files/tinyarm-jit.js') &&
      f['place1/tinyarm-jit-host.js'].url === raw + '/files/tinyarm-jit.js' &&
      w.args[0].bring.includes('tinyarm-jit-host.js'),
    JSON.stringify(f),
  );
  check(
    'every file from the place that answered first, the others behind it',
    f['a.js'].url.startsWith('https://cdn.') &&
      f['place1/a.js'].url === raw + '/files/a.js' &&
      f['place2/rootfs-000.bin.gz'].url.startsWith('https://fastly.'),
    JSON.stringify(f),
  );
  check(
    'all are kept and brought',
    f['rootfs-000.bin.gz'].keep && w.args[0].bring.length === 3 && w.args[0].places === 3,
    JSON.stringify(w.args[0]),
  );
  w.kill();
  await w.start({ source: raw });
  check(
    'only once',
    w.args[1].bring.length === 0 &&
      w.args[1].places === 1 &&
      !w.opened.files['place1/a.js'] &&
      !w.opened.files['rootfs-000.bin.gz'].keep &&
      w.opened.files['a.js'].keep,
  );
  w.kill();
  w.fail = 'x';
  await failure(w.start({ source: raw }));
  w.fail = '';
  await w.start({ source: raw });
  check('again after a start that failed', w.args.at(-1).bring.length === 3);
}
{
  const w = world({ web: async () => ({ ok: true, json: LIST }) });
  w.store.set('installed', '"x"');
  await w.start({ source: 'http://files.test:8800/' });
  check(
    'a computer that has its disk does not fetch the image again',
    JSON.stringify(w.args[0].bring) === '["a.js","tinyarm-jit-host.js"]' && w.args[0].places === 1,
  );
}
{
  const raw = 'https://raw.githubusercontent.com/o/r/main';
  const w = world({
    web: u => (u.startsWith(raw) ? new Promise(() => {}) : Promise.resolve({ ok: true, status: 200, json: LIST })),
  });
  await w.start({ source: raw });
  check(
    'a place that never answers is left',
    w.opened.files['a.js'].url.startsWith('https://cdn.'),
    JSON.stringify(w.opened.files),
  );
}
{
  const w = world({ web: u => new Promise(() => {}) });
  const m = await failure(w.start({ source: 'http://files.test:8800' }));
  check('nothing answers: says so', /answered nothing/.test(m), m);
}
{
  const w = world({ web: async () => ({ ok: false, status: 500 }) });
  const m = await failure(w.start({ source: 'https://cdn.jsdelivr.net/gh/o/r@v1.0/sub' }));
  check(
    'no place answers: all are named',
    (m.match(/answered 500/g) || []).length === 3 && /raw\.githubusercontent\.com\/o\/r\/v1\.0\/sub/.test(m),
    m,
  );
}
for (const [os, late] of [
  ['26.2', true],
  ['26.2.1', true],
  ['26.20', false],
  ['26.1', false],
  ['26.3', true],
  ['26.3.1', true],
  ['26.4.1', false],
  ['26.6.2', false],
  ['18.3', false],
  ['27.2', false],
  ['', false],
]) {
  const w = world({ os });
  await w.start();
  check(
    `iOS ${os || 'unknown'}: cores made ${late ? 'late' : 'as always'}`,
    /cpu-worker/.test(w.opened.files['tinyarm-jit.js']) === late,
  );
}
{
  const w = world({ os: '26.2.1' });
  await w.start();
  const made = [],
    bound = [];
  class Host {
    constructor() {}
    caps() {
      return 103;
    }
    bind(i) {
      bound.push([this, i.exports]);
    }
  }
  const g = {
    self: { location: 'http://localhost:1/k/microterm-cpu-worker.js' },
    TinyArmJitHost: Host,
    importScripts() {},
    Object,
    WebAssembly: {
      instantiate() {
        throw new Error('the old one');
      },
      Instance: class {
        constructor(m, i) {
          made.push([m, i]);
          this.exports = { entry: () => 'runs' };
        }
      },
    },
  };
  vm.runInNewContext(w.opened.files['tinyarm-jit.js'], g);
  const h = new Host(),
    i = await g.WebAssembly.instantiate('module', 'imports');
  h.bind(i);
  const before = made.length,
    e = i.exports;
  check(
    'a core is made when it starts to run, once, and bound to its host',
    before === 0 &&
      made.length === 1 &&
      made[0].join() === 'module,imports' &&
      e.entry() === 'runs' &&
      i.exports === e &&
      bound.length === 1 &&
      bound[0][0] === h &&
      bound[0][1] === e &&
      h.caps() === 295,
    JSON.stringify([before, made.length, bound.length]),
  );
  const m = {
    ...g,
    self: { location: 'http://localhost:1/k/microterm-worker.js' },
    TinyArmJitHost: class {
      caps() {
        return 103;
      }
      bind() {}
    },
  };
  const old = (m.WebAssembly = {
    instantiate() {
      return 'old';
    },
  });
  vm.runInNewContext(w.opened.files['tinyarm-jit.js'], m);
  check('not in the worker of the first core', old.instantiate() === 'old');
}
{
  // An update of the provider file: the computers that are there get its emulator files.
  const L = n => ({
      manifest: { id: 'm' },
      files: { 'a.js': { sha256: n.repeat(64) }, 'rootfs-000.bin.gz': { sha256: '2'.repeat(64) } },
    }),
    src1 = { source: 'http://files.test:8800' },
    S = 'http://files.test:8800';
  const old = (web, by) => {
    const w = world({ web });
    w.store.set('installed', '"x"');
    w.store.set('brought', '"1111111122222222"');
    w.store.set('files', JSON.stringify({ base: S, ...(by ? { by } : {}), ...L('1') }));
    return w;
  };
  const V = w => w.C.version,
    kept = w => JSON.parse(w.store.get('files')),
    sum = w => w.opened.files['a.js'].sha256[0];
  {
    let n = 0;
    const w = old(async () => {
        n++;
        return { ok: true, json: L('9') };
      }),
      c = new w.C(),
      cfg = { config: { ...w.cfg, ...src1 } };
    await Promise.all([c.connect(cfg), c.connect(cfg), c.connect(cfg)]);
    check(
      'after an update: the new files, asked for once by three commands',
      n === 1 &&
        sum(w) === '9' &&
        w.args.length === 1 &&
        w.args[0].bring.join() === 'a.js' &&
        kept(w).by === V(w) &&
        kept(w).files['a.js'].sha256[0] === '9',
      JSON.stringify([n, sum(w), w.args.length, kept(w).by]),
    );
    w.kill();
    await c.connect(cfg);
    await new w.C().connect(cfg);
    check('and not again', n === 1 && w.args.at(-1).bring.length === 0, n);
  }
  {
    let n = 0;
    const w = old(async () => {
      n++;
      return { ok: true, json: L('9') };
    });
    w.store.set('files', JSON.stringify({ base: S, by: V(w), ...L('1') }));
    await w.start(src1);
    check('no update: nothing is asked', n === 0 && sum(w) === '1', n);
  }
  {
    let n = 0;
    const w = old(async () => {
        n++;
        throw new Error('offline');
      }),
      c = new w.C(),
      cfg = { config: { ...w.cfg, ...src1 } };
    await c.connect(cfg);
    w.kill();
    await c.connect(cfg);
    check(
      'no network: goes on with those it has, asks once',
      n === 1 && sum(w) === '1' && w.args.length === 2 && !kept(w).by && w.args.every(a => !a.bring.length),
      JSON.stringify([n, w.args.map(a => a.bring)]),
    );
    w.kill();
    await new w.C().connect(cfg);
    check('asks again when the app runs anew', n === 2, n);
  }
  {
    const w = old(() => new Promise(() => {})),
      t = Date.now();
    await w.start(src1);
    check('an address that never answers: 5 seconds, not 60', Date.now() - t < 60 && sum(w) === '1', Date.now() - t);
  }
  {
    const w = old(async () => ({ ok: true, json: L('9') }));
    const c = new w.C(),
      cfg = { config: { ...w.cfg, ...src1 } };
    const o = Object.getOwnPropertyDescriptor(w, 'fail');
    Object.defineProperty(w, 'fail', {
      get() {
        return sum(w) === '9' ? 'checksum' : '';
      },
    });
    const m = await failure(Promise.all([c.connect(cfg), c.connect(cfg)]));
    check(
      'the new files do not start: the old ones in the same command',
      m === '' && sum(w) === '1' && !kept(w).by && w.args.length === 2,
      m + w.args.length,
    );
    await w.shut();
    await c.connect(cfg);
    check('and stay for now', sum(w) === '1' && w.args.length === 3, w.args.length);
  }
  {
    let k = '1';
    const w = old(async () => ({ ok: true, json: L(k) })),
      c = new w.C(),
      cfg = { config: { ...w.cfg, ...src1 } };
    await c.connect(cfg);
    k = '9';
    await c.connect(cfg, true);
    const run = w.args.length;
    w.kill();
    await c.connect(cfg);
    check(
      'a test while the machine runs: the new files at its next start, brought then',
      run === 1 && w.args.length === 2 && sum(w) === '9' && w.args[1].bring.join() === 'a.js',
      JSON.stringify([run, sum(w), w.args.map(a => a.bring)]),
    );
  }
  {
    const w = old(async () => ({ ok: true, json: L('9') }));
    w.fail = 'broken';
    const m = await failure(w.start(src1));
    check('neither start: says why, two attempts', /broken/.test(m) && w.args.length === 2, m + w.args.length);
  }
  {
    const w = old(async () => ({ ok: true, json: L('9') }));
    w.fail = 'broken';
    const m = await failure(w.start({ source: 'http://other.test:8800' }));
    check(
      'another address in the settings: no way back to the old one',
      /broken/.test(m) && w.args.length === 1,
      m + w.args.length,
    );
  }
  {
    const w = old(async () => ({ ok: true, json: L('9') }), 'x'),
      c = new w.C();
    w.fail = 'broken';
    const m = await failure(c.connect({ config: { ...w.cfg, ...src1 } }, true));
    check(
      'a test of the computer says what is wrong with the new ones',
      /broken/.test(m) && w.args.length === 1,
      m + w.args.length,
    );
  }
}
// The page asks WebKit with a small module whether it has tail calls.
const bytes = new Uint8Array(JSON.parse(/TAIL_CALL = new Uint8Array\((\[.*?\])\)/.exec(page)[1]));
check('the tail call module is valid (Node.js ' + process.version + ')', WebAssembly.validate(bytes));
finish();
