#!/usr/bin/env python3
"""Use a reviewed Enhanced installer, pin the Lab binary to its asset commit."""
from pathlib import Path
import hashlib, json, subprocess, sys, re

ROOT = Path(__file__).resolve().parents[1]
LAB = ROOT/'lab'

def replace(s, a, b):
    if s.count(a) != 1:
        raise ValueError(a)
    return s.replace(a, b)


def block(s, key):
    part = s.split('const '+key+' = ', 1)[1]
    obj, n = json.JSONDecoder().raw_decode(part)
    return part[:n], obj


def meta(data):
    return dict(sha256=hashlib.sha256(data).hexdigest(), bytes=len(data))


def js(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'))


def make(wasm, out):
    binary = wasm.read_bytes()
    pin = subprocess.check_output(['git','log','-1','--format=%H','--','lab/tinyarm.wasm'],cwd=ROOT,text=True).strip()
    if not re.fullmatch('[0-9a-f]{40}',pin) or binary != subprocess.check_output(['git','show',pin+':lab/tinyarm.wasm'],cwd=ROOT):
        raise ValueError('The candidate must match a committed lab asset')
    url = 'https://raw.githubusercontent.com/nicholas-1vbw/microterm-for-minis/'+pin+'/lab'
    s = (ROOT/'enhanced/provider.js').read_text()
    mr,m = block(s,'CURRENT')
    jr,workers = block(s,'JS')
    pr,page = block(s,'PAGE')
    tag = meta(binary)['sha256'][:16]
    if tag == m['files']['tinyarm.wasm']['sha256'][:16]:
        raise ValueError('Expected a separate emulator')
    m['files']['tinyarm.wasm'] = meta(binary)
    m['manifest'].update(id='microterm-smccc-lab', version='smccc-v1')
    main = 'microterm-worker.js'
    cpu = 'microterm-cpu-worker.js'
    helper = (LAB/'host-rng.js').read_text()
    w = replace(workers[main], "self.WASM_TAG = '720bf48260e844f9'", f"self.WASM_TAG = '{tag}'")
    w = replace(w,'    const guestClock = await prepareGuestClock();',
        '''    installLabRandom(wasiInstance.wasiImport, () => activeMemory, message.labStats, 0);
    const guestClock = await prepareGuestClock();''')
    w = replace(w,'jitStats, guestClock) {','jitStats, guestClock, labStats) {')
    w = replace(w,'jitStats, guestClock);','jitStats, guestClock, message.labStats);')
    w = replace(w,'          bootTimeOriginMs: performance.timeOrigin,','          labStats, bootTimeOriginMs: performance.timeOrigin,')
    workers[main] = helper + w
    workers[cpu] = helper + replace(workers[cpu],'    if (jitHost) jitHost.collectWhenAsked(wasiImport);',
        '''    installLabRandom(wasiImport, () => memory, msg.labStats, cpuIndex);
    if (jitHost) jitHost.collectWhenAsked(wasiImport);''')
    for k,v in workers.items():
        m['files'][k] = meta(v.encode())
    page = replace(page,'const mtClock=', '''let labStats;
function rngReport() {
  return {clock:mtClock, counters:Array.from({length:labStats.length/4},(_,cpu)=>{
    const [installed,calls,bytes,errors]=Array.from({length:4},(_,i)=>Atomics.load(labStats,cpu*4+i)>>>0);
    return {cpu,installed,calls,bytes,errors};
  })};
}
const mtClock=''')
    page = replace(page,'  const input = new SharedArrayBuffer(8 + RING);','  labStats=new Int32Array(new SharedArrayBuffer(cores*16));\n  const input = new SharedArrayBuffer(8 + RING);')
    page = replace(page,'stdinBuffer: input,','labStats, stdinBuffer: input,')
    s = replace(replace(replace(s,mr,js(m)),jr,js(workers)),pr,js(page))
    # The Lab must never silently roll back to a different firmware.
    s = s[:s.index(', LEGACY = ')] + ';\n' + s[s.index('const JS = '):]
    s = s[:s.index('const OLD = ')] + s[s.index('const PAGE = '):]
    s = s[:s.index('  listing(config,')] + '''  listing(config) {
    return {base:this.places(config.source)[0],by:this.constructor.version,...CURRENT};
  }

''' + s[s.index('  // The root file system'):]
    s = s[:s.index("    const kept = host.store.get('files')")] + '''    const list = this.listing(config), embedded = JS;
''' + s[s.index('    const system = await this.system(config);'):]
    s = s[:s.index('      // The app removes every file')] + s[s.index('      page = await host.browser.open'):]
    s = s[:s.index('          // Other files than before')] + '          throw e;\n' + s[s.index('        }\n        // iOS ended it.'):]
    s = replace(s,"    if (list !== kept && (fresh || !page.reused)) host.store.set('files', list);",'')
    s = replace(s,"legacy ? '5cabe74' : 'd8e3e36'",js('trng-'+tag))
    s = replace(s,'local.minis.microterm-enhanced','local.minis.smccc-lab')
    s = replace(s,"static name = 'MicroTerm Enhanced'", "static name = 'MicroTerm SMCCC Lab'")
    s = replace(s,"static version = '1.0.2'", "static version = '1.0.0'")
    s = replace(s,'Alpine Linux in an emulator on this iPhone.', 'Experimental ARM SMCCC lab. Not for sensitive data.')
    s = replace(s,'url: base + \'/files/\' + name,',
        "url: name === 'tinyarm.wasm' ? this.places("+js(url)+")[i % 3] + '/' + name : base + '/files/' + name,")
    s = replace(s,"    if(req.command.trim()==='mt-clock') {",r'''    if(req.command.trim()==='mt-rng') {
      const report=await page.evaluate('JSON.stringify(rngReport())',null,{signal:ctx.signal});
      yield {stdout:report+'\n'};yield {exit:0};return;
    }
    if(req.command.trim()==='mt-clock') {''')
    s = '// Experimental SMCCC Lab. Emulator: '+pin+'\n' + s
    if len(s.encode()) > 256*1024 or 'local.minis.microterm-enhanced' in s:
        raise ValueError('Lab identity or size')
    for text in [s, page.split('<script>')[1].split('</script>')[0], *workers.values()]:
        subprocess.run(['node','--check'],input=text.encode(),check=True)
    out.write_text(s)
    print(tag, meta(s.encode()))


if __name__ == '__main__':
    make(Path(sys.argv[1]),Path(sys.argv[2]))
