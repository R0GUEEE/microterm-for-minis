// SPDX-License-Identifier: Apache-2.0
// First-boot provisioning fields: validation, mirror, execution and retry.
//   node tests/provision.mjs
import vm from 'node:vm';
import { check, finish, load } from './common.mjs';

const { source } = load();

function world({ fresh = true, provisionExit = 0, extra = {} } = {}) {
  const store = new Map();
  const boots = [], runs = [];
  const requests = new Map();
  let seq = 0;
  const host = {
    app: { osVersion: '27.3', memoryMB: 7600, platform: 'ios' },
    phone: {},
    uuid: () => 'id' + ++seq,
    sleep: () => new Promise(() => {}),
    store: { get: k => store.get(k), set: (k, v) => store.set(k, v), delete: k => store.delete(k) },
    fetch: async () => ({ ok: true, json: { manifest: { id: 'microterm-enhanced' }, files: {} } }),
    browser: {
      open: async () => ({
        reused: false,
        alive: async () => true,
        close: async () => {},
        messages: async function* (id) {
          const req = requests.get(id);
          if (!req) return;
          const isProvision = req.command.includes('[minis: first-boot setup] starting');
          runs.push({ command: req.command, isProvision, repositories: boots.at(-1)?.repositories });
          yield isProvision ? { x: provisionExit } : { x: 0 };
        },
        evaluate: async (code, arg) => {
          if (code === 'resumes') return false;
          if (code === 'start(arg)') {
            boots.push(arg);
            return { version: 9, system: fresh && !store.has('installed') ? { bytes: 123 } : undefined };
          }
          if (code === 'run(arg)') { requests.set(arg.id, arg.request); return; }
          throw new Error('unexpected evaluate: ' + code);
        },
      }),
    },
  };
  let C;
  vm.runInNewContext(source, { host, console: { log() {}, warn() {} }, ComputerProvider: class {}, registerComputerProvider: c => (C = c), URL, Date });
  const cfg = Object.fromEntries(C.fields.filter(f => f.default !== undefined).map(f => [f.key, f.default]));
  return {
    C, store, boots, runs, cfg: { ...cfg, ...extra },
    async run(command = 'uname -m', config = this.cfg) {
      const c = new C();
      const ctx = {
        config, signal: new AbortController().signal,
        phone: {
          env: () => ({}),
          files: { allowed: false, token: '', readOnly: [], webdavOnly: [] },
          commands: { allowed: false, names: [] },
          network: { allowed: false },
        },
      };
      const out = [];
      for await (const m of c.exec({ command }, ctx)) out.push(m);
      return out;
    },
  };
}

const w = world();
const C = new w.C();
const spec = (extra = {}) => C.provisionSpec({ ...w.cfg, ...extra });

check('empty settings need no provisioning', spec() === null);
check('valid fields parse', (() => {
  const s = spec({ packages: 'python3, git nodejs@3.25', mirror: 'https://mirror.example/alpine/v3.25/', hostname: 'noctis.local', timezone: 'America/New_York', setup: 'echo hi' });
  return s && !s.error && s.packages.join(' ') === 'python3 git nodejs@3.25' && s.mirror === 'https://mirror.example/alpine/v3.25'
    && s.hostname === 'noctis.local' && s.timezone === 'America/New_York' && s.setup === 'echo hi';
})());
check('bad package name is rejected', !!spec({ packages: 'git; rm -rf /' }).error);
check('bad mirror is rejected', !!spec({ mirror: 'https://example.com/$bad' }).error);
check('bad hostname is rejected', !!spec({ hostname: '-bad host' }).error);
check('bad timezone is rejected', !!spec({ timezone: '../../etc/passwd' }).error);

const script = C.provisionScript(spec({ hostname: 'noctis', timezone: 'UTC', packages: 'git python3', setup: "echo 'hi there' > /root/ok" }));
check('script sets hostname, timezone, packages and setup', script.includes("echo 'noctis' > /etc/hostname") && script.includes('apk add --no-cache tzdata')
  && script.includes("ln -sf /usr/share/zoneinfo/'UTC' /etc/localtime") && script.includes("apk add --no-cache 'git' 'python3'")
  && script.includes("sh -ec 'echo '\\''hi there'\\'' > /root/ok'") && script.includes('echo ok > /etc/.minis-provisioned'), script);

let r = await w.run('uname -m', { ...w.cfg, packages: 'python3', hostname: 'noctis', timezone: 'UTC', mirror: 'https://mirror.example/alpine/v3.25', setup: 'echo ok' });
check('fresh boot sends the mirror repositories', w.boots[0].repositories.join(' ') === 'https://mirror.example/alpine/v3.25/main https://mirror.example/alpine/v3.25/community', w.boots[0].repositories);
check('first command runs provisioning then the requested command', w.runs.length === 2 && w.runs[0].isProvision && !w.runs[1].isProvision && w.runs[1].command === 'uname -m', w.runs);
check('provisioning output is labelled and exit is preserved', r.some(m => m.stderr && m.stderr.includes('[minis: first-boot setup]')) && r.at(-1).exit === 0, r);
check('provisioning flag is cleared after success', !w.store.has('provision'));

r = await w.run('uname -m');
check('second command does not provision again', w.runs.length === 3 && !w.runs[2].isProvision, w.runs.length);

const retry = world({ provisionExit: 1, extra: { packages: 'python3' } });
r = await retry.run('uname -m');
check('failed provisioning retries and stops the first command', r.at(-1).exit === 1 && retry.runs.length === 1 && retry.store.get('provision').tries === 1 && r.some(m => m.stderr.includes('retry on the next command')), r);
await retry.run('uname -m');
await retry.run('uname -m');
check('provisioning retries are capped at three', retry.runs.length === 3 && !retry.store.has('provision'), { runs: retry.runs.length, store: retry.store.has('provision') });

const existing = world({ fresh: false, extra: { packages: 'python3', hostname: 'noctis' } });
r = await existing.run('uname -m');
check('existing disk is not provisioned', existing.runs.length === 1 && !existing.runs[0].isProvision && !existing.store.has('provision'), existing.runs);

const multi = C.provisionScript(spec({ mirror: 'https://mirror.example/alpine/v3.25', setup: "echo one\necho 'two; three'", bootScript: 'echo booted > /tmp/booted' }));
check('script re-applies the mirror', multi.includes("printf \"%s\\n\" 'https://mirror.example/alpine/v3.25/main' 'https://mirror.example/alpine/v3.25/community' > /etc/apk/repositories"), multi);
check('script runs each setup line separately', multi.includes("sh -ec 'echo one'") && multi.includes("sh -ec 'echo '\\''two; three'\\''"), multi);
check('script installs a persistent startup command', multi.includes("printf '#!/bin/sh\\nset -e\\n%s\\n' 'echo booted > /tmp/booted' > /etc/local.d/noctis.start") && multi.includes('chmod 755 /etc/local.d/noctis.start') && multi.includes('rc-update add local default'), multi);
check('multiline Startup Command is rejected', !!spec({ bootScript: 'one\ntwo' }).error);

const repro = world({ fresh: false, extra: { packages: 'python3', hostname: 'noctis', bootScript: 'echo up' } });
let out = [];
for await (const m of await repro.run('mt-provision --status')) out.push(m);
check('mt-provision --status reports configured settings', out.at(-1).exit === 0 && JSON.parse(out[0].stdout).hostname === 'noctis' && JSON.parse(out[0].stdout).bootScript === true, out);
out = [];
for await (const m of await repro.run('mt-provision')) out.push(m);
check('mt-provision applies the script on an existing disk', out.at(-1).exit === 0 && repro.runs.length === 1 && repro.runs[0].command.includes('apk add --no-cache') && repro.runs[0].command.includes('/etc/local.d/noctis.start') && out.some(m => m.stderr && m.stderr.includes('[minis: provisioning done]')), out);
out = [];
for await (const m of await repro.run('uname -m')) out.push(m);
check('mt-provision clears the automatic pending flag', repro.runs.length === 2 && !repro.store.has('provision'), repro.runs.length);

const none = world({ fresh: false });
out = [];
for await (const m of await none.run('mt-provision')) out.push(m);
check('mt-provision without settings explains why', out.at(-1).exit === 1 && out[0].stderr.includes('no provisioning settings'), out);

const invalid = world({ extra: { packages: 'git; bad' } });
let error = '';
try { await invalid.run('uname -m'); } catch (e) { error = e.message; }
check('invalid settings fail the first boot with a clear error', error.includes('Extra Packages'), error);

finish();
