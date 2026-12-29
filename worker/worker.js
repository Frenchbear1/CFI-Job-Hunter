// Job watcher for CFI Job Hunter. Checks job boards on a timer, stores what it finds in D1 and sends push alerts.
const APP='https://frenchbear1.github.io',HOME=APP+'/CFI-Job-Hunter/';
const enc=new TextEncoder(),b64=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
const sha=async s=>b64(await crypto.subtle.digest('SHA-256',enc.encode(s)));
const cors={'Access-Control-Allow-Origin':APP,'Access-Control-Allow-Headers':'X-Key,Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS','Access-Control-Max-Age':'86400','Cache-Control':'no-store'};
const J=(d,s=200)=>new Response(JSON.stringify(d),{status:s,headers:{...cors,'Content-Type':'application/json'}});
const UA={'User-Agent':'Mozilla/5.0 (compatible; CFI-Job-Hunter; +'+HOME+')','Accept-Language':'en-US'};
const ROLE=/\b(flight|ground|simulator|cfi{1,2}|mei)\b.{0,24}\binstructor|\binstructor pilot|\bcfi{1,2}\b/i;

async function workday(b){
  const u=new URL(b.url),p=u.pathname.split('/').filter(Boolean),site=/^[a-z]{2}-[A-Z]{2}$/.test(p[0])?p[1]:p[0],tenant=u.hostname.split('.')[0];
  const r=await fetch(`${u.origin}/wday/cxs/${tenant}/${site}/jobs`,{method:'POST',headers:{...UA,'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({appliedFacets:{},limit:20,offset:0,searchText:'flight instructor'}),signal:AbortSignal.timeout(15000)});
  if(!r.ok)throw Error('HTTP '+r.status);
  const d=await r.json();
  return{total:d.total,jobs:(d.jobPostings||[]).filter(j=>ROLE.test(j.title||'')).map(j=>({title:j.title,place:j.locationsText||b.place,url:`${u.origin}/${site}${j.externalPath}`,note:j.postedOn||''}))};
}
async function page(b){
  const r=await fetch(b.url,{headers:UA,redirect:'follow',signal:AbortSignal.timeout(15000)});
  if(!r.ok)throw Error('HTTP '+r.status);
  const t=(await r.text()).slice(0,350000).replace(/<(script|style|svg|noscript)\b[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]+>/g,'\n').replace(/&nbsp;|&#160;/g,' ').replace(/&amp;/g,'&').replace(/&[#\w]+;/g,"'");
  const s=new Set();
  for(const l of t.split('\n')){const x=l.replace(/\s+/g,' ').trim();if(x.length>2&&x.length<400&&ROLE.test(x))s.add(x.slice(0,160))}
  return[...s].slice(0,60);
}
async function check(env,n){
  const db=env.DB,now=Date.now(),q=await db.prepare("SELECT * FROM boards WHERE type='workday' AND checked<? UNION ALL SELECT * FROM (SELECT * FROM boards WHERE type='page' ORDER BY checked LIMIT ?)").bind(now-9e5,n).all();
  // Mark first, so one bad page can never block the queue.
  if(q.results.length)await db.batch(q.results.map(b=>db.prepare('UPDATE boards SET checked=? WHERE id=?').bind(now,b.id)));
  for(const b of q.results){
    try{
      if(b.type=='workday'){
        const{jobs}=await workday(b),ids=[];
        for(const j of jobs){const id=await sha(j.url);ids.push(id);await db.prepare("INSERT INTO jobs(id,title,school,place,url,note,source,cfii,found,pushed,gone) VALUES(?,?,?,?,?,?,?,'',?,0,NULL) ON CONFLICT(id) DO UPDATE SET gone=NULL").bind(id,j.title,b.name,j.place,j.url,j.note,'board:'+b.id,now).run()}
        await db.prepare(`UPDATE jobs SET gone=? WHERE source=? AND gone IS NULL${ids.length?` AND id NOT IN (${ids.map(()=>'?').join()})`:''}`).bind(now,'board:'+b.id,...ids).run();
      }else{
        const s=await page(b),first=b.seen==null,old=new Set(first?[]:JSON.parse(b.seen)),add=s.filter(x=>!old.has(x));
        if(!first&&add.length)await db.prepare("INSERT OR IGNORE INTO jobs(id,title,school,place,url,note,source,cfii,found,pushed,gone) VALUES(?,?,?,?,?,?,?,'',?,0,NULL)").bind(await sha(b.url+add.join()),'New instructor wording on their page',b.name,b.place,b.url,add.slice(0,3).join(' / ').slice(0,300),'board:'+b.id,now).run();
        if(first||add.length)await db.prepare('UPDATE boards SET seen=? WHERE id=?').bind(JSON.stringify([...add,...old].slice(0,200)),b.id).run();
      }
      await db.prepare('UPDATE boards SET ok=?,err=NULL WHERE id=?').bind(now,b.id).run();
    }catch(e){await db.prepare('UPDATE boards SET err=? WHERE id=?').bind(String(e.message||e).slice(0,120),b.id).run()}
  }
  return q.results.length;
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
export default{
  async scheduled(e,env){if(new Date(e.scheduledTime).getUTCMinutes()<15)await seed(env).catch(()=>{});await check(env,3);await notify(env)},
  async fetch(q,env){
    const u=new URL(q.url),p=u.pathname,db=env.DB;
    if(q.method=='OPTIONS')return new Response(null,{status:204,headers:cors});
    if(p=='/')return Response.redirect(HOME,302);
    try{
      if(p=='/api/jobs'&&q.method=='GET'){
        const[j,b,s]=await db.batch([db.prepare('SELECT id,title,school,place,url,note,found,pushed,gone FROM jobs ORDER BY found DESC LIMIT 200'),db.prepare('SELECT name,url,place,checked,err FROM boards ORDER BY id'),db.prepare('SELECT max(created) c FROM subs')]);
        return J({jobs:j.results,boards:b.results,last:Math.max(0,...b.results.map(x=>x.checked)),hello:s.results[0]?.c>Date.now()-120000});
      }
      if(p=='/api/vapid')return J({key:env.VAPID_PUBLIC});
      if(p=='/api/check'&&q.method=='POST'){
        if(!(await db.prepare('SELECT 1 FROM boards LIMIT 1').first()))await seed(env);
        const{m}=await db.prepare('SELECT max(checked) m FROM boards').first();
        const n=Date.now()-m>12e4?await check(env,3):0;await notify(env);return J({checked:n});
      }
      if((p=='/api/sub'||p=='/api/unsub')&&q.method=='POST'){
        const{endpoint:x}=await q.json(),e=new URL(x);if(e.protocol!='https:'||!PUSH.test(e.hostname)||x.length>1000)return J({error:'bad endpoint'},400);
        if(p=='/api/unsub'){await db.prepare('DELETE FROM subs WHERE endpoint=?').bind(x).run();return J({ok:1})}
        const{n}=await db.prepare('SELECT count(*) n FROM subs').first();if(n>=25)return J({error:'full'},429);
        await db.prepare('INSERT OR REPLACE INTO subs(endpoint,created) VALUES(?,?)').bind(x,Date.now()).run();
        return J({ok:1,push:await send(env,x)});
      }
      if(p=='/api/sync'){
        const k=q.headers.get('X-Key')||'';if(!/^[\w-]{24,64}$/.test(k))return J({error:'no key'},401);
        const id=await sha(k);
        if(q.method=='GET'){const r=await db.prepare('SELECT data FROM sync WHERE id=?').bind(id).first();return J(r?JSON.parse(r.data):{})}
        if(q.method=='PUT'){const t=await q.text();if(t.length>300000)return J({error:'too big'},413);JSON.parse(t);
          const r=await db.prepare('INSERT INTO sync(id,data,at) SELECT ?1,?2,?3 WHERE (SELECT count(*) FROM sync)<50 OR EXISTS(SELECT 1 FROM sync WHERE id=?1) ON CONFLICT(id) DO UPDATE SET data=?2,at=?3').bind(id,t,Date.now()).run();
          return r.meta.changes?J({ok:1}):J({error:'full'},429)}
      }
      return J({error:'not found'},404);
    }catch(e){return J({error:'server error'},500)}
  }
};
