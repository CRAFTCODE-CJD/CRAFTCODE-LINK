import {readRelay} from './relay-settings.mjs';

// Reusing this local policy for isolated route checks prevents stale or
// provider-supplied STUN destinations from being used after settings change.
export const peerStunServers=({publicStun,proxyOnly})=>publicStun&&!proxyOnly?[{urls:'stun:stun.cloudflare.com:3478'}]:[];

// These are short-lived credentials supplied by the authenticated LINK service.
// Keep them in the media session only; never persist or include them in diagnostics.
export async function peerIceServices({usePeerIce, publicStun, proxyOnly, customRelay,
  owner, request, current=()=>true, timeoutMs=3000}) {
  if(!usePeerIce || !current())return [];
  const servers=[...peerStunServers({publicStun,proxyOnly}),
    ...(customRelay?[customRelay]:[])];
  if(!owner || proxyOnly || typeof request!=='function')return servers;
  let timer;
  try {
    const offered=await Promise.race([
      Promise.resolve().then(()=>request({op:'relay-ice',owner})),
      new Promise(resolve=>{timer=setTimeout(()=>resolve([]),timeoutMs);})
    ]);
    if(!current())return [];
    if(!Array.isArray(offered) || offered.length>8)return servers;
    for(const server of offered){
      if(!server || typeof server.username!=='string' || typeof server.credential!=='string')continue;
      const urls=Array.isArray(server.urls)?server.urls:[server.urls];
      if(urls.length>8)continue;
      for(const url of urls){
        if(typeof url!=='string' || url.length>512)continue;
        try {
          const relay=readRelay(url,server.username,server.credential);
          if(!servers.some(s=>s.urls===relay.urls))servers.push(relay);
        }catch{} // A malformed provider response must not disable a working direct call.
      }
    }
  }catch{}finally{clearTimeout(timer);}
  return current()?servers:[];
}
