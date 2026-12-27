#!/usr/bin/env python3
"""Phase 2: assemble Enhanced from an independently rebuilt stock dist directory."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess as sp
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
BASE = '3871d54d7c59d6bb6b0a94e163ef2df64da614fc'
OVERLAY = ('microterm-clock.js', 'microterm-poll.js', 'microterm-worker.js',
           'microterm-cpu-worker.js', 'tinyarm-jit.js')


def require(ok, msg):
    if not ok:
        raise SystemExit(msg)


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def git(*args):
    return sp.check_output(['git', *args], cwd=ROOT)


def listing(folder):
    files = {}
    for p in sorted(folder.rglob('*')):
        require(not p.is_symlink(), f'unexpected symlink: {p}')
        if p.is_file():
            files[p.relative_to(folder).as_posix()] = {'sha256': sha(p), 'bytes': p.stat().st_size}
    return files


def write(path, obj):
    path.write_text(json.dumps(obj, indent=2) + '\n')


def package(stock, stage):
    # The current production provider fetches non-inline assets from the pinned
    # release. Reject any different binary until its own immutable URL exists.
    reference = json.loads(git('show', BASE + ':files.json'))
    require(json.loads((stock/'files.json').read_bytes()) == reference, 'unexpected stock manifest')
    require(listing(stock/'files') == reference['files'], 'stock input checksum mismatch')
    assets = stage/'files'
    shutil.copytree(stock/'files', assets)
    tag = sha(assets/'tinyarm.wasm')[:16]
    for name in OVERLAY:
        data = (ROOT/'files'/name).read_bytes()
        if name == 'microterm-worker.js':
            data, count = re.subn(rb"self\.WASM_TAG = '[0-9a-f]{16}';",
                                  f"self.WASM_TAG = '{tag}';".encode(), data)
            require(count == 1, 'missing or ambiguous WASM_TAG')
        (assets/name).write_bytes(data)
    meta = {'manifest': reference['manifest'], 'files': listing(assets)}
    (stage/'files.json').write_text(json.dumps(meta, indent=1) + '\n')
    require((stage/'files.json').read_bytes() == (ROOT/'files.json').read_bytes(),
            'Enhanced resource manifest drift; review the overlay before packaging')
    require(meta['files'] == listing(ROOT/'files'), 'unpackaged resource change')
    installer = stage/'provider.js'
    # enhanced.py reads the stock template output and the Enhanced asset tree
    # from its cwd. Only the generated Enhanced provider survives this step.
    shutil.copyfile(stock/'provider.js', installer)
    (stage/'src').mkdir()
    for name in ('provider.template.js', 'page.html'):
        shutil.copyfile(ROOT/'src'/name, stage/'src'/name)
    sp.run([sys.executable, ROOT/'scripts/enhanced.py', ROOT/'enhanced/legacy-1.0.0.js',
            installer], cwd=stage, check=True)
    shutil.rmtree(stage/'src')
    require(installer.read_bytes() == (ROOT/'enhanced/provider.js').read_bytes(),
            'generated provider differs from reviewed Enhanced installer')
    for file in [installer, *assets.rglob('*.js')]:
        sp.run(['node', '--check', file], check=True)
    tests = ['enhanced.mjs', 'port.mjs', 'clock.cjs', 'clock-smp.cjs', 'poll-oneoff.cjs']
    results = []
    for test in tests:
        args = [installer] if test.endswith('.mjs') else []
        sp.run(['node', ROOT/'tests'/test, *args], cwd=stage, check=True)
        results.append({'test': test, 'result': 'pass'})
    write(stage/'test-report.json', {'tests': results, 'device_tested_by_ci': False})
    write(stage/'build-info.json', {
        'revision': git('rev-parse', 'HEAD').decode().strip(), 'upstream_release': BASE,
        'wasm_tag': tag, 'wasm_sha256': sha(assets/'tinyarm.wasm'),
        'provider_sha256': sha(installer), 'resource_count': len(meta['files']),
        'enhanced_overlays': OVERLAY, 'node': sp.check_output(['node', '-v'], text=True).strip(),
        'pinned_inputs': json.loads(git('show', BASE + ':upstream.lock')),
    })
    for name in ('LICENSE', 'licenses', 'sources'):
        (shutil.copytree if (ROOT/name).is_dir() else shutil.copyfile)(ROOT/name, stage/name)
    (stage/'SHA256SUMS').write_text(''.join(
        f"{v['sha256']}  {k}\n" for k, v in listing(stage).items()))
    sp.run(['sha256sum', '--quiet', '-c', 'SHA256SUMS'], cwd=stage, check=True)
    print(f"Enhanced installer matches reviewed file: {sha(installer)}")


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stock_dist', type=Path)
    args = parser.parse_args()
    require(__debug__, 'Python assertions required by enhanced.py')
    out = ROOT/'dist/enhanced'
    require(not out.exists(), f'refusing to overwrite {out}; use a fresh checkout')
    out.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as temp:
        stage = Path(temp)/'release'
        package(args.stock_dist.resolve(), stage)
        stage.rename(out)
