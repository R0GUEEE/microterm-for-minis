#!/usr/bin/env python3
"""Report differences before the stock build.py check enforces byte equality."""
import hashlib
import json
import subprocess
import sys
from pathlib import Path


def inspect(tree):
    wasm = tree / 'files/tinyarm.wasm'
    data = wasm.read_bytes()
    js = '''
    const fs = require('node:fs');
    const m = new WebAssembly.Module(fs.readFileSync(process.argv[1]));
    console.log(JSON.stringify({imports:WebAssembly.Module.imports(m),
                                exports:WebAssembly.Module.exports(m)}));
    '''
    abi = json.loads(subprocess.check_output(['node', '-e', js, str(wasm)]))
    return {'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest(), **abi}


def report(base):
    dist = base / 'dist'
    stock, built = inspect(base), inspect(dist)
    a, b = (json.loads((t / 'files.json').read_bytes())['files'] for t in (base, dist))
    changed = sorted(k for k in a.keys() | b.keys() if a.get(k) != b.get(k))
    match = stock['sha256'] == built['sha256']
    abi = all(stock[k] == built[k] for k in ('imports', 'exports'))
    result = {'release': stock, 'rebuilt': built, 'wasm_equal': match,
              'import_export_descriptors_equal': abi, 'changed_assets': changed,
              'upstreams': json.loads((base / 'upstream.lock').read_bytes())}
    (dist / 'reproduction.json').write_text(json.dumps(result, indent=2) + '\n')
    print('## TinyARM v1.0.2 · Zig 0.17.0 · ARM64')
    for label, data in [('Release', stock), ('Rebuilt', built)]:
        print(f"- {label}: {data['bytes']} bytes, SHA-256 `{data['sha256']}`")
    print(f'- Identical Wasm: **{match}**')
    print(f'- Identical import/export descriptors (not a runtime test): **{abi}**')
    print('- Changed resources: ' + (', '.join(changed) or 'none'))


if __name__ == '__main__':
    report(Path(sys.argv[1]))
