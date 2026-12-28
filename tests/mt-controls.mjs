// SPDX-License-Identifier: Apache-2.0
// Provider control commands and the page functions behind them.
//   node tests/mt-controls.mjs
import vm from 'node:vm';
import { check, finish, load } from './common.mjs';

const { source, page } = load();

// ---- provider side
function world({ agentVersion = 9, failGuest = false } = {}) {
  const store = new Map([['installed', 'https://alpinelinux.org/rootfs.tar.gz']]);
  const calls = [], runs = [];
  let closed = 0;
  const pageStub = {
    alive: async () => true,
    close: async () => { closed++; },
    messages: async function* () { yield { x: failGuest ? 1 : 0 }; },
    evaluate: async (code, arg) => {
      calls.push([code, arg]);
      if (code === 'resumes') return false;
      if (code === 'start(arg)') return { version: agentVersion };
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
      if (code === 'mtSuspend().then(JSON.stringify)') return JSON.stringify({ ok: true, synced: true, ms: 51, bytes: 8192 });
      if (code === 'mtReboot().then(JSON.stringify)') return JSON.stringify({ ok: true });
      if (code === 'JSON.stringify(mtSnapInfo())') return JSON.stringify({ snapshot: { ok: true, bytes: 8192, ms: 51, at: Date.now() }, checkpoint: null, resumed: false, reseed: null, filesState: false, uptimeMs: 5000, historyCount: 3, events: [] });
      if (code === 'JSON.stringify(mtHistory(arg))') return JSON.stringify(arg > 10 ? [{ at: Date.now(), event: 'boot', detail: 'cold' }] : []);
      if (code === 'mtReset().then(JSON.stringify)') return JSON.stringify({ ok: true });
      if (code === 'mtNoteTrim(arg)') return;
      if (code === 'mtAgentInfo().then(JSON.stringify)') return JSON.stringify({ version: 4, hostname: 'noctis', kernel: '7.4.0', osRelease: { PRETTY_NAME: 'Alpine Linux 3.25.1' } });
      if (code === 'mtAgentPs(arg).then(JSON.stringify)') return JSON.stringify([
        { pid: 1, ppid: 0, rss: 4096, stat: 'S', comm: 'init', cmd: '/sbin/init' },
        { pid: 42, ppid: 1, rss: 2048, stat: 'R', comm: 'minis-agent', cmd: '/usr/local/bin/minis-agent' },
      ]);
      if (code === 'mtAgentServices().then(JSON.stringify)') return JSON.stringify({ services: ['local'], runlevels: { default: ['local'] }, started: ['local'] });
      if (code === 'mtAgentNet().then(JSON.stringify)') return JSON.stringify({ interfaces: [{ name: 'lo', state: 'UNKNOWN', addresses: ['127.0.0.1/8'] }], routes: [], nameservers: ['127.0.0.1'] });
      if (code === 'mtAgentDiskUsage(arg).then(JSON.stringify)') return JSON.stringify({ path: arg, entries: [{ path: arg + '/root', bytes: 1234 }] });
      if (code === 'run(arg)') { runs.push(arg.request); return; }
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
    C, calls, runs, store,
    get closed() { return closed; },
    run(command) {
      const c = new C();
      return c.exec({ command, session: ' chat-1 ' }, {
        config: cfg, signal: new AbortController().signal,
        phone: {
          env: () => ({}),
          files: { allowed: true, token: 'tok', readOnly: [], webdavOnly: [] },
          commands: { allowed: false, names: [] },
          network: { allowed: false },
        },
      });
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
check('mt-status reports fork identity and config', status.provider.id === 'local.minis.microterm-noctis' && status.provider.name === 'MicroTerm NOCTIS' && status.provider.version === '1.10.0' && status.jitStep === 0, status.provider);
check('mt-status includes clock, rng, boot, jobs', status.clock.build === 'abc' && status.rng.counters[0].calls === 7 && status.boot.diskMB === 512 && status.jobs === 0, status);

r = await joined('mt-status --text');
check('mt-status --text renders a summary', r.exit === 0 && r.text.includes('MicroTerm NOCTIS 1.10.0') && r.text.includes('cores 4') && r.text.includes('entropy 7 calls'), r.text);

r = await joined('mt-log 7');
check('mt-log forwards the line limit', r.exit === 0 && r.text === 'a\nb\nc\n' && w.calls.at(-1)[1] === 7, r.text);
r = await joined('mt-log 2');
check('mt-log of an empty buffer fails cleanly', r.exit === 1 && r.text.includes('(no boot or console messages)'), r.text);

r = await joined('mt-checkpoint');
check('mt-checkpoint returns the saved state', r.exit === 0 && JSON.parse(r.text).bytes === 4096 && w.calls.at(-1)[0] === 'mtCheckpoint().then(JSON.stringify)', r.text);

r = await joined('mt-reset');
check('mt-reset requires confirm', r.exit === 1 && r.text.includes('usage: mt-reset confirm') && w.closed === 0, r.text);
r = await joined('mt-reset confirm');
check('mt-reset confirm backs up first, then wipes and forgets installed', r.exit === 0 && r.text.includes('backup microterm-backup-') && r.text.includes('saved; disk wiped') && w.closed === 1 && !w.store.has('installed') && w.runs.at(-1).command.includes('sha256sum') && w.calls.at(-1)[0] === 'mtReset().then(JSON.stringify)', r.text);
const runsBeforeNoBackup = w.runs.length;
r = await joined('mt-reset confirm --no-backup');
check('mt-reset confirm --no-backup skips the backup', r.exit === 0 && JSON.parse(r.text).ok && w.calls.at(-1)[0] === 'mtReset().then(JSON.stringify)' && w.runs.length === runsBeforeNoBackup, r.text);

const failBackup = world({ failGuest: true });
const fout = [];
for await (const m of failBackup.run('mt-reset confirm')) fout.push(m);
check('failed backup aborts the reset', fout.at(-1).exit === 1 && fout.some(m => m.stderr && m.stderr.includes('backup failed')) && failBackup.closed === 0 && failBackup.store.has('installed'), fout);

const beforeSuspend = w.closed;
w.store.set('installed', 'https://alpinelinux.org/rootfs.tar.gz');
r = await joined('mt-suspend');
check('mt-suspend saves and closes the page', r.exit === 0 && JSON.parse(r.text).bytes === 8192 && w.closed === beforeSuspend + 1 && w.calls.at(-1)[0] === 'mtSuspend().then(JSON.stringify)' && w.store.has('installed'), r.text);
r = await joined('mt-reboot');
check('mt-reboot purges the snapshot and closes the page without wiping the disk', r.exit === 0 && JSON.parse(r.text).ok && w.closed === beforeSuspend + 2 && w.calls.at(-1)[0] === 'mtReboot().then(JSON.stringify)' && w.store.has('installed'), r.text);
r = await joined('mt-snapinfo');
check('mt-snapinfo reports snapshot state', r.exit === 0 && JSON.parse(r.text).snapshot.bytes === 8192, r.text);
r = await joined('mt-snapinfo --text');
check('mt-snapinfo --text renders a summary', r.exit === 0 && r.text.includes('last snapshot 8192 bytes') && r.text.includes('boot cold'), r.text);
r = await joined('mt-events 20');
check('mt-events prints an event', r.exit === 0 && r.text.includes('boot cold') && w.calls.at(-1)[1] === 20, r.text);
r = await joined('mt-events 20 --json');
check('mt-events --json returns JSON', r.exit === 0 && JSON.parse(r.text)[0].event === 'boot', r.text);
r = await joined('mt-events 2');
check('mt-events of an empty buffer fails cleanly', r.exit === 1 && r.text.includes('(no events)'), r.text);

r = await joined('mt-rng');
check('mt-rng still works', r.exit === 0 && r.text.includes('"calls":7'), r.text);
r = await joined('mt-clock');
check('mt-clock still works', r.exit === 0 && r.text.includes('"build":"abc"'), r.text);

r = await joined('mt-diag');
const diag = JSON.parse(r.text);
check('mt-diag bundles provider, config, files, status and log', r.exit === 0 && diag.provider.id === 'local.minis.microterm-noctis' && diag.jit && diag.status.boot.diskMB === 512 && Array.isArray(diag.log) && w.calls.some(c => c[1] === 200), r.text.slice(0, 200));

r = await joined('mt-packages');
check('mt-packages lists installed packages', r.exit === 0 && w.runs.at(-1).command === 'apk info', w.runs.at(-1));
r = await joined('mt-packages python3, git nodejs@3.25');
check('mt-packages installs validated packages', r.exit === 0 && w.runs.at(-1).command === "apk add --no-cache 'python3' 'git' 'nodejs@3.25'", w.runs.at(-1));
r = await joined('mt-packages git; bad');
check('mt-packages rejects bad package names', r.exit === 1 && r.text.includes('usage: mt-packages'), r.text);

r = await joined('mt-mirror');
check('mt-mirror shows current repositories', r.exit === 0 && w.runs.at(-1).command === 'cat /etc/apk/repositories', w.runs.at(-1));
r = await joined('mt-mirror https://mirror.example/alpine/v3.25/ --update');
check('mt-mirror writes repositories and refreshes', r.exit === 0 && w.runs.at(-1).command.includes("printf \"%s\\n\" 'https://mirror.example/alpine/v3.25/main' 'https://mirror.example/alpine/v3.25/community' > /etc/apk/repositories && apk update && cat /etc/apk/repositories"), w.runs.at(-1));
r = await joined('mt-mirror --reset');
check('mt-mirror --reset derives from Alpine System', r.exit === 0 && w.runs.at(-1).command.includes('https://dl-cdn.alpinelinux.org/alpine/v3.25/main'), w.runs.at(-1));
r = await joined('mt-mirror https://bad/$url');
check('mt-mirror rejects invalid addresses', r.exit === 1 && r.text.includes('not a valid web address'), r.text);

r = await joined('mt-tail 50');
check('mt-tail follows the kernel log', r.exit === 0 && w.runs.at(-1).command === 'tail -n 50 -f /dev/kmsg', w.runs.at(-1));
r = await joined('mt-tail 9999');
check('mt-tail clamps the line count', r.exit === 0 && w.runs.at(-1).command === 'tail -n 500 -f /dev/kmsg', w.runs.at(-1));

r = await joined('mt-info');
check('mt-info reports OS, kernel and uptime', r.exit === 0 && w.runs.at(-1).command.includes('. /etc/os-release') && w.runs.at(-1).command.includes('/proc/uptime'), w.runs.at(-1));
r = await joined('mt-info --json');
check('mt-info --json uses the native agent report', r.exit === 0 && JSON.parse(r.text).hostname === 'noctis' && w.calls.at(-1)[0] === 'mtAgentInfo().then(JSON.stringify)', r.text);
r = await joined('mt-ps 10');
check('mt-ps formats native process table', r.exit === 0 && r.text.includes('PID  PPID') && r.text.includes('minis-agent') && w.calls.at(-1)[1] === 10, r.text);
r = await joined('mt-ps --json');
check('mt-ps --json returns JSON', r.exit === 0 && JSON.parse(r.text)[0].pid === 1, r.text);
r = await joined('mt-ps bad');
check('mt-ps rejects bad arguments', r.exit === 1 && r.text.includes('usage: mt-ps'), r.text);
r = await joined('mt-diag');
check('mt-diag includes the native agent report', JSON.parse(r.text).agentInfo.hostname === 'noctis');

const oldAgent = world({ agentVersion: 3 });
const oldOut = [];
for await (const m of oldAgent.run('mt-ps')) oldOut.push(m);
check('mt-ps reports the required agent version on older boot images', oldOut.at(-1).exit === 1 && oldOut[0].stderr.includes('agent version 4'), oldOut);

r = await joined('mt-services');
check('mt-services lists services', r.exit === 0 && w.runs.at(-1).command === 'rc-service -l 2>/dev/null | head -n 80', w.runs.at(-1));
r = await joined('mt-services status');
check('mt-services status runs rc-status -a', r.exit === 0 && w.runs.at(-1).command.includes('rc-status -a'), w.runs.at(-1));
r = await joined('mt-services start sshd');
check('mt-services start quotes the service name', r.exit === 0 && w.runs.at(-1).command === "rc-service 'sshd' start", w.runs.at(-1));
r = await joined('mt-services stop bad; name');
check('mt-services rejects invalid names', r.exit === 1 && r.text.includes('usage: mt-services'), r.text);

r = await joined('mt-quota');
check('mt-quota defaults to /run/data', r.exit === 0 && w.runs.at(-1).command === "du -h -d 2 '/run/data' 2>/dev/null | sort -h | tail -n 30", w.runs.at(-1));
r = await joined('mt-quota /root/cache/');
check('mt-quota accepts an absolute path', r.exit === 0 && w.runs.at(-1).command.includes("'/root/cache'"), w.runs.at(-1));
r = await joined('mt-quota ../etc');
check('mt-quota rejects traversal', r.exit === 1 && r.text.includes('usage: mt-quota'), r.text);

r = await joined('mt-net');
check('mt-net reports links, routes and resolver', r.exit === 0 && w.runs.at(-1).command.includes('ip addr show') && w.runs.at(-1).command.includes('nft list ruleset'), w.runs.at(-1));
r = await joined('mt-net example.com');
check('mt-net probes a host over HTTPS', r.exit === 0 && w.runs.at(-1).command.includes("curl -I -m 8 'https://example.com'"), w.runs.at(-1));
r = await joined('mt-net bad;host');
check('mt-net rejects invalid hostnames', r.exit === 1 && r.text.includes('usage: mt-net'), r.text);

r = await joined('mt-services --json');
check('mt-services --json uses the native report', r.exit === 0 && JSON.parse(r.text).services.includes('local'), r.text);
r = await joined('mt-net --json');
check('mt-net --json uses the native report', r.exit === 0 && JSON.parse(r.text).nameservers[0] === '127.0.0.1', r.text);
r = await joined('mt-quota /root --json');
check('mt-quota --json uses the native report', r.exit === 0 && JSON.parse(r.text).path === '/root' && w.calls.at(-1)[1] === '/root', r.text);
r = await joined('mt-diag');
check('mt-diag includes native services and net', JSON.parse(r.text).agentServices.services.includes('local') && JSON.parse(r.text).agentNet.nameservers[0] === '127.0.0.1');

const oldAgent5 = world({ agentVersion: 4 });
const o5 = [];
for await (const m of oldAgent5.run('mt-net --json')) o5.push(m);
check('v5 reports require agent version 5', o5.at(-1).exit === 1 && o5[0].stderr.includes('agent version 5'), o5);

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
  let listeners = {}, purged = false;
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
    navigator: { storage: { persist: async () => {}, getDirectory: async () => ({ removeEntry: async () => {}, getDirectoryHandle: async () => ({ removeEntry: async () => { purged = true; } }) }) } },
    minis: { post: async () => true, files: { state: () => 'state' }, onsuspend: null },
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
  return { ctx, storage, disk, get purged() { return purged; } };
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

vm.runInContext('mtPackId = "test-pack"; mtEvent("boot", "cold");', p.ctx);
pr = await vm.runInContext('mtSuspend()', p.ctx);
check('page mtSuspend syncs and saves a snapshot', pr.ok && pr.bytes === 2097152 && vm.runInContext('mtStatus().snapshot.bytes', p.ctx) === 2097152, pr);
pr = await vm.runInContext('minis.onsuspend()', p.ctx);
check('page onSuspend uses the same save path', pr.ok && pr.bytes === 2097152, pr);
pr = vm.runInContext('mtSnapInfo()', p.ctx);
check('page mtSnapInfo reports snapshot and event history', pr.snapshot.bytes === 2097152 && pr.historyCount >= 3 && pr.events.some(e => e.event === 'suspend'), pr);
check('page mtHistory clamps line count', vm.runInContext('mtHistory(2)', p.ctx).length === 2);
pr = await vm.runInContext('mtReboot()', p.ctx);
check('page mtReboot purges the snapshot but keeps the disk', pr.ok && p.purged && p.storage.size === 0 && vm.runInContext('mtStatus().snapshot', p.ctx) === null, { pr, purged: p.purged });

finish();
