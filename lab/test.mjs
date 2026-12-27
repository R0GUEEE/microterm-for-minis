import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const sha=b=>createHash('sha256').update(b).digest('hex');
const source=fs.readFileSync(process.argv[2],'utf8');
const wasm=fs.readFileSync('lab/tinyarm.wasm');
let C, files;
const db = new Map();
const host={app:{platform:'ios',osVersion:'27.3.1'},phone:{},
  store:{get:k=>db.get(k),set:(k,v)=>db.set(k,v),delete:k=>db.delete(k)},
  fetch:async()=>({ok:true,text:'b'.repeat(64)}),
  browser:{open:async data=>{
    files=data.files;
    return {reused:false,messages:async()=>[],evaluate:async(c,a)=>{
      if(c==='resumes') return false;
      if(c==='JSON.stringify(rngReport())')return '{}';
      assert.equal(c,'start(arg)');
      assert.equal(a.manifest.id,'microterm-smccc-lab');
      assert.equal(a.build,'trng-'+sha(wasm).slice(0,16));
      assert(a.bring.includes('tinyarm.wasm'));
      return {version:3};
    }};
  }}};
const ctx=vm.createContext({host,console,ComputerProvider:class{},registerComputerProvider:c=>C=c});
vm.runInContext(source,ctx);
assert.equal(C.id,'local.minis.smccc-lab');
const {CURRENT,PIN}=vm.runInContext('({CURRENT,PIN})',ctx);
for await(const msg of new C().exec({command:'mt-rng'},{config:{cores:4,source:PIN},signal:{aborted:false}})) {
  if(msg.exit!==undefined)assert.equal(msg.exit,0);
}
for(const [n,m] of Object.entries(CURRENT.files)){
  const f=files[n==='tinyarm-jit.js'?'tinyarm-jit-host.js':n];
  if(typeof f==='string')assert.equal(sha(f),m.sha256);
  else {
    assert.equal(f.sha256,m.sha256);
    if(n==='tinyarm.wasm'){
      assert.equal(sha(wasm),m.sha256);
      assert.match(f.url,/^https:\/\/raw\.githubusercontent\.com\/nicholas-1vbw\/microterm-for-minis\/[0-9a-f]{40}\/lab\/tinyarm\.wasm$/);
    }else assert.equal(sha(fs.readFileSync('files/'+n)),m.sha256);
  }
}
assert(files['microterm-worker.js'].includes(`self.WASM_TAG = '${sha(wasm).slice(0,16)}'`));
const helper=fs.readFileSync('lab/host-rng.js','utf8');
const memory=new WebAssembly.Memory({initial:2,maximum:2,shared:true});
const calls=new Int32Array(new SharedArrayBuffer(32));
for(const [cpu,name] of ['microterm-worker.js','microterm-cpu-worker.js'].entries()){
  assert(files[name].startsWith(helper));
  const stub={getRandomValues(v){assert(v.length<=65536);v.fill(23);return v;}};
  const api={}; const g=vm.createContext({crypto:stub});
  vm.runInContext(helper,g);g.installLabRandom(api,()=>memory,calls,cpu);
  assert.equal(api.random_get(0,65540),0);
  assert.equal(new Uint8Array(memory.buffer)[65539],23);
  stub.getRandomValues=()=>{throw Error('unavailable');};
  assert.equal(api.random_get(0,24),29);
  assert.deepEqual([...calls.slice(cpu*4,cpu*4+4)],[1,2,65540,1]);
}
console.log('Lab identity, ABI tag, pins, shared-memory fill and unavailable-host checks passed.');
