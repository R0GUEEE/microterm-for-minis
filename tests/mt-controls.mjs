// SPDX-License-Identifier: Apache-2.0
// Provider control commands and the page functions behind them.
//   node tests/mt-controls.mjs
import vm from 'node:vm';
import { check, finish, load } from './common.mjs';

const { source, page } = load();

// ---- provider side
function world() {
  const store = new Map([['installed', 'https://alpinelinux.org/rootfs.tar.gz']]);
  const calls = [];
  let closed = 0;
  const pageStub = {
    alive: async () => true,
    close: async () => { closed++; },
    messages: async function* () { yield { x: 0 }; },
    evaluate: async (code, arg) => {
      calls.push([code, arg]);
      if (code === 'resumes') return false;
      if (code === 'start(arg)') return { version: 9 };
      if (code === 'JSON.stringify(mtClock)') return JSON.stringify({ build: 'abc', cores: 4 });
      if (code === 'JSON.stringify(rngReport())') return JSON.stringify({ counters: [{ cpu: 0, calls: 7, bytes: 224 }] });
      if (code === 'JSON.stringify(mtStatus())') return JSON.stringify({
        clock: { build: 'abc', jitStep: 0, cores: 4, memoryMB: 1024, resumed: false, events: [] },
        rng: { counters: [{ cpu: 0, calls: 7, bytes: 224 }] },
        boot: { prepare: 12, boot: 340, diskMB: 512, resumed: false, safeMode: false },
        jobs: 0, uptimeMs: 1234, logLines: 5, checkpoint: null
      });
      if (code === 'JSON.stringify(mtLog(arg))') return JSON.stringify(arg > 3 ? ['a', 'b', 'c'] : []);
      if (code === 'mtCheckpoint().then(JSON.stringify)') return JSON.stringify({ ok: true, synced: true, ms: 42, bytes: 4096 });
      if (code === 'mtReset().then(JSON.stringify)') return JSON.stringify({ ok: true });
      throw new Error('unexpected evaluate: ' + code);
    },
  };
  const host = {
    app: { osVersion: '27.3', memoryMB: 7600, platform: 'ios' },
    phone: {},
    uuid: () => 'cmd',
    sleep: () => new Promise(() => {}),
    store: { get: k => store.get(k), set: (k, v) => store.set(k, v), delete: k => store.delete(k) },
    fetch: async () => ({ ok: true, json: { manifest: { id: 'microterm-enhanced' }, files: {} } }),
    browser: { open: async () => pageStub },
  };
  let C;
  vm.runInNewContext(source, {
    host, console: { log() {}, warn() {} }, ComputerProvider: class {}, registerComputerProvider: c => (C = c), URL, Date,
  });
  const cfg = Object.fromEntries(C.fields.filter(f => f.default !== undefined).map(f => [f.key, f.default]));
  return {
    C, calls, store,
    get closed() { return closed; },
    run(command) {
      const c = new C();
      return c.exec({ command }, { config: cfg, signal: { aborted: false } });
    },
  };
}

const w = world();
const collect = async cmd => {
  const out = [];
  for await (const m of w.run(cmd)) out.push(m);
  return out;
};
const joined = async cmd => {
  const out = await collect(cmd);
  return { text: out.map(m => m.stdout || m.stderr || '').join(''), exit: out.at(-1).exit };
};

let r = await joined('mt-help');
check('mt-help lists every control command', r.exit === 0 && ['mt-status', 'mt-log', 'mt-checkpoint', 'mt-reset confirm', 'mt-rng', 'mt-clock'].every(k => r.text.includes(k)), r.text);
check('mt-help does not start the machine', !w.calls.length, w.calls);

const before = w.calls.length;
r = await joined('mt-status');
const status = JSON.parse(r.text);
check('mt-status exits 0 and connects', r.exit === 0 && w.calls.length > before);
check('mt-status reports fork identity and config', status.provider.id === 'local.minis.microterm-noctis' && status.provider.name === 'MicroTerm NOCTIS' && status.provider.version === '1.2.0' && status.jitStep === 0, status.provider);
check('mt-status includes clock, rng, boot, jobs', status.clock.build === 'abc' && status.rng.counters[0].calls === 7 && status.boot.diskMB === 512 && status.jobs === 0, status);

r = await joined('mt-status --text');
check('mt-status --text renders a summary', r.exit === 0 && r.text.includes('MicroTerm NOCTIS 1.2.0') && r.text.includes('cores 4') && r.text.includes('entropy 7 calls'), r.text);

r = await joined('mt-log 7');
check('mt-log forwards the line limit', r.exit === 0 && r.text === 'a\nb\nc\n' && w.calls.at(-1)[1] === 7, r.text);
r = await joined('mt-log 2');
check('mt-log of an empty buffer fails cleanly', r.exit === 1 && r.text.includes('(no boot or console messages)'), r.text);

r = await joined('mt-checkpoint');
check('mt-checkpoint returns the saved state', r.exit === 0 && JSON.parse(r.text).bytes === 4096 && w.calls.at(-1)[0] === 'mtCheckpoint().then(JSON.stringify)', r.text);

r = await joined('mt-reset');
check('mt-reset requires confirm', r.exit === 1 && r.text.includes('usage: mt-reset confirm') && w.closed === 0, r.text);
r = await joined('mt-reset confirm');
check('mt-reset confirm wipes, closes and forgets installed', r.exit === 0 && JSON.parse(r.text).ok && w.closed === 1 && !w.store.has('installed') && w.calls.at(-1)[0] === 'mtReset().then(JSON.stringify)', r.text);

r = await joined('mt-rng');
check('mt-rng still works', r.exit === 0 && r.text.includes('"calls":7'), r.text);
r = await joined('mt-clock');
check('mt-clock still works', r.exit === 0 && r.text.includes('"build":"abc"'), r.text);

// Unknown mt-* names must reach the guest.
let ran = false;
{
  const c = new w.C();
  const cfg = Object.fromEntries(w.C.fields.filter(f => f.default !== undefined).map(f => [f.key, f.default]));
  const ctx = { config: cfg, signal: new AbortController().signal, phone: {
    env: () => ({}),
    files: { allowed: false, token: '', readOnly: [], webdavOnly: [] },
    commands: { allowed: false, names: [] },
    network: { allowed: false }
  } };
  const original = c.connect.bind(c);
  c.connect = x => original(x).then(p => ({ ...p, evaluate: async (code, arg) => {
    if (code === 'run(arg)') { ran = true; return; }
    return p.evaluate(code, arg);
  } }));
  const out = [];
  for await (const m of c.exec({ command: 'mt-unknown' }, ctx)) out.push(m);
  check('unknown mt-* falls through to the guest', ran && out.length === 1 && out[0].exit === 0, { ran, out });
}

// ---- page side: evaluate the embedded script with emulator stubs
const script = /<script>(.*?)<\/script>/s.exec(page)[1];
function pageWorld() {
  const written = [];
  const storage = new Map();
  let listeners = {};
  const disk = {
    postMessage(m) {
      if (m.type === 'wipe') setTimeout(() => (listeners.message || []).forEach(f => f({ data: { type: 'wiped' } })), 0);
    },
    addEventListener(t, f) { (listeners[t] ||= []).push(f); },
    removeEventListener(t, f) { listeners[t] = (listeners[t] || []).filter(x => x !== f); },
  };
  const ctx = vm.createContext({
    TextEncoder, TextDecoder, Uint8Array, Int32Array, SharedArrayBuffer, DataView, Atomics, Math, JSON, Number, String, Boolean, Array, Object, Promise, Error, RegExp, Set, Map, Date,
    console: { log() {}, warn() {}, error() {} },
    performance: { now: () => 1000 },
    setTimeout, clearTimeout,
    localStorage: {
      getItem: k => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
      clear: () => storage.clear(),
    },
    Worker: class { constructor(name) { return name.includes('disk') ? disk : {}; } },
    BroadcastChannel: class { constructor() { this.onmessage = null; } },
    navigator: { storage: { persist: async () => {}, getDirectory: async () => ({ removeEntry: async () => {} }) } },
    minis: { post: async () => true, files: { state: () => 'state' } },
    location: { href: 'http://127.0.0.1/' },
    URL,
    fetch: async () => ({ ok: false, status: 404, text: async () => '' }),
    postMessage: m => written.push(m),
    __disk: disk,
  });
  ctx.self = ctx;
  vm.runInContext(script, ctx);
  // Simulate the guest's sync ack and the kernel's snapshot ack.
  vm.runInContext(`
    frame = (type, id, payload) => {
      if (type === OPEN) onFrame(CLOSE, id, new Uint8Array(0));
    };
    feed = line => {
      if (line.startsWith('S|')) saved({ ok: true, snapshotBytes: 2097152 });
    };
    booting = Promise.resolve();
    jobs.clear();
    stopped = null;
    bootNotes = ['boot note 1', 'boot note 2'];
    consoleTail = 'line A\\nline B';
    Object.assign(mtClock, { build: 'abc', jitStep: 0, cores: 4, memoryMB: 1024, resumed: false, events: [] });
    disk = __disk;
    mtBoot = { prepare: 10, boot: 300, diskMB: 512, resumed: false, safeMode: false };
    rngStats = new Int32Array(new SharedArrayBuffer(20));
    Atomics.store(rngStats, 1, 3);
  `, ctx);
  return { ctx, storage, disk };
}

const p = pageWorld();
let pr = vm.runInContext('mtStatus()', p.ctx);
check('page mtStatus combines clock, boot, rng and logs', pr.clock.build === 'abc' && pr.boot.diskMB === 512 && pr.rng.counters[0].calls === 3 && pr.logLines === 4 && pr.jobs === 0, pr);
pr = vm.runInContext('mtLog(3)', p.ctx);
check('page mtLog returns the last N lines', pr.length === 3 && pr[0] === 'boot note 2' && pr.at(-1) === 'line B', pr);
pr = await vm.runInContext('mtCheckpoint()', p.ctx);
check('page mtCheckpoint syncs and saves a snapshot', pr.ok && pr.synced && pr.bytes === 2097152, pr);
check('page mtStatus reports the last checkpoint', vm.runInContext('mtStatus().checkpoint.bytes', p.ctx) === 2097152);
pr = await vm.runInContext('mtReset()', p.ctx);
check('page mtReset wipes the disk and local state', pr.ok && p.storage.size === 0 && vm.runInContext('mtBoot', p.ctx) === null, pr);

finish();
