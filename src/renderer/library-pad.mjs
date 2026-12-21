import {t} from './library-ui.mjs';
import {modelFor,controlLabels} from './input-diagrams.mjs';
import {promptLabel,padIcon} from './input-glyphs.mjs';

// Poll only while LINK owns keyboard focus in big-screen mode.
export function bigScreen(host,{back,hint,search,tabs}){
  let frame=0,held='',repeat=0,previous,usingPad=false;
  const scope=()=>[...host.querySelectorAll('dialog[open]')].at(-1)||host;
  const focusable=()=>[...scope().querySelectorAll('button,input,select,textarea,summary')].filter(n=>!n.disabled&&n.getClientRects().length);
  function focus(target){
    if(!target)return;
    target.focus({preventScroll:true});target.scrollIntoView({block:'nearest',inline:'nearest'});
  }
  function move(direction){
    const choices=focusable(),current=document.activeElement;
    if(!choices.includes(current))return focus(choices[0]);
    if(usingPad&&current.matches('select')&&['left','right'].includes(direction)){
      const step=direction==='left'?-1:1;
      for(let i=current.selectedIndex+step;current.options[i];i+=step){
        if(current.options[i].disabled)continue;
        current.selectedIndex=i;
        current.dispatchEvent(new Event('change',{bubbles:true}));
        break;
      }
      return;
    }
    if(current.matches('.lib-pick')){
      if(direction==='up')return focus(host.querySelector('.lib-tabs [aria-pressed=true]'));
      if(direction==='down')return focus(host.querySelector('.lib-spotlight button:not(:disabled)'));
      const sibling=direction==='left'?current.previousElementSibling:current.nextElementSibling;
      if(sibling)focus(sibling);
      return;
    }
    const selected=host.querySelector('.lib-pick[aria-current=true]');
    if(selected&&((current.closest('.lib-spotlight')&&direction==='up')||
        (current.closest('.lib-tabs')&&direction==='down'&&!host.classList.contains('lib-searching'))))return focus(selected);
    const box=current.getBoundingClientRect(),x=box.left+box.width/2,y=box.top+box.height/2;
    const horizontal=['left','right'].includes(direction),sign=['left','up'].includes(direction)?-1:1;
    let score=Infinity,best;
    for(const n of choices){
      const r=n.getBoundingClientRect(),dx=r.left+r.width/2-x,dy=r.top+r.height/2-y;
      const ahead=(horizontal?dx:dy)*sign,side=Math.abs(horizontal?dy:dx);
      if(ahead<2)continue;
      const overlap=horizontal?r.top<box.bottom&&r.bottom>box.top:r.left<box.right&&r.right>box.left;
      const value=ahead+side*(overlap?.22:3);
      if(value<score){score=value;best=n;}
    }
    focus(best);
  }
  function command(action){
    const modal=scope();
    if(modal.classList.contains('lib-cinema')){
      const media=modal.querySelector('video');
      if(['left','right','previous','next'].includes(action)){
        const key=['left','previous'].includes(action)?'prev-media':'next-media';
        const control=modal.querySelector('[data-control="'+key+'"]');
        if(!control.hidden)control.click();
        return;
      }
      if(action==='select'&&media){
        if(media.paused)media.play().catch(()=>{});else media.pause();
        return;
      }
    }
    if(action==='favorite'){
      if(modal===host)host.querySelector('.lib-hero .lib-star')?.click();
      return;
    }
    if(['previous','next'].includes(action)){
      if(modal!==host||tabs.hidden)return;
      const choices=[...tabs.querySelectorAll('button')],i=choices.findIndex(b=>b.ariaPressed==='true');
      if(i<0)return;
      const index=(i+(action==='previous'?-1:1)+choices.length)%choices.length;
      choices[index].click();host.scrollTop=0;focus(host.querySelector('.lib-pick[aria-current=true]')||tabs.querySelector('[aria-pressed=true]'));return;
    }
    if(action==='search'){
      if(modal===host&&!search.hidden)search.click();
      return;
    }
    if(action==='back'){
      const d=scope();
      if(d!==host){if(!d.hasAttribute('aria-busy'))d.close();}
      else back();
    }else if(action==='select'){
      if(!scope().contains(document.activeElement)||document.activeElement===host)focus(focusable()[0]);
      else document.activeElement.click();
    }else move(action);
  }
  function inputStyle(pad){
    const type=pad?modelFor(pad):'';
    usingPad=type;
    const names=type?controlLabels(type):[];
    const icons=type?[[4,5],[2],[3],[0],[1]].map(row=>row.map(i=>padIcon(type,i))):
      [['keyboard_arrows'],['keyboard_page_up','keyboard_page_down'],['keyboard_enter'],['keyboard_escape']];
    const pairs=pad?[[names[4]+' / '+names[5],t('Разделы','Sections')],[names[2],t('Избранное','Favorite')],[names[3],t('Поиск','Search')],[names[0],t('Выбрать','Select')],[names[1],t('Назад','Back')]]:
      [['← ↑ ↓ →',t('Навигация','Navigate')],['PgUp / PgDn',t('Разделы','Sections')],['Enter',t('Выбрать','Select')],['Esc',t('Назад','Back')]];
    hint.replaceChildren(...pairs.map(([key,label],i)=>{
      const part=document.createElement('span'),kbd=document.createElement('kbd');
      promptLabel(kbd,icons[i],key);part.append(kbd,' '+label);return part;
    }));
  }
  function key(e){
    if(document.fullscreenElement!==host||e.ctrlKey||e.altKey||e.metaKey||!scope().contains(e.target))return;
    if(usingPad)inputStyle(false);
    if(e.target.matches('input,textarea,select,video')||e.defaultPrevented)return;
    if(e.target.matches('.lib-pick')&&['Home','End'].includes(e.key)){
      e.preventDefault();
      const strip=e.target.parentElement;
      focus(e.key==='Home'?strip.firstElementChild:strip.lastElementChild);
      return;
    }
    if(['PageUp','PageDown'].includes(e.key)&&scope()===host&&!tabs.hidden){
      e.preventDefault();command(e.key==='PageUp'?'previous':'next');return;
    }
    if(e.key.startsWith('Arrow')){e.preventDefault();command(e.key.slice(5).toLowerCase());}
    if(e.key==='Escape'&&scope()===host){e.preventDefault();command('back');}
  }
  function loop(now){
    if(document.fullscreenElement!==host||!document.hasFocus()||document.hidden){frame=0;return;}
    frame=requestAnimationFrame(loop);
    if(document.querySelector('dialog:modal:not(#libraryPage dialog)'))return;
    let action='',active;
    for(const pad of navigator.getGamepads?.()||[]){
      if(!pad||pad.mapping!=='standard')continue;
      const pressed=i=>pad.buttons[i]?.pressed;
      action=pressed(1)?'back':pressed(0)?'select':pressed(4)?'previous':pressed(5)?'next':pressed(3)?'search':pressed(2)?'favorite':pressed(12)||pad.axes[1]<-.6?'up':pressed(13)||pad.axes[1]>.6?'down':pressed(14)||pad.axes[0]<-.6?'left':pressed(15)||pad.axes[0]>.6?'right':'';
      if(action){active=pad;break;}
    }
    if(active&&usingPad!==modelFor(active))inputStyle(active);
    if(action&&action!==held){command(action);repeat=now+380;}
    else if(action&&now>repeat&&!['select','back','search','next','previous','favorite'].includes(action)){command(action);repeat=now+140;}
    held=action;
  }
  function start(){
    if(!frame&&document.fullscreenElement===host&&document.hasFocus()){
      held='';frame=requestAnimationFrame(loop);
    }
  }
  host.addEventListener('keydown',key);
  host.addEventListener('pointerdown',()=>{if(usingPad&&document.fullscreenElement===host)inputStyle(false);});
  window.addEventListener('gamepaddisconnected',()=>{if(usingPad&&document.fullscreenElement===host)inputStyle(false);});
  window.addEventListener('focus',start);
  document.addEventListener('visibilitychange',start);
  document.addEventListener('fullscreenchange',()=>{
    if(document.fullscreenElement===host){
      previous=document.activeElement;inputStyle(false);
      focus(host.querySelector('.lib-pick[aria-current=true]')||host.querySelector('.lib-hero button.primary:not(:disabled)')||focusable()[0]);start();
    }else if(previous){
      cancelAnimationFrame(frame);frame=0;
      if(previous.isConnected&&!host.hidden)previous.focus({preventScroll:true});
      previous=null;
    }
  });
}
