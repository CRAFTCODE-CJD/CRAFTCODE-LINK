'use strict';
const DAY=86400000;
const durations={hour:3600000,eightHours:28800000,day:DAY};
const validId=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
function activeMute(value,now=Date.now()){
  return value==='forever'||(Number.isSafeInteger(value)&&value>now&&value<=now+DAY)?value:0;
}
function readChatMutes(friends,saved,now=Date.now()){
  const result={};
  if(!saved||typeof saved!=='object'||Array.isArray(saved))return result;
  for(const friend of friends){
    if(friend.state!=='friend'||!validId(friend.id)||!Object.hasOwn(saved,friend.id))continue;
    const value=activeMute(saved[friend.id],now);
    if(value)result[friend.id]=value;
  }
  return result;
}
function muteValue(mode,now=Date.now()){
  if(mode==='off')return 0;
  if(mode==='forever')return 'forever';
  return typeof mode==='string'&&Object.hasOwn(durations,mode)?now+durations[mode]:undefined;
}
module.exports={activeMute,readChatMutes,muteValue};
