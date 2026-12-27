// All profiles stay inside this local Electron profile. No device ID, executable
// name or title of a host window travels in the input protocol.
export const layouts=Object.freeze({
  classic:[64,128,256,512],swap:[128,64,512,256],menu:[128,512,64,256]
});
export const actions=[4,8,16,32,64,128,256,512];
export const directions=[8,32,4,16];
const sticks={left:1,right:2,both:3,none:0};
export const hasRightStick=pad=>pad?.mapping==='standard'&&pad.axes?.length>=4;
// Never infer a second stick from unlabelled axes. In particular a profile
// using only R must not redirect movement to L when switching controllers.
export function arrowSources(profile,dual){
  const choice=profile?.arrowStick??'left';
  return Object.hasOwn(sticks,choice)?sticks[choice]&(dual?3:1):0;
}
export const defaults=()=>({
  preset:'classic',bindings:[...layouts.classic,0,0,0,0,0,0,0,0,...directions],
  buttons:Array.from({length:16},(_,i)=>i),threshold:.42,left:.12,right:.12,arrowStick:'left',mini:false
});
export const zone=n=>Number.isFinite(n)&&n>=0&&n<=.35?n:.12;
const cleanName=s=>typeof s==='string'?s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'').trim().slice(0,40):'';
export function normalize(value){
  const v=value||{},p=defaults();
  if([.28,.42,.6].includes(v.threshold))p.threshold=v.threshold;
  if(typeof v.arrowStick==='string'&&Object.hasOwn(sticks,v.arrowStick))p.arrowStick=v.arrowStick;
  p.left=zone(v.left);p.right=zone(v.right);p.mini=v.mini===true;
  if(Array.isArray(v.bindings)&&v.bindings.length===16&&v.bindings.every(x=>x===0||actions.includes(x))){
    p.bindings=v.bindings.slice();
    p.preset=Object.keys(layouts).find(key=>[...layouts[key],0,0,0,0,0,0,0,0,...directions].every((x,i)=>x===p.bindings[i]))||'custom';
  }
  if(Array.isArray(v.buttons)&&v.buttons.length===16&&v.buttons.every((x,i)=>
    Number.isInteger(x)&&x>=-1&&x<16&&(x===-1||([6,7].includes(i)===[6,7].includes(x)))))p.buttons=v.buttons.slice();
  return p;
}
export function profiles(storage){
  const key='craftlink.controller.v1';
  let list=[{name:'',...defaults()}],selected=0;
  try{
    const v=JSON.parse(storage.getItem(key)||'null');
    if(v&&Array.isArray(v.games)&&v.games.length>0&&v.games.length<=33){
      const seen=new Set();
      const items=v.games.map((g,i)=>{
        const name=cleanName(g.name);
        if((i&&!name)||(!i&&name)||seen.has(name.toLowerCase()))throw Error();
        seen.add(name.toLowerCase());return {name,...normalize(g)};
      });
      list=items;
      if(Number.isInteger(v.selected)&&list[v.selected])selected=v.selected;
    }
  }catch{ /* Corrupt or unavailable local storage cannot grant control. */ }
  function save(){
    try{storage.setItem(key,JSON.stringify({games:list,selected}));return true;}catch{return false;}
  }
  return {
    get value(){return list[selected];},get index(){return selected;},get names(){return list.map(g=>g.name);},
    select(index){if(!Number.isInteger(index)||!list[index])return false;selected=index;return save();},
    add(text){
      const name=cleanName(text);
      if(!name||list.length>=33||list.some(g=>g.name.toLowerCase()===name.toLowerCase()))return null;
      list.push({name,...normalize(list[selected])});selected=list.length-1;return save();
    },
    remove(){if(!selected)return false;list.splice(selected,1);selected=0;return save();},
    change(changes){
      const current=list[selected];
      list[selected]={name:current.name,...normalize({...current,...changes})};
      return save();
    }
  };
}

// A radial dead zone preserves direction and maps the remaining travel to 0..1.
export function axes(x,y,dead){
  const length=Math.hypot(x,y);
  if(!Number.isFinite(length)||length<=dead||!length)return [0,0];
  const scale=(Math.min(1,length)-dead)/(length*(1-dead));
  return [x*scale,y*scale];
}
