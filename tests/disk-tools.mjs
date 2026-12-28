// SPDX-License-Identifier: Apache-2.0
// Disk size setting, OPFS status, fstrim accounting and backup/restore commands.
//   node tests/disk-tools.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { check, finish, load } from './common.mjs';

const { source, page } = load();

function world({ filesAllowed = true, readOnly = [], webdavOnly = [], trimBefore = 6000000, trimAfter = 4000000 } = {}) {
  const store = new Map();
  const calls = [], runs = [], boots = [];
  const requests = new Map();
  let seq = 0, closed = 0;
  const host = {
    app: { osVersion: '27.3', memoryMB: 7600, platform: 'ios' },
    phone: {},
    uuid: () => 'id' + ++seq,
    sleep: () => new Promise(() => {}),
    store: { get: k => store.get(k), set: (k, v) => store.set(k, v), delete: k => store.delete(k) },
    fetch: async () => ({ ok: true, json: { manifest: { id: 'microterm-enhanced' }, files: {} } }),
    browser: {
      open: async () => ({
        reused: false, alive: async () => true, close: async () => { closed++; },
        messages: async function* (id) {
          const req = requests.get(id);
          if (!req) return;
          runs.push(req.command);
          yield { x: 0 };
        },
        evaluate: async (code, arg) => {
          calls.push([code, arg]);
          if (code === 'resumes') return false;
          if (code === 'start(arg)') { boots.push(arg); return { version: 9 }; }
          if (code === 'run(arg)') { requests.set(arg.id, arg.request); return; }
          if (code === 'mtDiskStatus().then(JSON.stringify)') return JSON.stringify({
            type: 'status', sizeBytes: 4096 * 1048576, extentBytes: 8388608,
            extentCount: runs.length && runs.at(-1).includes('fstrim') ? 2 : 3,
            allocatedBytes: runs.length && runs.at(-1).includes('fstrim') ? trimAfter : trimBefore,
            writeGen: 7, seeded: false, lastTrim: null
          });
          if (code === 'JSON.stringify(mtStatus())') return JSON.stringify({ figures: { diskUsed: 1000, diskTotal: 4000 }, uptimeMs: 5000, clock: { cores: 4, memoryMB: 1024, jitStep: 0 }, boot: { diskMB: 512 }, checkpoint: null, events: [] });
          if (code === 'JSON.stringify(mtLog(arg))') return JSON.stringify(['boot note 1', 'boot note 2']);
          if (code === 'JSON.stringify(mtHistory(arg))') return JSON.stringify([{ at: Date.now(), event: 'boot', detail: 'cold' }]);
          if (code === 'mtNoteTrim(arg)') return;
          throw new Error('unexpected evaluate: ' + code);
        },
      }),
    },
  };
  let C;
  vm.runInNewContext(source, { host, console: { log() {}, warn() {} }, ComputerProvider: class {}, registerComputerProvider: c => (C = c), URL, Date });
  const cfg = Object.fromEntries(C.fields.filter(f => f.default !== undefined).map(f => [f.key, f.default]));
  return {
    C, calls, runs, boots, store, cfg,
    get closed() { return closed; },
    async run(command, config = cfg, session = ' chat-1 ') {
      const c = new C();
      const ctx = {
        config, signal: new AbortController().signal,
        phone: {
          env: () => ({}),
          files: { allowed: filesAllowed, token: 'tok', readOnly, webdavOnly },
          commands: { allowed: false, names: [] },
          network: { allowed: false },
        },
      };
      const out = [];
      for await (const m of c.exec({ command, session }, ctx)) out.push(m);
      return out;
    },
  };
}

const w = world();
const C = new w.C();
check('diskMB defaults to 64 GiB and clamps 2..64', C.diskMB({}) === 65536 && C.diskMB({ diskGB: 1 }) === 2048 && C.diskMB({ diskGB: 100 }) === 65536 && C.diskMB({ diskGB: 8.5 }) === 8704);
check('static mirrors is enabled', w.C.mirrors === true);
await w.run('uname -m', { ...w.cfg, diskGB: 16 });
check('machine passes the configured disk size', w.boots[0].diskMB === 16384, w.boots[0].diskMB);

let out = await w.run('mt-disk');
const disk = JSON.parse(out[0].stdout);
check('mt-disk reports OPFS capacity and extents', out[1].exit === 0 && disk.sizeBytes === 4096 * 1048576 && disk.extentCount === 3 && disk.allocatedBytes === 6000000 && disk.configuredDiskMB === 65536, disk);
check('mt-disk includes guest figures', disk.figures.diskTotal === 4000);
out = await w.run('mt-disk --text');
check('mt-disk --text renders a summary', out[0].stdout.includes('4096.0 MiB capacity') && out[0].stdout.includes('OPFS allocated 6000000.0 MiB') === false && out[0].stdout.includes('guest disk'), out[0].stdout);

out = await w.run('mt-trim');
check('mt-trim runs fstrim on the data mount', w.runs.includes('fstrim -v /proc/1/root/run/data'), w.runs);
check('mt-trim reports OPFS bytes reclaimed and lastTrim', out.some(m => m.stderr && m.stderr.includes('OPFS reclaimed 2000000 bytes (extents 3 -> 2)')) && w.calls.some(c => c[0] === 'mtNoteTrim(arg)' && c[1] === 2000000) && out.at(-1).exit === 0, out);

out = await w.run('mt-backup');
check('mt-backup writes an archive and checksum into the chat workspace', w.runs.at(-1).includes("tar -czf '/run/minis/phone/chat-1/workspace'/'microterm-backup.tar.gz' --exclude=./workspace -C /run/data .") && w.runs.at(-1).includes("sha256sum 'microterm-backup.tar.gz' > 'microterm-backup.tar.gz'.sha256") && out.at(-1).exit === 0, w.runs.at(-1));
out = await w.run('mt-backup my-snap.tar.gz');
check('mt-backup honors a custom name', w.runs.at(-1).includes("'/run/minis/phone/chat-1/workspace'/'my-snap.tar.gz'"), w.runs.at(-1));
out = await w.run('mt-backup ../escape.tar.gz');
check('mt-backup rejects bad names', out.at(-1).exit === 1 && out[0].stderr.includes('usage: mt-backup'), out);
out = await w.run('mt-restore my-snap.tar.gz');
check('mt-restore requires confirm', out.at(-1).exit === 1 && out[0].stderr.includes('usage: mt-restore'), out);
out = await w.run('mt-restore my-snap.tar.gz confirm');
check('mt-restore verifies the checksum and extracts into /run/data', w.runs.at(-1).includes("sha256sum -c 'my-snap.tar.gz'.sha256") && w.runs.at(-1).includes("tar -xzf '/run/minis/phone/chat-1/workspace'/'my-snap.tar.gz' --exclude=./workspace -C /run/data"), w.runs.at(-1));
out = await w.run('mt-restore my-snap.tar.gz confirm --no-check --attachments');
check('mt-restore supports --no-check and --attachments', w.runs.at(-1).startsWith("tar -xzf '/run/minis/phone/chat-1/attachments'/'my-snap.tar.gz'") && !w.runs.at(-1).includes('sha256sum'), w.runs.at(-1));
out = await w.run('mt-backups 10');
check('mt-backups lists archives', w.runs.at(-1).includes("ls -lh '/run/minis/phone/chat-1/workspace'/*.tar.gz") && w.runs.at(-1).endsWith('tail -n 10 || true'), w.runs.at(-1));
out = await w.run('mt-report');
check('mt-report writes a Markdown report to the workspace', out.at(-1).exit === 0 && w.runs.at(-1).includes("> '/run/minis/phone/chat-1/workspace/microterm-report.md'") && w.runs.at(-1).includes('# MicroTerm NOCTIS report'), w.runs.at(-1).slice(0, 200));

const ro = world({ readOnly: ['workspace'] });
out = await ro.run('mt-backup');
check('mt-backup refuses a read-only workspace', out.at(-1).exit === 1 && out[0].stderr.includes('not writable'), out);
const noFiles = world({ filesAllowed: false });
out = await noFiles.run('mt-backup');
check('mt-backup refuses when Phone Files is off', out.at(-1).exit === 1 && out[0].stderr.includes('not writable'), out);
const dav = world({ webdavOnly: ['workspace'] });
out = await dav.run('mt-restore a.tar.gz confirm');
check('mt-restore refuses a WebDAV-only workspace', out.at(-1).exit === 1 && out[0].stderr.includes('not readable'), out);

// Page side: mtDiskStatus and mtNoteTrim
const script = /<script>(.*?)<\/script>/s.exec(page)[1];
let messageHandler = null;
const diskStub = {
  addEventListener(t, f) { if (t === 'message') messageHandler = f; },
  removeEventListener(t, f) { if (t === 'message' && messageHandler === f) messageHandler = null; },
  postMessage(m) {
    if (m.type === 'status') setTimeout(() => messageHandler && messageHandler({ data: { type: 'status', sizeBytes: 1024, extentCount: 2, allocatedBytes: 512, extentBytes: 8, writeGen: 3, seeded: true } }), 0);
  },
};
const ctx = vm.createContext({
  TextEncoder, TextDecoder, Uint8Array, Int32Array, SharedArrayBuffer, DataView, Atomics, Math, JSON, Number, String, Boolean, Array, Object, Promise, Error, RegExp, Set, Map, Date,
  console: { log() {}, warn() {}, error() {} }, performance: { now: () => 1000 }, setTimeout, clearTimeout,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {} },
  Worker: class { constructor(n) { return n.includes('disk') ? diskStub : {}; } },
  BroadcastChannel: class { constructor() { this.onmessage = null; } },
  navigator: { storage: { persist: async () => {}, getDirectory: async () => ({ removeEntry: async () => {} }) } },
  minis: { post: async () => true, files: { state: () => 'state' } },
  location: { href: 'http://127.0.0.1/' }, URL,
  fetch: async () => ({ ok: false, status: 404, text: async () => '' }),
  postMessage() {}, __disk: diskStub,
});
ctx.self = ctx;
vm.runInContext(script, ctx);
vm.runInContext('disk = __disk;', ctx);
let pr = await vm.runInContext('mtDiskStatus()', ctx);
check('page mtDiskStatus asks the disk worker and returns its stats', pr.sizeBytes === 1024 && pr.extentCount === 2 && pr.allocatedBytes === 512 && pr.lastTrim === null, pr);
vm.runInContext('mtNoteTrim(1234)', ctx);
pr = await vm.runInContext('mtDiskStatus()', ctx);
check('page mtNoteTrim records the last trim result', pr.lastTrim.bytes === 1234, pr.lastTrim);

const manifest = JSON.parse(fs.readFileSync('files.json', 'utf8'));
const worker = fs.readFileSync('files/opfs-disk-worker.js');
check('files.json matches the modified disk worker', createHash('sha256').update(worker).digest('hex') === manifest.files['opfs-disk-worker.js'].sha256);
check('disk worker implements the status message', worker.includes('collectDiskStatus()') && worker.includes("msg.type === 'status'"));

finish();
