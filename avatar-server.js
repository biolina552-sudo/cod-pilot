// Talking-character videos (/api/avatar/*): a photo + a Darija voice become a video
// with InfiniteTalk on WaveSpeedAI (paid per second, so owner-only like voices).
// WaveSpeedAI fetches its inputs by URL, so the photo and the voice are served for
// a short time by the public shop worker under random names, then deleted.
const AV_API='https://api.wavespeed.ai/api/v3';
const AV_MAX_SECONDS=60,AV_AUDIO_LIMIT=8*1024*1024;
// Public voices stop being served after this, even if nobody polls the job again.
const AV_AUDIO_TTL=2*60*60*1000;
const AV_RATE={'480p':0.03,'720p':0.06};// USD per second of audio, 3 s minimum
const AV_ID_RE=/^\d{13}-[a-f0-9]{8}$/,AV_AUDIO_RE=/^[a-f0-9]{24}\.wav$/;
const AV_PROMPT='A real person talking naturally to the camera, like a smartphone UGC video ad. Natural head movement, blinking, subtle hand gestures, realistic skin, steady camera, same person and clothes throughout.';
const AV_CHARACTERS=[
  'a friendly Moroccan woman around 30 wearing a soft beige hijab',
  'a young Moroccan woman around 25 with long dark wavy hair',
  'a young Moroccan man around 28 with short black hair and a trimmed beard, casual t-shirt',
  'a trustworthy Moroccan man around 50 with short grey hair and a grey beard, simple shirt'];
const AV_STYLES={hype:'energetic and excited, like a TikTok ad',calm:'calm and trustworthy, like a friend giving advice',testimonial:'a real customer giving an honest testimonial'};

// Duration of a PCM WAV from its header: data size / byte rate.
function avWavSeconds(b){
  if(b.length<44||String.fromCharCode(...b.slice(0,4))!=='RIFF'||String.fromCharCode(...b.slice(8,12))!=='WAVE')return null;
  const v=new DataView(b.buffer,b.byteOffset,b.byteLength);let o=12,rate=0,data=0;
  while(o+8<=b.length){const id=String.fromCharCode(...b.slice(o,o+4)),n=v.getUint32(o+4,true);
    if(id==='fmt '&&o+20<=b.length)rate=v.getUint32(o+16,true);
    if(id==='data'){data=Math.min(n,b.length-o-8);break}
    o+=8+n+(n&1)}
  return rate>0&&data>0?data/rate:null;
}
const avCost=(seconds,res)=>Math.round(Math.max(3,seconds)*AV_RATE[res]*100)/100;
// Reads at most `limit` bytes even without Content-Length; null if larger.
async function avRead(request,limit){
  if(Number(request.headers.get('content-length')||0)>limit)return null;
  if(!request.body)return new Uint8Array();
  const reader=request.body.getReader(),chunks=[];let size=0;
  for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>limit){await reader.cancel();return null}chunks.push(value)}
  const out=new Uint8Array(size);let at=0;for(const c of chunks){out.set(c,at);at+=c.length}
  return out;
}
const avData=d=>d&&typeof d==='object'&&d.data&&typeof d.data==='object'?d.data:d;

async function avCall(env,path,body){
  const r=await fetch(AV_API+path,{method:body?'POST':'GET',headers:{authorization:'Bearer '+env.WAVESPEED_API_KEY.trim(),...(body?{'content-type':'application/json'}:{})},body:body&&JSON.stringify(body),redirect:'manual',signal:AbortSignal.timeout(60000)});
  let d={};try{d=await r.json()}catch{}
  if(!r.ok||(d.code&&d.code!==200)){
    const msg=String(d.message||d.error||avData(d)?.error||'').split(env.WAVESPEED_API_KEY.trim()).join('[REDACTED]').replace(/\s+/g,' ').slice(0,200);
    console.error('AVATAR_API',r.status,msg);
    throw Object.assign(Error('wavespeed'),{code:[401,403].includes(r.status)?'AVATAR_KEY_INVALID':r.status===402||/balance|credit|insufficient|top.?up/i.test(msg)?'AVATAR_NO_CREDIT':r.status===429?'AVATAR_BUSY':'AVATAR_FAILED',detail:'wavespeed '+r.status+': '+msg});
  }
  return avData(d)||{};
}

async function handleAvatar(request,env,user,u){
  if(!user)return json({success:false,error:'UNAUTHENTICATED'},401);
  const allowed=!!env.VOICE_OWNER_ID&&user===env.VOICE_OWNER_ID;
  const shop=(env.SHOP_ORIGIN||'').replace(/\/$/,'');
  const ready={video:!!env.WAVESPEED_API_KEY,voice:!!env.GEMINI_API_KEY,characters:!!env.AI,storage:!!env.BUCKET&&!!shop};
  if(u.pathname==='/api/avatar/status'&&request.method==='GET')return json({success:true,allowed,ready,shop,max_seconds:AV_MAX_SECONDS,rates:AV_RATE});
  if(!allowed)return json({success:false,error:'AVATAR_OWNER_ONLY'},403);
  if(!ready.storage)return json({success:false,error:'STORAGE_UNAVAILABLE'},503);
  if(request.method!=='GET'&&request.headers.get('origin')!==u.origin)return json({success:false,error:'FORBIDDEN'},403);
  const mine='avatar-jobs/'+encodeURIComponent(user)+'/';
  const body=async()=>{const raw=await avRead(request,8192);if(!raw)return null;try{return JSON.parse(new TextDecoder().decode(raw))}catch{return null}};
  const load=async id=>{if(!AV_ID_RE.test(id||''))return null;const o=await env.BUCKET.get(mine+id+'.json');return o?o.json():null};
  const save=job=>env.BUCKET.put(mine+job.id+'.json',JSON.stringify(job),{httpMetadata:{contentType:'application/json'}});
  const view=job=>({id:job.id,status:job.status,resolution:job.resolution,seconds:job.seconds,cost_usd:job.cost_usd,created_at:job.created_at,image:job.image,error:job.error||null,video:job.status==='done'?'/api/avatar/video?id='+job.id:null});
  try{
    if(u.pathname==='/api/avatar/list'&&request.method==='GET'){
      const l=await env.BUCKET.list({prefix:mine,limit:20});
      const jobs=[];for(const o of l.objects){const j=await (await env.BUCKET.get(o.key))?.json();if(!j)continue;
        // Voices of jobs nobody polled any more are deleted once they expire.
        if(j.audio&&Date.now()-Date.parse(j.created_at)>AV_AUDIO_TTL){await env.BUCKET.delete('public-audio/'+j.audio);delete j.audio;await save(j)}
        jobs.push(view(j))}
      return json({success:true,jobs});
    }
    if(u.pathname==='/api/avatar/video'&&request.method==='GET'){
      const job=await load(u.searchParams.get('id'));if(!job||job.status!=='done')return json({success:false,error:'NOT_FOUND'},404);
      const o=await env.BUCKET.get('avatar-videos/'+encodeURIComponent(user)+'/'+job.id+'.mp4');if(!o)return json({success:false,error:'NOT_FOUND'},404);
      return new Response(o.body,{headers:{'content-type':'video/mp4','cache-control':'private, max-age=3600','x-content-type-options':'nosniff','content-disposition':'inline; filename="cod-pilot-video-'+job.id+'.mp4"'}});
    }
    if(u.pathname==='/api/avatar/script'&&request.method==='POST'){
      if(!env.GEMINI_API_KEY)return json({success:false,error:'AI_NOT_CONFIGURED'},503);
      const b=await body();const product=typeof b?.product==='string'?b.product.trim().slice(0,400):'';
      if(!product)return json({success:false,error:'INVALID_REQUEST'},400);
      const style=AV_STYLES[b.style]||'warm and convincing';
      const prompt='Write a short Moroccan Darija (Arabic script) video ad script, spoken by one person to the camera, '+style+', for this product: "'+product.replace(/"/g,"'")+'". 45 to 70 words (about 20 to 30 seconds). Start with a hook about the customer\'s problem, show the result they get, mention the price and free delivery if given, end with a call to order with cash on delivery. Return only the spoken text: no titles, no emojis, no stage directions.';
      const parts=await lpGeminiFirst(env,LP_TEXT_MODELS,()=>[{contents:[{parts:[{text:prompt}]}]}],p=>p.some(x=>x.text?.trim()));
      return json({success:true,text:parts.map(p=>p.text||'').join('').trim().slice(0,900)});
    }
    if(u.pathname==='/api/avatar/character'&&request.method==='POST'){
      if(!env.AI)return json({success:false,error:'AI_NOT_CONFIGURED'},503);
      const b=await body();const who=AV_CHARACTERS[b?.preset];if(!who)return json({success:false,error:'INVALID_REQUEST'},400);
      // Vertical 9:16 frame, so the finished video is ready for TikTok and Reels.
      const form=new FormData();
      form.append('prompt','Photorealistic vertical smartphone selfie video frame of '+who+', sitting at home in a bright, tidy Moroccan living room, upper body and hands visible, looking straight at the camera, relaxed friendly expression, mouth closed, soft natural daylight, realistic skin texture, sharp focus, no text');
      form.append('width','720');form.append('height','1280');
      const req=new Response(form);let out;
      try{out=await env.AI.run(LP_CF_IMAGE_MODEL,{multipart:{body:req.body,contentType:req.headers.get('content-type')}})}
      catch(e){const msg=String(e?.message||e);console.error('AVATAR_CF',msg.slice(0,200));return json({success:false,error:/4006|daily free allocation|neurons/i.test(msg)?'CF_DAILY_LIMIT':'CF_FAILED'},502)}
      const bytes=out?.image?Uint8Array.from(atob(out.image),c=>c.charCodeAt(0)):null,type=bytes&&lpSniff(bytes);
      if(!type)return json({success:false,error:'CF_FAILED'},502);
      return json({success:true,image:await lpPutImage(env,user,bytes,type)});
    }
    if(u.pathname==='/api/avatar/start'&&request.method==='POST'){
      if(!env.WAVESPEED_API_KEY)return json({success:false,error:'AVATAR_NOT_CONFIGURED'},503);
      const image=u.searchParams.get('image')||'',res=u.searchParams.get('resolution')==='720p'?'720p':'480p';
      if(!LP_IMAGE_RE.test(image))return json({success:false,error:'INVALID_IMAGE'},400);
      const img=await env.BUCKET.get('public-images/'+image);
      if(!img||img.customMetadata?.owner!==user)return json({success:false,error:'INVALID_IMAGE'},400);
      const wav=await avRead(request,AV_AUDIO_LIMIT);
      if(!wav)return json({success:false,error:'AUDIO_TOO_LONG'},413);
      const seconds=avWavSeconds(wav);if(!seconds)return json({success:false,error:'INVALID_AUDIO'},400);
      if(seconds>AV_MAX_SECONDS)return json({success:false,error:'AUDIO_TOO_LONG'},413);
      const audio=lpHex(12)+'.wav';
      await env.BUCKET.put('public-audio/'+audio,wav,{httpMetadata:{contentType:'audio/wav'},customMetadata:{owner:user,expires:String(Date.now()+AV_AUDIO_TTL)}});
      const id=String(9999999999999-Date.now()).padStart(13,'0')+'-'+lpHex(4);
      const job={id,status:'submitting',resolution:res,seconds:Math.round(seconds*10)/10,cost_usd:avCost(seconds,res),image,audio,created_at:new Date().toISOString()};
      // The job is saved before the paid call, so it is listed even if a later step fails.
      await save(job);
      // Never retried automatically: each submit is billed.
      let task;
      try{task=await avCall(env,'/wavespeed-ai/infinitetalk',{image:shop+'/img/'+image,audio:shop+'/aud/'+audio,prompt:AV_PROMPT,resolution:res,seed:-1})}
      catch(e){await env.BUCKET.delete('public-audio/'+audio);delete job.audio;job.status='failed';job.error=e.code||'AVATAR_FAILED';await save(job);throw e}
      if(!task.id){await env.BUCKET.delete('public-audio/'+audio);delete job.audio;job.status='failed';job.error='AVATAR_FAILED';await save(job);return json({success:false,error:'AVATAR_FAILED'},502)}
      job.task=String(task.id);job.status='processing';
      // The provider task id is what lets the job be followed later, so retry this save a few times.
      for(let i=0;;i++){try{await save(job);break}catch(e){if(i>=2){
        // Storage is down: log the paid task so it can be found in the worker logs; never resubmit.
        console.error('AVATAR_TASK_UNSAVED',JSON.stringify({job:job.id,task:job.task,user}));
        return json({success:false,error:'AVATAR_SAVE_FAILED',detail:'task '+job.task},502)}
        await new Promise(r=>setTimeout(r,500*(i+1)))}}
      return json({success:true,job:view(job)});
    }
    if(u.pathname==='/api/avatar/job'&&request.method==='GET'){
      const job=await load(u.searchParams.get('id'));if(!job)return json({success:false,error:'NOT_FOUND'},404);
      // A submit that never got its task id back (the worker stopped mid-call) cannot be followed.
      if(job.status==='submitting'&&Date.now()-Date.parse(job.created_at)>10*60*1000){
        job.status='failed';job.error='SUBMIT_UNCONFIRMED';if(job.audio)await env.BUCKET.delete('public-audio/'+job.audio);delete job.audio;await save(job);
      }
      if(job.status==='processing'){
        if(!env.WAVESPEED_API_KEY)return json({success:false,error:'AVATAR_NOT_CONFIGURED'},503);
        const r=await avCall(env,'/predictions/'+encodeURIComponent(job.task)+'/result');
        const url=Array.isArray(r.outputs)?r.outputs[0]:null;
        if(r.status==='completed'&&typeof url==='string'&&/^https:\/\//.test(url)){
          const v=await fetch(url,{redirect:'follow',signal:AbortSignal.timeout(120000)});
          if(!v.ok)throw Object.assign(Error('download'),{code:'AVATAR_FAILED',detail:'video download '+v.status});
          await env.BUCKET.put('avatar-videos/'+encodeURIComponent(user)+'/'+job.id+'.mp4',await v.arrayBuffer(),{httpMetadata:{contentType:'video/mp4'}});
          job.status='done';
        }else if(['failed','cancelled','timeout','deleted'].includes(r.status)||(r.status==='completed'&&!url)){
          job.status='failed';job.error=String(r.error||r.status).slice(0,200);
        }
        if(job.status!=='processing'){if(job.audio)await env.BUCKET.delete('public-audio/'+job.audio);delete job.audio;job.finished_at=new Date().toISOString();await save(job)}
      }
      return json({success:true,job:view(job)});
    }
    return json({success:false,error:'NOT_FOUND'},404);
  }catch(e){
    if(!e.code)throw e;
    // detail is shown to the owner only (these routes are owner-only) so a failure can be diagnosed.
    return json({success:false,error:e.code,detail:e.detail||null},502);
  }
}
