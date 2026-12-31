const C='cfi-11',API='https://cfi-job-hunter.frenchbear1.workers.dev/api/';
const FILES=['./','manifest.webmanifest','icon-180.png','icon-192.png','schools.json','housing.json','extras.json','calls.json','geo.json','zips.csv'];
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(FILES)).catch(()=>{}))});
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(n=>n!=C).map(n=>caches.delete(n)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);
  if(e.request.method!='GET'||u.origin!=location.origin||u.pathname.endsWith('version.json'))return;
  // Network first, so a new version shows on the next open. The saved copy is for offline use.
  e.respondWith(fetch(e.request,e.request.mode=='navigate'?{cache:'no-cache'}:{}).then(r=>{if(r.ok){const c=r.clone();e.waitUntil(caches.open(C).then(k=>k.put(e.request.mode=='navigate'?'./':e.request,c)))}return r}).catch(()=>caches.match(e.request.mode=='navigate'?'./':e.request).then(r=>r||Response.error())));
});
self.addEventListener('push',e=>e.waitUntil((async()=>{
  let title='New CFI job update',body='Open the app to see what changed.',tag='cfi';
  try{const d=await(await fetch(API+'jobs',{cache:'no-store'})).json(),n=d.jobs.filter(j=>j.pushed>Date.now()-9e5);
    if(n.length){title=n.length==1?n[0].school:n.length+' new instructor job updates';body=n.length==1?[n[0].title,n[0].place].filter(Boolean).join(', '):n.slice(0,3).map(j=>j.school).join(', ');tag=n[0].id}
    else if(d.hello)body='Alerts are on for this device.',title='CFI Job Hunter'}catch{}
  await self.registration.showNotification(title,{body,tag,icon:'icon-192.png',badge:'icon-192.png'});
})()));
self.addEventListener('notificationclick',e=>{e.notification.close();e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(w=>w[0]?w[0].focus().then(c=>c.navigate('./#jobs')).catch(()=>{}):clients.openWindow('./#jobs')))});
