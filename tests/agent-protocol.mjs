// SPDX-License-Identifier: Apache-2.0
// The boot image's agent, page RPCs and provider commands stay in sync.
//   node tests/agent-protocol.mjs
import fs from 'node:fs';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import path from 'node:path';

const manifest = JSON.parse(fs.readFileSync('files.json', 'utf8'));
const main = fs.readFileSync('src/agent/main.go', 'utf8');
const info = fs.readFileSync('src/agent/info.go', 'utf8');
const page = fs.readFileSync('src/page.html', 'utf8');
const provider = fs.readFileSync('provider.js', 'utf8');

assert(main.includes('"version": 5'), 'agent protocol version must be 5');
assert(main.includes('case "info":') && main.includes('case "ps":') && main.includes('case "services":') && main.includes('case "net":') && main.includes('case "diskusage":'), 'agent must handle info, ps, services, net and diskusage');
assert(info.includes('func agentInfo()') && info.includes('func agentPs(') && info.includes('func sendJSON('), 'agent reports missing');
assert(fs.readFileSync('src/agent/reports.go', 'utf8').includes('func agentServices()') && fs.readFileSync('src/agent/reports.go', 'utf8').includes('func agentNet()') && fs.readFileSync('src/agent/reports.go', 'utf8').includes('func agentDiskUsage('), 'report helpers missing');

assert(page.includes("frame(OPEN, num, enc.encode(JSON.stringify({ k: kind, time: Date.now(), ...arg })))"), 'page RPC framing missing');
assert(page.includes("const mtAgentServices = () => agentCall('services')") && page.includes("const mtAgentNet = () => agentCall('net')") && page.includes("const mtAgentDiskUsage = "), 'page helpers missing');

assert(provider.includes('mtAgentInfo().then(JSON.stringify)') && provider.includes('mtAgentPs(arg).then(JSON.stringify)') && provider.includes('mtAgentServices().then(JSON.stringify)'), 'provider RPC calls missing');
assert(provider.includes("this.agent < 4") && provider.includes("this.agent < 5"), 'provider must gate native reports on agent version');

// Reassemble the boot ISO from its chunks and confirm it carries the new agent.
const iso = Buffer.concat(manifest.manifest.rootfs.chunks.map(c => zlib.gunzipSync(fs.readFileSync(path.join('files', c.file)))));
assert.equal(iso.length, manifest.manifest.rootfs.totalBytes);
assert.equal(createHash('sha256').update(iso).digest('hex'), manifest.manifest.rootfs.sha256, 'rootfs hash mismatch');
const text = iso.toString('latin1');
assert(text.includes('osRelease'), 'agent binary lacks the info report');
assert(text.includes('MemAvailable') && text.includes('nameserver') && text.includes('/run/data') && text.includes('/proc/net/route'), 'agent binary lacks native report strings');

console.log('OK: agent protocol 5, page RPCs, provider gating and boot ISO agent');
