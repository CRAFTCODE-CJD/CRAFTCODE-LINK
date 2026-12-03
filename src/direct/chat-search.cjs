'use strict';

// Search is evaluated over authenticated plaintext in bounded batches in memory.
// No searchable index, query, snippet or cursor is written to the profile.
const QUERY_LIMIT=256,SCAN_LIMIT=256,MATCH_LIMIT=24,SNIPPET_LIMIT=240;
const fold=text=>text.normalize('NFC').toLowerCase();
function searchQuery(value){
  if(typeof value!=='string'||value.length>QUERY_LIMIT||/[\x00-\x1f\x7f]/.test(value))return null;
  const query=fold(value.trim());
  return query||null;
}
function excerpt(text,index){
  let start=Math.max(0,index-48);
  let end=Math.min(text.length,start+SNIPPET_LIMIT);
  // Keep the substring within UTF-16 boundaries for emoji and other pairs.
  if(start>0&&/[\uDC00-\uDFFF]/.test(text[start]))start++;
  if(end<text.length&&/[\uDC00-\uDFFF]/.test(text[end]))end--;
  return (start?'…':'')+text.slice(start,end)+(end<text.length?'…':'');
}
function originalOffset(text,lowered,index){
  if(text.length===lowered.length)return index;
  // Some Unicode case conversions expand a code point. Convert the folded
  // offset back before taking the visible snippet.
  let folded=0,original=0;
  for(const character of text){
    folded+=character.toLowerCase().length;
    if(folded>index)return original;
    original+=character.length;
  }
  return original;
}
function matchingExcerpt(item,query){
  // File names are encrypted message metadata, not on-disk source paths.
  for(const candidate of [item.text,item.attachment?.name]){
    if(typeof candidate!=='string')continue;
    const text=candidate.normalize('NFC'),lowered=text.toLowerCase(),index=lowered.indexOf(query);
    if(index>=0)return excerpt(text,originalOffset(text,lowered,index));
  }
  return null;
}
module.exports={QUERY_LIMIT,SCAN_LIMIT,MATCH_LIMIT,searchQuery,matchingExcerpt};
