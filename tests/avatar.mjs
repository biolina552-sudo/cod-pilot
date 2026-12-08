import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

// Run after `npm run build`. Talking-character videos against an in-memory R2
// bucket and a fake WaveSpeedAI; the shop worker serves the voice by URL.
function bucket(){
  const m=new Map();
  const obj=(key,v)=>v&&{key,size:v.bytes.length,httpMetadata:v.http,customMetadata:v.meta,body:v.bytes,
    async json(){return JSON.parse(new TextDecoder().decode(v.bytes))},async arrayBuffer(){return v.bytes.slice().buffer}};
  return {m,
    async put(key,data,o={}){const bytes=typeof data==='string'?new TextEncoder().encode(data):new Uint8Array(data);m.set(key,{bytes,http:o.httpMetadata||{},meta:o.customMetadata||{}})},
    async get(key){return obj(key,m.get(key))||null},
    async delete(key){m.delete(key)},
    // Pages like R2: `truncated` plus an opaque `cursor` (here, the last key returned, so deletes between pages are safe).
    // pageSize lets a test force small pages.
    async list({prefix='',limit=1000,cursor}={}){const keys=[...m.keys()].filter(k=>k.startsWith(prefix)&&(!cursor||k>cursor)).sort(),page=keys.slice(0,Math.min(limit,this.pageSize||1000));
      const more=page.length<keys.length;return {objects:page.map(k=>obj(k,m.get(k))),truncated:more,cursor:more?page[page.length-1]:undefined}}
  };
}
function wav(seconds,rate=24000){
  const n=Math.round(seconds*rate)*2,b=new Uint8Array(44+n),v=new DataView(b.buffer);
  b.set([...'RIFF'].map(c=>c.charCodeAt(0)),0);v.setUint32(4,36+n,true);b.set([...'WAVEfmt '].map(c=>c.charCodeAt(0)),8);
  v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,rate,true);v.setUint32(28,rate*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);
  b.set([...'data'].map(c=>c.charCodeAt(0)),36);v.setUint32(40,n,true);return b;
}

const calls=[];let state='processing';
globalThis.fetch=async(url,opts={})=>{
  url=String(url);calls.push({url,opts});
  if(url==='https://api.wavespeed.ai/api/v3/wavespeed-ai/infinitetalk')return Response.json({code:200,message:'success',data:{id:'task123',status:'created',outputs:[]}});
  if(url==='https://api.wavespeed.ai/api/v3/predictions/task123/result')return Response.json({code:200,data:{id:'task123',status:state,outputs:state==='completed'?['https://cdn.wavespeed.test/out.mp4']:[],error:state==='failed'?'bad face':''}});
  if(url==='https://cdn.wavespeed.test/out.mp4')return new Response(new Uint8Array([0,0,0,24,102,116,121,112]),{headers:{'content-type':'video/mp4'}});
  if(url.includes('generativelanguage'))return Response.json({candidates:[{content:{parts:[{text:'واش عييتي من الشعر؟ جربي هاد الجهاز.'}]}}]});
  throw Error('unexpected fetch '+url);
};
const jpeg=new Uint8Array([0xff,0xd8,0xff,0xe0,1,2,3,4,5,6,7,8]);
const env={BUCKET:bucket(),SHOP_ORIGIN:'https://shop.test',GEMINI_API_KEY:'test-gemini-key',VOICE_OWNER_ID:'owner@test.com',WAVESPEED_API_KEY:'ws-secret',
  AI:{async run(model,{multipart}){assert.match(model,/flux/);return {image:Buffer.from(jpeg).toString('base64')}}}};
const {default:app}=await import('../dist/server/index.js');
const {default:shop}=await import('../shop/entry.js');
const O='https://app.test';
const call=(path,{user='owner@test.com',body,raw,type='application/json',origin=O,method}={})=>app.fetch(new Request(O+path,{method:method||(body!==undefined||raw?'POST':'GET'),headers:{...(user?{'oai-authenticated-user-id':user}:{}),...(origin?{origin}:{}),'content-type':type},body:raw||(body!==undefined?JSON.stringify(body):undefined)}),env);

// Guards: sign-in, owner only, same origin.
assert.equal((await call('/api/avatar/status',{user:null})).status,401);
let s=await (await call('/api/avatar/status',{user:'visitor@test.com'})).json();assert.equal(s.allowed,false);
assert.equal((await call('/api/avatar/character',{user:'visitor@test.com',body:{preset:0}})).status,403);
assert.equal((await call('/api/avatar/character',{body:{preset:0},origin:'https://evil.test'})).status,403);
s=await (await call('/api/avatar/status')).json();assert.deepEqual(s.ready,{video:true,voice:true,characters:true,storage:true});assert.equal(s.shop,'https://shop.test');

// Character from Workers AI, script from Gemini.
assert.equal((await call('/api/avatar/character',{body:{preset:9}})).status,400);
const ch=await (await call('/api/avatar/character',{body:{preset:1}})).json();assert.ok(ch.success);
assert.equal(env.BUCKET.m.get('public-images/'+ch.image).meta.owner,'owner@test.com');
const sc=await (await call('/api/avatar/script',{body:{product:'جهاز 2 في 1، 199 درهم',style:'hype'}})).json();assert.match(sc.text,/جربي/);
assert.match(JSON.parse(calls.at(-1).opts.body).contents[0].parts[0].text,/TikTok/);

// Start: someone else's photo, bad audio, too long, then a real job.
await env.BUCKET.put('public-images/aaaaaaaaaaaaaaaaaaaaaaaa.jpg',jpeg,{customMetadata:{owner:'other@test.com'}});
assert.equal((await call('/api/avatar/start?image=aaaaaaaaaaaaaaaaaaaaaaaa.jpg',{raw:wav(5),type:'audio/wav'})).status,400);
assert.equal((await call('/api/avatar/start?image='+ch.image,{raw:new Uint8Array(100),type:'audio/wav'})).status,400);
assert.equal((await call('/api/avatar/start?image='+ch.image,{raw:wav(61),type:'audio/wav'})).status,413);
assert.equal(calls.filter(c=>c.url.includes('wavespeed')).length,0);
let r=await (await call('/api/avatar/start?image='+ch.image+'&resolution=720p',{raw:wav(20),type:'audio/wav'})).json();
assert.ok(r.success);const job=r.job;assert.equal(job.status,'processing');assert.equal(job.seconds,20);assert.equal(job.cost_usd,1.2);
const sub=calls.find(c=>c.url.endsWith('/infinitetalk'));const sent=JSON.parse(sub.opts.body);
assert.equal(sub.opts.headers.authorization,'Bearer ws-secret');assert.equal(sent.resolution,'720p');
assert.equal(sent.image,'https://shop.test/img/'+ch.image);assert.match(sent.audio,/^https:\/\/shop\.test\/aud\/[a-f0-9]{24}\.wav$/);
// The public shop worker serves the voice to WaveSpeedAI, and nothing else under /aud/.
const aud=await shop.fetch(new Request(sent.audio),env);assert.equal(aud.status,200);assert.equal(aud.headers.get('content-type'),'audio/wav');
assert.equal((await shop.fetch(new Request('https://shop.test/aud/../orders.wav'),env)).status,404);
assert.equal((await shop.fetch(new Request(sent.audio,{method:'POST'}),env)).status,404);

// The job was saved before the paid call, then marked processing with its task.
assert.equal(JSON.parse(new TextDecoder().decode(env.BUCKET.m.get('avatar-jobs/'+encodeURIComponent('owner@test.com')+'/'+job.id+'.json').bytes)).task,'task123');
// An expired voice is no longer public, even if nobody polls.
const audKey='public-audio/'+sent.audio.split('/').pop(),audRec=env.BUCKET.m.get(audKey);
audRec.meta={...audRec.meta,expires:String(Date.now()-1)};assert.equal((await shop.fetch(new Request(sent.audio),env)).status,404);
audRec.meta={...audRec.meta,expires:String(Date.now()+60000)};
// A streamed body without Content-Length is still size-limited.
const big=new ReadableStream({start(c){for(let i=0;i<9;i++)c.enqueue(new Uint8Array(1024*1024));c.close()}});
assert.equal((await app.fetch(new Request(O+'/api/avatar/start?image='+ch.image,{method:'POST',headers:{'oai-authenticated-user-id':'owner@test.com',origin:O,'content-type':'audio/wav'},body:big,duplex:'half'}),env)).status,413);

// Polling: still running, then done (video copied to R2, voice deleted).
r=await (await call('/api/avatar/job?id='+job.id)).json();assert.equal(r.job.status,'processing');
assert.equal((await call('/api/avatar/job?id='+job.id,{user:'other@test.com'})).status,403);
state='completed';
r=await (await call('/api/avatar/job?id='+job.id)).json();assert.equal(r.job.status,'done');assert.equal(r.job.video,'/api/avatar/video?id='+job.id);
assert.equal((await shop.fetch(new Request(sent.audio),env)).status,404);
const v=await call(r.job.video);assert.equal(v.status,200);assert.equal(v.headers.get('content-type'),'video/mp4');
const l=await (await call('/api/avatar/list')).json();assert.equal(l.jobs.length,1);assert.equal(l.jobs[0].status,'done');
assert.ok(!JSON.stringify(l).includes('ws-secret')&&!JSON.stringify(l).includes('task123'));

// A failed job, and a rejected key, are reported without leaking the key.
state='failed';
r=await (await call('/api/avatar/start?image='+ch.image,{raw:wav(4),type:'audio/wav'})).json();
r=await (await call('/api/avatar/job?id='+r.job.id)).json();assert.equal(r.job.status,'failed');assert.equal(r.job.error,'bad face');
const realFetch=globalThis.fetch;globalThis.fetch=async()=>Response.json({code:401,message:'invalid key ws-secret'},{status:401});
r=await call('/api/avatar/start?image='+ch.image,{raw:wav(4),type:'audio/wav'});const body=await r.text();
assert.equal(r.status,502);assert.match(body,/AVATAR_KEY_INVALID/);assert.ok(!body.includes('ws-secret'));
// The rejected submit is listed as failed, not lost.
const after=await (await call('/api/avatar/list')).json();assert.equal(after.jobs[0].status,'failed');assert.equal(after.jobs[0].error,'AVATAR_KEY_INVALID');
assert.equal([...env.BUCKET.m.keys()].filter(k=>k.startsWith('public-audio/')).length,0);
globalThis.fetch=realFetch;
// The paid submit worked but the task could not be saved (3 tries): the owner gets the task id, not a "try again".
const realPut=env.BUCKET.put.bind(env.BUCKET);let jobWrites=0;
env.BUCKET.put=async(k,...a)=>{if(k.startsWith('avatar-jobs/')&&++jobWrites>1)throw new Error('R2 down');return realPut(k,...a)};
const errLog=console.error;let logged=null;console.error=(tag,info)=>{if(tag==='AVATAR_TASK_UNSAVED')logged=info};
r=await call('/api/avatar/start?image='+ch.image,{raw:wav(4),type:'audio/wav'});const saveBody=await r.json();
env.BUCKET.put=realPut;console.error=errLog;
assert.equal(r.status,502);assert.equal(saveBody.error,'AVATAR_SAVE_FAILED');assert.match(saveBody.detail,/task123/);
assert.equal(jobWrites,4);assert.equal(JSON.parse(logged).task,'task123');

// Hourly cleanup deletes only expired voices, without any app request.
const {deleteExpiredVoices}=await import('../cloudflare/entry.js');
await env.BUCKET.put('public-audio/old.wav',wav(1),{customMetadata:{expires:String(Date.now()-1)}});
await env.BUCKET.put('public-audio/new.wav',wav(1),{customMetadata:{expires:String(Date.now()+60000)}});
assert.equal(await deleteExpiredVoices(env),1);assert.ok(!env.BUCKET.m.has('public-audio/old.wav')&&env.BUCKET.m.has('public-audio/new.wav'));
// The cron trigger itself (no app request) walks every page of the listing.
const worker=(await import('../cloudflare/entry.js')).default;
for(let i=0;i<7;i++)await env.BUCKET.put('public-audio/exp'+i+'.wav',wav(1),{customMetadata:{expires:String(Date.now()-1)}});
await env.BUCKET.put('public-audio/live2.wav',wav(1),{customMetadata:{expires:String(Date.now()+60000)}});
env.BUCKET.pageSize=2;const waits=[];await worker.scheduled({cron:'17 * * * *'},env,{waitUntil:p=>waits.push(p)});await Promise.all(waits);env.BUCKET.pageSize=0;
assert.equal(waits.length,1);
const left=[...env.BUCKET.m.keys()];assert.ok(!left.some(k=>k.startsWith('public-audio/exp'))&&left.includes('public-audio/live2.wav')&&left.includes('public-audio/new.wav'));

// Page script parses.
const html=readFileSync('avatar.html','utf8');new vm.Script(html.match(/<script>([\s\S]*)<\/script>/)[1]);
console.log('PASS avatar videos: guards, character, script, price, WaveSpeedAI submit/poll/fail, public voice URL cleanup, no key leaks, page syntax');
