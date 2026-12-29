// Job watcher for CFI Job Hunter. Checks job boards on a timer, stores what it finds in D1 and sends push alerts.
const APP='https://frenchbear1.github.io',HOME=APP+'/CFI-Job-Hunter/';
const enc=new TextEncoder(),b64=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
const sha=async s=>b64(await crypto.subtle.digest('SHA-256',enc.encode(s)));
const cors={'Access-Control-Allow-Origin':APP,'Access-Control-Allow-Headers':'Authorization,Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS','Access-Control-Max-Age':'86400','Cache-Control':'no-store'};
const J=(d,s=200)=>new Response(JSON.stringify(d),{status:s,headers:{...cors,'Content-Type':'application/json'}});
const UA={'User-Agent':'Mozilla/5.0 (compatible; CFI-Job-Hunter; +'+HOME+')','Accept-Language':'en-US'};
const ROLE=/\b(flight|ground|simulator|cfi{1,2}|mei)\b.{0,24}\binstructor|\binstructor pilot|\bcfi{1,2}\b/i;

async function page(b){
  const r=await fetch(b.url,{headers:UA,redirect:'follow',signal:AbortSignal.timeout(15000)});
  if(!r.ok)throw Error('HTTP '+r.status);
  const t=(await r.text()).slice(0,350000).replace(/<(script|style|svg|noscript)\b[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]+>/g,'\n').replace(/&nbsp;|&#160;/g,' ').replace(/&amp;/g,'&').replace(/&[#\w]+;/g,"'");
  const s=new Set();
  for(const l of t.split('\n')){const x=l.replace(/\s+/g,' ').trim();if(x.length>2&&x.length<400&&ROLE.test(x))s.add(x.slice(0,160))}
  return[...s].slice(0,60);
}
const CFG={every:240,runs:'both',depth:'normal',states:''},EVERY=[-1,0,15,30,60,120,240,360,720,1440];
const cfg=async env=>{const r=await env.DB.prepare("SELECT v FROM settings WHERE k='cfg'").first();return{...CFG,...(r?JSON.parse(r.v):{})}};
// Reads one careers page. The first read is the baseline; later reads record any new instructor wording.
async function checkOne(env,b){
  const db=env.DB,now=Date.now();
  await db.prepare('UPDATE boards SET checked=? WHERE id=?').bind(now,b.id).run(); // first, so one bad page can never block the queue
  try{
    const s=await page(b),first=b.seen==null,old=new Set(first?[]:JSON.parse(b.seen)),add=s.filter(x=>!old.has(x));
    if(!first&&add.length)await db.prepare("INSERT OR IGNORE INTO jobs(id,title,school,place,url,note,source,cfii,found,pushed,gone) VALUES(?,?,?,?,?,?,?,'',?,0,NULL)").bind(await sha(b.url+add.join()),'New instructor wording on their page',b.name,b.place,b.url,add.slice(0,3).join(' / ').slice(0,300),'board:'+b.id,now).run();
    if(first||add.length)await db.prepare('UPDATE boards SET seen=? WHERE id=?').bind(JSON.stringify([...add,...old].slice(0,200)),b.id).run();
    await db.prepare('UPDATE boards SET ok=?,err=NULL WHERE id=?').bind(now,b.id).run();return{added:first?0:add.length};
  }catch(e){const err=String(e.message||e).slice(0,120);await db.prepare('UPDATE boards SET err=? WHERE id=?').bind(err,b.id).run();return{err}}
}
// Sites that turned the watcher away (403 or 429) are left alone for at least 12 hours.
const WAIT="max(coalesce(every,?1),CASE WHEN err IN('HTTP 429','HTTP 403') THEN 720 ELSE 0 END)*60000";
async function check(env){
  const{every}=await cfg(env),q=await env.DB.prepare(`SELECT * FROM boards WHERE type='page' AND coalesce(every,?1)>0 AND checked+${WAIT}<=?2 ORDER BY checked+${WAIT} LIMIT 3`).bind(every,Date.now()+6e4).all();
  for(const b of q.results)await checkOne(env,b);
}
async function send(env,endpoint){
  const k=JSON.parse(env.VAPID),key=await crypto.subtle.importKey('jwk',k,{name:'ECDSA',namedCurve:'P-256'},false,['sign']);
  const h=b64(enc.encode('{"typ":"JWT","alg":"ES256"}'))+'.'+b64(enc.encode(JSON.stringify({aud:new URL(endpoint).origin,exp:Math.floor(Date.now()/1000)+43200,sub:HOME})));
  const sig=b64(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},key,enc.encode(h)));
  const r=await fetch(endpoint,{method:'POST',headers:{TTL:'86400',Urgency:'high',Authorization:`vapid t=${h}.${sig}, k=${env.VAPID_PUBLIC}`}});
  if(r.status==404||r.status==410)await env.DB.prepare('DELETE FROM subs WHERE endpoint=?').bind(endpoint).run();
  return r.status;
}
async function notify(env){
  const{results:j}=await env.DB.prepare('SELECT id FROM jobs WHERE pushed=0 AND gone IS NULL LIMIT 50').all();if(!j.length)return;
  const{results:s}=await env.DB.prepare('SELECT endpoint FROM subs LIMIT 25').all();if(!s.length)return;
  await env.DB.batch(j.map(x=>env.DB.prepare('UPDATE jobs SET pushed=? WHERE id=?').bind(Date.now(),x.id)));
  await Promise.all(s.map(x=>send(env,x.endpoint).catch(()=>0)));
}
const PUSH=/(^|\.)(push\.apple\.com|googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
// worker/boards.json in the repository is the starting list. New entries there are picked up within the hour.
async function seed(env){
  const r=await fetch('https://raw.githubusercontent.com/Frenchbear1/CFI-Job-Hunter/main/worker/boards.json',{headers:UA});if(!r.ok)return;
  await env.DB.batch((await r.json()).map(b=>env.DB.prepare('INSERT OR IGNORE INTO boards(name,type,url,place) VALUES(?,?,?,?)').bind(b.name,b.type,b.url,b.place)));
}
const token=()=>b64(crypto.getRandomValues(new Uint8Array(32)));
async function authed(q,env){
  const k=(q.headers.get('Authorization')||'').replace(/^Bearer /,'');if(k.length<40)return null;
  const id=await sha(k),r=await env.DB.prepare('SELECT id FROM sessions WHERE id=? AND created>?').bind(id,Date.now()-180*864e5).first();return r?id:null;
}
async function open(env){const k=token();await env.DB.prepare('INSERT INTO sessions(id,created) VALUES(?,?)').bind(await sha(k),Date.now()).run();return k}
// The browser stretches the password before sending it, so "pass" is already a 256-bit value.
const okPass=p=>typeof p=='string'&&/^[\w-]{43}$/.test(p);
async function setPass(env,p){const salt=token();await env.DB.prepare("INSERT OR REPLACE INTO settings(k,v) VALUES('pw',?)").bind(JSON.stringify({salt,hash:await sha(salt+p)})).run()}
const site=x=>{try{const u=new URL(x);return u.protocol=='https:'&&u.hostname.includes('.')&&x.length<500?u:null}catch{return null}};
export default{
  async scheduled(e,env){if(new Date(e.scheduledTime).getUTCMinutes()<5)await seed(env).catch(()=>{});await check(env);await notify(env)},
  async fetch(q,env){
    const u=new URL(q.url),p=u.pathname,db=env.DB,at=q.method+' '+p;
    if(q.method=='OPTIONS')return new Response(null,{status:204,headers:cors});
    if(p=='/')return Response.redirect(HOME,302);
    try{
      // Open to everyone, read only
      if(at=='GET /api/jobs'){
        const[j,b,s]=await db.batch([db.prepare('SELECT id,title,school,place,url,note,found,pushed,gone FROM jobs ORDER BY found DESC LIMIT 200'),db.prepare('SELECT name,url,place,checked,err FROM boards WHERE coalesce(every,1)>0 ORDER BY id'),db.prepare('SELECT max(created) c FROM subs')]);
        return J({jobs:j.results,boards:b.results,last:Math.max(0,...b.results.map(x=>x.checked)),hello:s.results[0]?.c>Date.now()-120000});
      }
      const body=q.method=='GET'?{}:await q.text().then(x=>{if(x.length>300000)throw 413;return x?JSON.parse(x):{}});
      if(at=='POST /api/login'||at=='POST /api/setup'){
        const ip=await sha(q.headers.get('CF-Connecting-IP')||''),now=Date.now();
        const{a,b}=await db.prepare('SELECT coalesce(sum(ip=?1),0) a,count(*) b FROM fails WHERE at>?2').bind(ip,now-9e5).first();
        if(a>=8||b>=60)return J({error:'wait'},429);
        let ok=okPass(body.pass);
        if(ok&&p=='/api/setup'){
          // One-time code: deleting it is the check, so it can only ever work once.
          ok=!!await db.prepare("DELETE FROM settings WHERE k='setup' AND json_extract(v,'$.hash')=? AND json_extract(v,'$.exp')>? RETURNING k").bind(await sha(String(body.code||'')),now).first();
          if(ok){await setPass(env,body.pass);await db.prepare('DELETE FROM sessions').run()}
        }else if(ok){const r=await db.prepare("SELECT v FROM settings WHERE k='pw'").first(),w=r&&JSON.parse(r.v);ok=!!w&&await sha(w.salt+body.pass)==w.hash}
        if(!ok){await db.batch([db.prepare('INSERT INTO fails(ip,at) VALUES(?,?)').bind(ip,now),db.prepare('DELETE FROM fails WHERE at<?').bind(now-864e5)]);return J({error:'no'},403)}
        return J({token:await open(env)});
      }
      // Everything below belongs to the signed-in owner
      const me=await authed(q,env);if(!me)return J({error:'sign in'},401);
      if(at=='POST /api/logout'){await db.prepare(body.all?'DELETE FROM sessions WHERE id<>?':'DELETE FROM sessions WHERE id=?').bind(me).run();return J({ok:1})}
      if(at=='GET /api/settings'){const b=await db.prepare('SELECT id,name,url,place,type,every,checked,err FROM boards WHERE coalesce(every,1)>=0 ORDER BY name').all();return J({cfg:await cfg(env),boards:b.results})}
      if(at=='PUT /api/settings'){
        const c=await cfg(env);
        if(EVERY.includes(body.every)&&body.every>=0)c.every=body.every;
        if(['both','morning','off'].includes(body.runs))c.runs=body.runs;
        if(['quick','normal','deep'].includes(body.depth))c.depth=body.depth;
        if(typeof body.states=='string')c.states=[...new Set(body.states.toUpperCase().match(/\b[A-Z]{2}\b/g)||[])].slice(0,15).join(', ');
        await db.prepare("INSERT OR REPLACE INTO settings(k,v) VALUES('cfg',?)").bind(JSON.stringify(c)).run();return J({cfg:c});
      }
      if(at=='PUT /api/board'){
        if(body.every!==null&&!EVERY.includes(body.every))return J({error:'bad time'},400);
        await db.prepare('UPDATE boards SET every=? WHERE id=?').bind(body.every,+body.id).run();return J({ok:1});
      }
      if(at=='POST /api/board'){
        const x=site(body.url),n=String(body.name||'').trim().slice(0,80);if(!x)return J({error:'bad link'},400);
        const{c}=await db.prepare('SELECT count(*) c FROM boards').first();if(c>=400)return J({error:'full'},400);
        await db.prepare("INSERT INTO boards(name,type,url,place) VALUES(?,?,?,'') ON CONFLICT(url) DO UPDATE SET every=NULL,name=excluded.name").bind(n||x.hostname.replace('www.',''),/myworkdayjobs\.com$/.test(x.hostname)?'browser':'page',x.href).run();return J({ok:1});
      }
      if(at=='POST /api/check'){
        const b=await db.prepare("SELECT * FROM boards WHERE id=? AND type='page'").bind(+body.id).first();if(!b)return J({error:'no site'},404);
        const gap=Date.now()-b.checked;if(gap<12e4)return J({skip:'recent'});
        if(/HTTP 4(29|03)/.test(b.err||'')&&gap<432e5)return J({skip:'blocked'});
        return J(await checkOne(env,b));
      }
      if(at=='GET /api/vapid')return J({key:env.VAPID_PUBLIC});
      if(at=='POST /api/sub'||at=='POST /api/unsub'){
        const x=String(body.endpoint||''),e=site(x+'')||(x.length<1000?new URL(x):null);if(!e||e.protocol!='https:'||!PUSH.test(e.hostname))return J({error:'bad endpoint'},400);
        if(p=='/api/unsub'){await db.prepare('DELETE FROM subs WHERE endpoint=?').bind(x).run();return J({ok:1})}
        await db.batch([db.prepare('INSERT OR REPLACE INTO subs(endpoint,created) VALUES(?,?)').bind(x,Date.now()),db.prepare('DELETE FROM subs WHERE endpoint NOT IN (SELECT endpoint FROM subs ORDER BY created DESC LIMIT 25)')]);
        return J({ok:1,push:await send(env,x)});
      }
      if(at=='GET /api/sync'){const r=await db.prepare("SELECT data FROM sync WHERE id='owner'").first();return J(r?JSON.parse(r.data):{})}
      if(at=='PUT /api/sync'){await db.prepare("INSERT OR REPLACE INTO sync(id,data,at) VALUES('owner',?,?)").bind(JSON.stringify(body),Date.now()).run();return J({ok:1})}
      return J({error:'not found'},404);
    }catch(e){return e===413?J({error:'too big'},413):J({error:'server error'},500)}
  }
};
