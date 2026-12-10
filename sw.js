const CACHE_NAME="ai-trade-darshan-v2";
const FILES=["./","./index.html","./styles.css","./script.js","./manifest.json"];
self.addEventListener("install",e=>{e.waitUntil(caches.open(CACHE_NAME).then(c=>c.addAll(FILES)));self.skipWaiting();});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==CACHE_NAME).map(k=>caches.delete(k)))));self.clients.claim();});
self.addEventListener("fetch",e=>{if(e.request.method!=="GET")return;e.respondWith(caches.match(e.request).then(hit=>hit||fetch(e.request).then(response=>{const copy=response.clone();caches.open(CACHE_NAME).then(c=>c.put(e.request,copy));return response;}).catch(()=>caches.match("./index.html"))));});
