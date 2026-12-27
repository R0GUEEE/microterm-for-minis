#!/usr/bin/env python3
# Run from the repository root with the Enhanced patch stack applied.
from pathlib import Path
import json,hashlib,subprocess,sys
old=Path(sys.argv[1]).read_text()
sha=lambda b:hashlib.sha256(b).hexdigest()
assert sha(old.encode())=='f496c4e764a323bf9eca9eb32b5196faf2b2369d1c391d340e5e55347cf0990d'
base='3871d54d7c59d6bb6b0a94e163ef2df64da614fc'
prev='166b5712aab28ff9fdf99e2b963db01210205925'
url='https://raw.githubusercontent.com/xwl2256-commits/microterm-for-minis/'
rev='d8e3e36992bc6b58a37de87606a5e98b17e98964'
j=lambda x:json.dumps(x,ensure_ascii=False,separators=(',',':')).replace('\u2028',r'\u2028').replace('\u2029',r'\u2029')
def before(k):return json.JSONDecoder().raw_decode(old.split(k,1)[1])[0]
last=before('return {base,...'); oldfiles=before('Object.assign(files,')
m=json.loads(Path('files.json').read_text()); stock=json.loads(subprocess.check_output(['git','show',base+':files.json']))
assert m['manifest']==stock['manifest']
# packId selects OPFS disk; version identifies unchanged boot image. Wasm tag gates snapshots.
for k in ['id','version']:m['manifest'][k]=last['manifest'][k]
assert m['manifest']==last['manifest'] and m['manifest']['id']=='microterm-enhanced'
inline={}
for n,h in m['files'].items():
 b=Path('files',n).read_bytes();assert h==dict(bytes=len(b),sha256=sha(b)),n
 if h!=stock['files'].get(n):inline[n]=b.decode()
assert set(inline)==set(oldfiles)|{'tinyarm-jit.js'}
assert m['files']['tinyarm.wasm']['sha256'][:16] in inline['microterm-worker.js']
for n,b in oldfiles.items():assert sha(b.encode())==last['files'][n]['sha256']
w='microterm-worker.js';a=inline[w];b=oldfiles[w]
changes=[]
for u,v in zip(a.splitlines(),b.splitlines(),strict=True):
 if u!=v:
  assert a.count(u)==1;changes.append('.replace('+j(u)+','+j(v)+')');a=a.replace(u,v)
assert a==b and all(inline[n]==v for n,v in oldfiles.items() if n!=w)
s=Path('src/provider.template.js').read_text();page=Path('src/page.html').read_text()
assert s.replace('__EMBEDDED_PAGE__',j(page)).strip()==Path('provider.js').read_text().strip()
def patch(a,b):
 global s
 assert s.count(a)==1,a
 s=s.replace(a,b)
patch('io.github.xwl2256-commits.microterm-for-minis','local.minis.microterm-enhanced');patch('MicroTerm for Minis (unofficial)','MicroTerm Enhanced')
patch(url+'main',url+base);patch('The address of the folder with files.json. Needed for the first start only.', 'Pinned Enhanced assets. The previous stock URL is migrated to 1.0.2 at runtime.')
patch("placeholder: 'Automatic'",'default: 0.75')
patch('const PAGE =',f'''const PIN = {j(url+base)}, PREV = {j(url+prev)};
const CURRENT = {j(m)}, LEGACY = {j(last)};
const JS = {j(inline)};
const OLD = {{...JS, 'microterm-worker.js':JS['microterm-worker.js']{''.join(changes)}}};
delete OLD['tinyarm-jit.js'];
const PAGE =''')
patch('const base = source.trim()', 'const base = (source === PREV ? PIN : source).trim()')
a=s.index('  // Their list:'); b=s.index('  // The root file system',a)
s=s[:a]+'''  // Offline, pinned manifest. Old Enhanced did not populate host.store.files.
  listing(config, kept, fresh) {
    const base = this.places(config.source)[0];
    if (!fresh && this.back && kept && kept.by === '1.0.0') return kept;
    if (!fresh && kept && kept.by === this.constructor.version && kept.base === base) return kept;
    return {base,by:this.constructor.version,...CURRENT};
  }

'''+s[b:]
patch("const kept = host.store.get('files'), list = await this.listing(config, kept, fresh);", """const kept = host.store.get('files') || (host.store.get('installed') ? {base:PREV,by:'1.0.0',...LEGACY} : null);
    const list = await this.listing(config, kept, fresh);
    const legacy = list.by === '1.0.0', embedded = legacy ? OLD : JS;""")
patch('const names = Object.keys(list.files),', 'const names = Object.keys(list.files).filter(n => !(n in embedded)),')
patch("files['tinyarm-jit.js'] = own;", "for (const name of Object.keys(embedded)) files[as(name)] = embedded[name];\n      files['tinyarm-jit.js'] = own;")
patch('if (!image(name) && !(list.files[name]', 'if (!(name in OLD) && !image(name) && !(list.files[name]')
patch('!this.places(config.source).includes(kept.base)',"kept.by !== '1.0.0' || kept.base !== PREV")
patch('this.asked = Promise.resolve(kept);','this.back = true;')
patch('manifest: list.manifest, cores,',"manifest: list.manifest, build: legacy ? '5cabe74' : '"+rev[:7]+"', jitStep: jit.step, cores,")
patch('    const request = Object.assign(this.request(req, ctx), { command: req.command });',old[old.index("    if(req.command.trim()==="):old.index('    const id = host.uuid(), output = await page.messages(id);')].rstrip())
page=page.replace('async function boot({ manifest, cores,', '''const mtClock={events:[]};
async function boot({ manifest, build, jitStep, cores,''').replace("    if (m.type === 'stdout')", "    if (m.type==='worker-debug' && m.event==='guest-clock') {mtClock.events.push(m.details);if(mtClock.events.length>16)mtClock.events.splice(1,1);} else if (m.type === 'stdout')").replace('  return { version: h.version, system, resumed:', '''  Object.assign(mtClock,{build,jitStep,cores,memoryMB,resumed:how.resumedFromSnapshot,safeMode:!!h.safeMode});
  return { clock:mtClock, version: h.version, system, resumed:''')
assert page.count('mtClock')==6 and 'mt-clock' in s
patch('__EMBEDDED_PAGE__',j(page))
s='// Local Enhanced 1.0.2: upstream '+base+' + poll, SMP clock, JIT integration ('+rev+').\n'+s
assert len(s.encode())<256*1024
Path(sys.argv[2]).write_text(s);print(len(s.encode()),sha(s.encode()))
