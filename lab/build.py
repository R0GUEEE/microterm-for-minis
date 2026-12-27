#!/usr/bin/env python3
"""Build a separate lab image; never write to files/ or enhanced/."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess as sp
import tempfile

ROOT = Path(__file__).resolve().parents[1]
LAB = ROOT / 'lab'


def run(*args, **kw):
    sp.run(args, check=True, **kw)


def prepare(tree):
    cpu = tree / 'src/tinyarm/aarch64_cpu.zig'
    text = cpu.read_text()
    anchor = '''        if (self.current_el == 0) return error.UnsupportedInstruction;
        const function_id: u32 = @truncate(self.regs[0]);
        if (self.smpShared()) |shared| return self.smpPsciCall(shared, function_id);'''
    if text.count(anchor) != 1:
        raise SystemExit('Unexpected PSCI dispatch site')
    hook = '''        // Enhanced Lab: after the EL0 check and before both UP and SMP PSCI.
        if (comptime builtin.target.os.tag == .wasi) {
            if (@import("smccc_trng.zig").dispatch(self.regs[0..4])) return;
        }
'''
    cpu.write_text(text.replace(anchor, anchor.replace('        const function_id', hook + '        const function_id')))
    shutil.copyfile(LAB/'smccc_trng.zig', cpu.parent/'smccc_trng.zig')


def main():
    stock = ROOT/'stock'
    rev = json.loads((stock/'upstream.lock').read_bytes())['tinyarm']['commit']
    if rev != '3a686c7bf24facc2fe572c71d1acc54e770bb209':
        raise SystemExit('Unexpected TinyARM revision')
    out = ROOT/'dist/trng'
    out.mkdir(parents=True)
    run('zig', 'fmt', '--check', LAB/'smccc_trng.zig')
    run('zig', 'test', LAB/'smccc_trng.zig', '-O', 'safe', '-j1')
    with tempfile.TemporaryDirectory() as tmp:
        tree = Path(tmp)
        with tempfile.TemporaryFile() as tar:
            run('git', 'archive', rev, cwd=stock/'.build/tinyarm.git', stdout=tar)
            tar.seek(0)
            run('tar', '-xf', '-', cwd=tree, stdin=tar)
        run('git', 'init', '-q', cwd=tree)
        run('git', 'apply', '--whitespace=nowarn', stock/'patches/emulator.patch', cwd=tree)
        prepare(tree)
        run('sh', stock/'scripts/zig-direct.sh', cwd=tree)
        shutil.copyfile(tree/'zig-out/web/tinyarm.wasm', out/'tinyarm.wasm')
    run('node', '-e', '''
        const fs = require('node:fs');
        const assert = require('node:assert/strict');
        function abi(f) {
            const m = new WebAssembly.Module(fs.readFileSync(f));
            return [WebAssembly.Module.imports(m), WebAssembly.Module.exports(m)]
                .map(a => a.map(x=>JSON.stringify(x)).sort());
        }
        const got = abi(process.argv[1]);
        assert(got[0].some(x=>JSON.parse(x).name==='random_get'));
        assert.deepEqual(got, abi(process.argv[2]));
    ''', out/'tinyarm.wasm', stock/'dist/files/tinyarm.wasm')
    data = (out/'tinyarm.wasm').read_bytes()
    if data == (stock/'dist/files/tinyarm.wasm').read_bytes():
        raise SystemExit('Lab hook missing')
    print('Lab Wasm:', len(data), hashlib.sha256(data).hexdigest())
    shutil.copyfile(ROOT/'LICENSE', out/'LICENSE')
    shutil.copytree(ROOT/'licenses', out/'licenses')
    shutil.copyfile(LAB/'README.md', out/'README.md')


if __name__ == '__main__':
    main()
