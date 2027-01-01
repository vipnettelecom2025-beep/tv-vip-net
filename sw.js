const CACHE = 'tvvipnet-v3';
self.addEventListener('install', function(e){ self.skipWaiting(); });
self.addEventListener('activate', function(e){
  e.waitUntil(caches.keys().then(function(ks){
    return Promise.all(ks.filter(function(k){ return k !== CACHE; }).map(function(k){ return caches.delete(k); }));
  }).then(function(){ return self.clients.claim(); }));
});
self.addEventListener('fetch', function(e){
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // canais e filmes passam direto, sem cache
  if (/\.(jpg|jpeg|png)$/i.test(url.pathname)) {
    e.respondWith(caches.open(CACHE).then(function(c){
      return c.match(req).then(function(hit){
        if (hit) return hit;
        return fetch(req).then(function(resp){
          if (resp.ok) c.put(req, resp.clone());
          return resp;
        });
      });
    }));
    return;
  }
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then(function(resp){
      var copia = resp.clone();
      caches.open(CACHE).then(function(c){ c.put('/index.html', copia); });
      return resp;
    }).catch(function(){ return caches.match('/index.html'); }));
  }
});
