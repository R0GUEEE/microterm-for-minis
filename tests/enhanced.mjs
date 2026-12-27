import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {load} from './common.mjs';
const {source,page}=load();
new vm.Script(page.split('<script>')[1].split('</script>')[0]);
const sha=b=>createHash('sha256').update(b).digest('hex');
for (const fail of [false,true]) {
 const db=new Map([['installed','yes']]); let C, opts, runs=0;
 const host={app:{platform:'ios',osVersion:'27.3.1'},phone:{},sleep:async()=>{},store:{get:k=>db.get(k),set:(k,v)=>db.set(k,v),delete:k=>db.delete(k)},
 browser:{open:async x=>{opts=x;return {reused:false,messages:async()=>[],alive:async()=>true,close:async()=>{},evaluate:async(c,a)=>{
   if (c==='resumes') return false;
   if (c==='JSON.stringify(mtClock)') return JSON.stringify({build:host.build});
   assert.equal(c,'start(arg)');host.build=a.build;runs++;
   assert.equal(a.manifest.id,'microterm-enhanced');assert.equal(a.memoryMB,768);assert.equal(a.jitStep,0);
   if (runs===1){assert.equal(a.build,'d8e3e36');assert(a.bring.includes('tinyarm.wasm'));assert(!a.bring.includes('microterm-worker.js'));assert(!a.bring.some(n=>n.startsWith('rootfs-')));if(fail)throw Error('bad download');}
   return {version:9};
 }}}}};
 const ctx=vm.createContext({host,console,ComputerProvider:class{},registerComputerProvider:c=>C=c});vm.runInContext(source,ctx);
 const {CURRENT,LEGACY,PREV,PIN}=vm.runInContext('({CURRENT,LEGACY,PREV,PIN})',ctx);
 const config={cores:4,memory:.75,source:PREV};
 const result=[];
 for await(const r of new C().exec({command:'mt-clock'},{config,signal:{aborted:false}})) result.push(r);
 assert.equal(JSON.parse(result[0].stdout).build,fail?'5cabe74':'d8e3e36');
 assert.equal(runs,fail?2:1);assert.match(opts.files['tinyarm-jit.js'],/importScripts\('tinyarm-jit-host.js'\)/);
 for (const [n,m] of Object.entries((fail?LEGACY:CURRENT).files)) {
   const r=opts.files[n==='tinyarm-jit.js'?'tinyarm-jit-host.js':n];
   if (typeof r==='string') assert.equal(sha(r),m.sha256,n);
   else {assert.equal(r.sha256,m.sha256,n);assert.equal(r.url,(fail?PREV:PIN)+'/files/'+n);}
   if(!fail) assert.equal(sha(readFileSync('files/'+n)),m.sha256);
 }
 if (!fail) assert(opts.files['place1/tinyarm.wasm'].url.startsWith('https://cdn.jsdelivr.net/'));
 console.log('OK:',fail?'forced rollback':'pinned update');
}
