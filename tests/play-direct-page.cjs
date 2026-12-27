'use strict';
const path=require('node:path');

// Both loopback labs run the real renderer code with the same allowlist and
// no outgoing web requests. Do not serve arbitrary files from the checkout.
module.exports=async function openDirectPage(page,recovery=false){
  const sources=new Set(['/play-direct.mjs','/game-path.mjs','/play-wire.mjs','/media-relay-route.mjs','/video-stats.mjs',
    '/link-quality.mjs','/game-latency.mjs','/cpu-adaptation.mjs']);
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!=='https://direct.test')return route.abort();
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><title>QA</title>'});
    if(recovery&&url.pathname==='/recovery.mjs')return route.fulfill({contentType:'text/javascript',
      path:path.join(__dirname,'play-direct-recovery.mjs')});
    if(!sources.has(url.pathname))return route.abort();
    return route.fulfill({contentType:'text/javascript',path:path.join(__dirname,'../src/renderer',url.pathname)});
  });
  await page.goto('https://direct.test/');
};
