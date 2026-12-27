// Original drawings. Button numbers follow the W3C Standard Gamepad layout.
// Never infer raw button order from a USB name, and never persist device IDs.
export const models={ps5:'PS5 · DualSense',ps4:'PS4 · DualShock 4',xbox:'Xbox',switch:'Switch Pro',generic:'1 · 2 · 3 · 4'};
export function modelFor(p){
  if(!p)return 'xbox';
  if(p.mapping!=='standard')return 'generic';
  const id=p.id||'';
  if(/dualsense|ps5|054c.*(?:0ce6|0df2)/i.test(id))return 'ps5';
  if(/dualshock|ps4|054c.*(?:05c4|09cc|0ba0)/i.test(id))return 'ps4';
  if(/nintendo|switch pro|057e.*2009/i.test(id))return 'switch';
  if(/xinput|xbox|045e/i.test(id))return 'xbox';
  return 'generic';
}
export const faces={ps5:['×','○','□','△'],ps4:['×','○','□','△'],xbox:['A','B','X','Y'],switch:['B','A','Y','X'],generic:['1','2','3','4']};
// Chromium on Windows exposes a touchpad click or Switch Capture after
// the standard 17 buttons. Only interpret it for a matching device.
export function extraButton(p,model){
  if(!p||p.mapping!=='standard'||p.buttons.length<18||modelFor(p)!==model)return '';
  if(model==='ps4'||model==='ps5')return 'touchpad';
  return model==='switch'?'capture':'';
}
export function controlLabels(model){
  const ps=model==='ps5'||model==='ps4',ns=model==='switch';
  return [...faces[model],...(ps?['L1','R1','L2','R2',model==='ps5'?'Create':'Share','Options','L3','R3']:
    ns?['L','R','ZL','ZR','−','+','L3','R3']:['LB','RB','LT','RT','View','Menu','LS','RS']), '↑','↓','←','→',ps?'PS':'Home'];
}
const ns='http://www.w3.org/2000/svg';
function svg(parent,tag,attributes={},label){
  const el=document.createElementNS(ns,tag);
  for(const [k,v] of Object.entries(attributes))el.setAttribute(k,String(v));
  if(label!=null)el.textContent=label;
  parent.append(el);return el;
}
let serial=0;
const clamp=n=>Number.isFinite(n)?Math.min(1,Math.max(-1,n)):0;
export function controllerFigure(parent,model,guide=null){
  parent.replaceChildren();
  const white=model==='ps5',ps=white||model==='ps4',sw=model==='switch';
  const labels=controlLabels(model),prefix='pad-'+(++serial)+'-';
  const root=svg(parent,'svg',{viewBox:guide?'-248 -58 1136 512':'0 0 640 416',class:'pad-figure','aria-hidden':'true'});
  const defs=svg(root,'defs');
  const linear=(key,colors)=>{
    const g=svg(defs,'linearGradient',{id:prefix+key,x1:0,x2:0,y1:0,y2:1});
    colors.forEach((v,i)=>svg(g,'stop',{offset:i/(colors.length-1),'stop-color':v}));
    return 'url(#'+prefix+key+')';
  };
  const edge='#adc2d0',soft='#6c8390',dark='#0b131b',ink='#e7f2fa';
  const body=linear('body',white?['#405469','#243440','#182734']:['#283744','#192630','#101c26']);
  const rubber=linear('rubber',['#2d3e4c','#0a1219','#111d25']);
  const key=linear('key',['#354653','#1b2935','#101821']);
  const inset=linear('inset',['#070d12','#15232e','#223440']);
  const path=(p,d,fill='none',stroke=soft,width=1.5)=>svg(p,'path',{d,fill,stroke,'stroke-width':width,'stroke-linejoin':'round','stroke-linecap':'round'});
  const circle=(p,cx,cy,r,fill='none',stroke=soft,width=1.6)=>svg(p,'circle',{cx,cy,r,fill,stroke,'stroke-width':width});
  const rect=(p,x,y,width,height,rx,fill,stroke='none')=>svg(p,'rect',{x,y,width,height,rx,fill,stroke,'stroke-width':1.6});
  const text=(p,x,y,s,size=15,color=ink,anchor='middle')=>svg(p,'text',{x,y,'text-anchor':anchor,'dominant-baseline':'central','font-size':size,'font-weight':600,fill:color},s);
  const group=(p,x=0,y=0)=>svg(p,'g',{transform:'translate('+x+' '+y+')'});
  const grid=svg(defs,'pattern',{id:prefix+'dots',width:7,height:7,patternUnits:'userSpaceOnUse'});
  circle(grid,3,3,1.05,'#89a3b8','none');
  const dots='url(#'+prefix+'dots)';
  const shell=group(root),lines=group(root),controls=group(root);
  const buttons=[],sticks=[],meters=[],captions=[];
  let stickCaption;
  const mirror='translate(640 0) scale(-1 1)';
  function button(i,x,y){
    const g=group(controls,x,y);g.classList.add('di-key');g.dataset.button=i;
    svg(g,'title',{},labels[i]||(ps?'Touchpad':'Capture'));buttons[i]=g;return g;
  }
  // Draw each shoulder as part of the controller, including the travel gauge.
  for(const i of [0,1]){
    const x=i?494:146;
    const g=button(6+i,x,27);
    path(g,'M-41 22 Q-39 -17 -19 -20 Q0 -24 19 -20 Q39 -17 41 22Z',rubber,edge,2);
    text(g,0,-3,labels[6+i],14);
    rect(g,-28,9,56,3,1.5,'#546673').classList.add('pressure');
    const fill=rect(g,-28,9,0,3,1.5,'#82ffe2');
    fill.classList.add('pressure');meters.push(fill);
    const b=button(4+i,x,57);
    path(b,'M-58 21 Q-57 -8 -44 -12 Q0 -19 44 -12 Q57 -8 58 21 L35 26 Q0 14 -35 26Z',key,edge,2);
    text(b,0,-1,labels[4+i],14);
  }
  const silhouette=white?
    'M152 68 Q320 81 488 68 C556 64 588 130 607 202 C634 305 625 373 599 394 Q566 417 535 376 L467 292 Q423 309 375 288 H265 Q217 309 173 292 L105 376 Q74 417 41 394 C15 373 6 305 33 202 C52 130 84 64 152 68Z':
    ps?'M152 69 Q320 84 488 69 Q557 63 578 144 C592 198 624 299 616 359 Q612 393 577 398 Q536 404 515 366 L467 282 Q428 309 378 288 H262 Q212 309 173 282 L125 366 Q104 404 63 398 Q28 393 24 359 C16 299 48 198 62 144 Q83 63 152 69Z':
    'M149 66 Q206 68 247 80 Q320 90 393 80 Q434 68 491 66 C552 62 586 119 604 202 C624 292 635 382 597 397 Q557 415 524 378 C492 340 471 300 442 287 Q320 271 198 287 C169 300 148 340 116 378 Q83 415 43 397 C5 382 16 292 36 202 C54 119 88 62 149 66Z';
  path(shell,silhouette,body,edge,2.4);
  if(white){
    path(shell,'M197 73 Q320 81 443 73 C436 146 454 180 480 204 Q521 242 577 390 Q550 380 493 302 L460 278 Q418 302 377 286 H263 Q222 302 180 278 L147 302 Q90 380 63 390 Q119 242 160 204 C186 180 204 146 197 73Z',inset,soft);
    path(shell,'M197 76 Q204 168 160 204 M443 76 Q436 168 480 204','none','#68bde4',3);
  }
  for(const reflected of [false,true]){
    const side=group(shell);if(reflected)side.setAttribute('transform',mirror);
    if(ps&&!white){
      path(side,'M30 369 Q62 404 104 363 Q128 329 156 272 L114 242 C80 231 63 215 54 192',rubber,soft);
      path(side,'M31 358 Q68 387 98 355 L147 267');
    }else if(!ps){
      path(side,'M44 188 Q50 231 94 250 Q143 268 165 306 Q122 386 87 392 Q41 401 33 360 Q19 319 44 188Z',sw?rubber:'#17242e',soft);
      path(side,'M39 224 Q47 248 89 265 Q127 282 148 313 Q99 401 49 378 Q20 357 39 224Z',dots,'none').setAttribute('opacity','.28');
    }
    path(side,'M84 101 Q111 65 164 74 L200 77','none','#b8ceda',1);
  }
  const lx=ps?224:140,ly=ps?231:161,rx=416,ry=231;
  const dx=ps?140:224,dy=ps?161:231;
  if(ps){
    const touch=button(17,320,126);
    const outline=white?'M-96 -49 Q0 -43 96 -49 L86 25 Q84 48 61 48 H-61 Q-84 48 -86 25Z':'M-90 -44 H90 V36 Q90 47 79 47 H-79 Q-90 47 -90 36Z';
    path(touch,outline,white?'#253844':'#14222b',edge,2);
    path(touch,outline,dots,'none').classList.add('texture');
    for(let i=0;i<8;i++)circle(shell,296+i*7,186,1.7,'#050b10','#688090',.7);
    for(let i=0;i<7;i++)circle(shell,299+i*7,192,1.6,'#050b10','#688090',.7);
    if(white)rect(shell,304,258,32,7,3.5,'#19252c',soft);
  }else if(!sw){
    path(shell,'M227 78 Q264 94 276 120 Q320 174 364 120 Q376 94 413 78 Q320 95 227 78Z',inset);
    rect(shell,304,202,32,18,8,key,soft);
    path(shell,'M314 211H326 M320 207V215','none',edge);
  }
  for(const i of [0,1]){
    const x=ps?(i?433:207):sw?(i?400:240):(i?359:281);
    const y=ps?112:sw?120:165;
    const g=button(i+8,x,y);
    if(ps){
      rect(g,-8,-14,16,28,8,key,edge);
      for(let j=0;j<3;j++)path(g,'M-4 '+(j*4-4)+'h8','none',edge,1).classList.add('symbol-stroke');
    }else{
      circle(g,0,0,15,key,edge);
      if(sw)text(g,0,-1,i?'+':'−',20);
      else path(g,i?'M-7 -5H7 M-7 0H7 M-7 5H7':'M-2 -2H7V6H-2Z M-5 3H-8V-6H2V-4','none',ink,1.8).classList.add('symbol-stroke');
    }
  }
  const center=button(16,sw?350:320,ps?227:sw?165:111);
  circle(center,0,0,ps?17:20,rubber,edge);
  if(ps)text(center,0,0,'PS',14);
  else path(center,'M-9 -1 L0 -10 L9 -1 M-7 -3V8H7V-3','none',ink,2).classList.add('symbol-stroke');
  if(sw){
    const g=button(17,291,165);
    rect(g,-13,-13,26,26,5,key,edge);circle(g,0,0,8,'none',ink,2).classList.add('symbol-stroke');
  }
  circle(shell,dx,dy,58,inset,soft);
  for(const [i,a] of [[12,0],[13,180],[14,270],[15,90]]){
    const g=button(i,dx,dy);g.setAttribute('transform','translate('+dx+' '+dy+') rotate('+a+')');
    path(g,'M-15 -11 L-15 -39 Q-15 -46 -8 -46 H8 Q15 -46 15 -39 V-11 L0 -3Z',key,edge,1.7);
    path(g,'M-6 -26L0 -33L6 -26Z','#ccd6e5','none').classList.add('symbol');
  }
  for(const [i,x,y] of [[0,lx,ly],[1,rx,ry]]){
    circle(shell,x,y,60,inset,edge,1.8);
    circle(shell,x,y,54,'#0b141b','#445662',2);
    const g=button(i+10,x,y);sticks.push({g,x,y});
    circle(g,0,0,42,rubber,edge,2);circle(g,0,0,37,'none','#778c99',3).setAttribute('stroke-dasharray','1.4 3.2');
    circle(g,0,0,31,key,'#10181f',2);
    path(g,'M-24 -9 Q0 -33 24 -9','none','#57707f',1.1).classList.add('texture');
    text(g,0,1,labels[10+i],15,'#c7dfeb');
  }
  const fx=500,fy=161;
  if(ps&&!white)circle(shell,fx,fy,73,'#14202b',soft);
  for(const [i,x,y] of [[0,0,43],[1,43,0],[2,-43,0],[3,0,-43]]){
    const g=button(i,fx+x,fy+y);
    circle(g,0,0,23,'#0a1119',soft,1.4);
    circle(g,0,-1,20,key,edge,1.5);
    const color=ps?['#9dccff','#ff929d','#f7a4d5','#78e7d0'][i]:sw||model==='generic'?ink:['#89efa5','#ff8d8a','#7ebdff','#ffe38a'][i];
    if(ps){
      const shape=i===1?circle(g,0,-1,10,'none',color,2.8):path(g,['M-8 -9L8 7M8 -9L-8 7','','M-9 -10H9V8H-9Z','M0 -12L11 7H-11Z'][i],'none',color,2.8);
      shape.classList.add('symbol-stroke');
    }else text(g,0,-2,labels[i],23,color);
  }
  if(guide){
    function callout(i,right,y,route){
      const label=group(lines);label.dataset.callout=i;
      const end=right?681:-41;
      const leader=path(label,'M'+end+' '+y+' '+route,'none','#94a9bb',1.45);
      leader.classList.add('leader');
      circle(label,end,y,3,'#c7dce8','none');
      const x=right?715:-75;
      const hit=rect(label,right?677:-240,y-22,203,44,8,'transparent');
      hit.style.pointerEvents='all';
      const badge=rect(label,x-24,y-16,48,32,8,'#1b2c39','#69859a');
      badge.classList.add('badge');
      const tag=text(label,x,y-1,labels[i],labels[i].length>5?11:labels[i].length>3?13:19);
      tag.classList.add('tag');
      const caption=text(label,right?749:-109,y-1,'',18,ink,right?'start':'end');
      caption.classList.add('assignment');
      captions.push({i,caption,label});
    }
    const left=ps?207:sw?240:281,right=640-left;
    callout(8,false,-26,'H'+left+' V'+(ps?98:sw?105:150));
    callout(9,true,-26,'H'+right+' V'+(ps?98:sw?105:150));
    callout(6,false,23,'H108');callout(7,true,23,'H532');
    callout(4,false,72,'H41 L57 56 H92');callout(5,true,72,'H599 L583 56 H548');
    if(ps)callout(10,false,393,'H224 V291');
    else callout(10,false,133,'H49 L77 161 H80');
    callout(11,true,393,'H416 V291');
    const base=ps?134:199;
    callout(12,false,base,ps?'H75 L90 128 H125':'H55 L81 225 H167 L194 198 H209');
    callout(14,false,base+49,'H42 L64 '+dy+' H'+(dx-46));
    callout(15,false,base+147,'H'+(dx+32)+' V'+(dy+15));
    callout(13,false,base+98,'H'+dx+' V'+(dy+46));
    callout(3,true,134,'H599 L583 118 H523');
    callout(1,true,183,'H600 L578 161 H566');
    callout(2,true,232,'H588 L542 186 H526 L501 161 H480');
    callout(0,true,281,'H500 V227');
    stickCaption=text(lines,320,369,guide.stick,15,'#afc9d8');
    stickCaption.classList.add('stick-caption');
  }
  return p=>{
    const raw=!!p&&p.mapping!=='standard';
    for(const [i,g] of buttons.entries()){
      const down=(!raw||i<4)&&!!p?.buttons[i]?.pressed&&(i!==17||!!extraButton(p,model));
      if(g.hasAttribute('data-on')!==down)g.toggleAttribute('data-on',down);
    }
    for(const [i,{g,x,y}] of sticks.entries()){
      const dx=raw&&i?0:clamp(p?.axes[i*2]),dy=raw&&i?0:clamp(p?.axes[i*2+1]);
      const pos='translate('+(x+Math.round(11*dx))+' '+(y+Math.round(11*dy))+')';
      if(g.getAttribute('transform')!==pos)g.setAttribute('transform',pos);
      g.toggleAttribute('data-move',Math.hypot(dx,dy)>.2);
      const width=raw?'0':String(Math.round(Math.max(0,clamp(p?.buttons[6+i]?.value))*56));
      if(meters[i].getAttribute('width')!==width)meters[i].setAttribute('width',width);
    }
    if(guide){
      const state=guide.read();
      const label=state.stick||guide.stick;
      if(stickCaption.textContent!==label)stickCaption.textContent=label;
      stickCaption.toggleAttribute('data-editable',!!state.editableStick);
      for(const {i,label,caption} of captions){
        const enabled=!raw||i<4;
        const value=enabled?state.labels[i]:'—';
        if(caption.textContent!==value)caption.textContent=value;
        label.toggleAttribute('data-active',buttons[i].hasAttribute('data-on')||buttons[i].hasAttribute('data-move')||
          !raw&&(i===6||i===7)&&p?.buttons[i]?.value>.03);
        label.toggleAttribute('data-selected',state.selected===i);
        label.toggleAttribute('data-empty',!enabled||!state.bound[i]);
        label.toggleAttribute('data-disabled',!enabled);
      }
    }
  };
}

// Physical positions in quarter-key units. RU legends are shown alongside
// Latin ones; key events are matched by code, never by typed characters.
export const actionCodes=['ArrowLeft','ArrowUp','ArrowRight','ArrowDown','Space','Enter','Home','End'];
export function keyboardKeys(iso=false){
  const keys=[];
  const place=(code,label,x,y,w=4,h=4,alt='')=>keys.push({code,label,x,y,w,h,alt});
  place('Escape','Esc',0,0);
  for(let i=0;i<12;i++)place('F'+(i+1),'F'+(i+1),8+4*i+2*Math.floor(i/4),0);
  const runs=(start,row,items)=>{
    let x=start;
    for(const [code,label,w=4,other=''] of items){place(code,label,x,row,w,4,other);x+=w;}
  };
  const alpha=(latin,ru)=>Array.from(latin,(c,i)=>['Key'+c,c,4,ru[i]]);
  runs(0,5,[['Backquote','`',4,'Ё'],...Array.from('1234567890',c=>['Digit'+c,c]),['Minus','−'],['Equal','='],['Backspace','Backspace',8]]);
  runs(0,9,[['Tab','Tab',6],...alpha('QWERTYUIOP','ЙЦУКЕНГШЩЗ'),['BracketLeft','[',4,'Х'],['BracketRight',']',4,'Ъ'],...(iso?[]:[['Backslash','\\',6]])]);
  runs(0,13,[['CapsLock','Caps',7],...alpha('ASDFGHJKL','ФЫВАПРОЛД'),['Semicolon',';',4,'Ж'],['Quote',"'",4,'Э'],...(iso?[['Backslash','\\']]:[['Enter','Enter',9]])]);
  if(iso)place('Enter','↵',55,9,5,8);
  runs(0,17,[['ShiftLeft','Shift',iso?5:9],...(iso?[['IntlBackslash','< >']]:[]),...alpha('ZXCVBNM','ЯЧСМИТЬ'),['Comma',',',4,'Б'],['Period','.',4,'Ю'],['Slash','/',4,'.'],['ShiftRight','Shift',11]]);
  runs(0,21,[['ControlLeft','Ctrl',5],['MetaLeft','Win',5],['AltLeft','Alt',5],['Space','Space',25],['AltRight','Alt',5],['MetaRight','Win',5],['ContextMenu','☰',5],['ControlRight','Ctrl',5]]);
  runs(62,0,[['PrintScreen','PrtSc'],['ScrollLock','ScrLk'],['Pause','Pause']]);
  runs(62,5,[['Insert','Ins'],['Home','Home'],['PageUp','PgUp']]);
  runs(62,9,[['Delete','Del'],['End','End'],['PageDown','PgDn']]);
  place('ArrowUp','↑',66,17);
  runs(62,21,[['ArrowLeft','←'],['ArrowDown','↓'],['ArrowRight','→']]);
  runs(76,5,[['NumLock','Num'],['NumpadDivide','/'],['NumpadMultiply','*'],['NumpadSubtract','−']]);
  for(let i=1;i<=9;i++)place('Numpad'+i,String(i),76+4*((i-1)%3),17-4*Math.floor((i-1)/3));
  place('NumpadAdd','+',88,9,4,8);place('NumpadEnter','↵',88,17,4,8);
  runs(76,21,[['Numpad0','0',8],['NumpadDecimal','.']]);
  return keys;
}
export function keyboardFigure(parent,iso,ru){
  parent.replaceChildren();
  const deck=document.createElement('div');deck.className='key-deck';
  const map=new Map();
  for(const key of keyboardKeys(iso)){
    const el=document.createElement('kbd');el.dataset.code=key.code;
    el.style.gridColumn=(key.x+1)+' / span '+key.w;
    el.style.gridRow=(key.y+1)+' / span '+key.h;
    el.textContent=key.code==='Space'&&ru?'Пробел':key.label;
    el.dataset.legend=el.textContent+(ru&&key.alt?' / '+key.alt:'');
    if(key.label.length>3)el.classList.add('di-small');
    if(ru&&key.alt){
      const other=document.createElement('span');other.textContent=key.alt;el.append(other);
    }
    if(actionCodes.includes(key.code))el.classList.add('di-supported');
    map.set(key.code,el);deck.append(el);
  }
  parent.append(deck);return map;
}
