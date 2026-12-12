import {t} from './library-ui.mjs';

// Poll only while LINK owns keyboard focus in big-screen mode.
export function bigScreen(host,{back,hint}){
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
    usingPad=pad;
    hint.textContent=usingPad?t('Крестовина · A Выбрать · B Назад','D-pad · A Select · B Back'):t('Стрелки · Enter Выбрать · Esc Назад','Arrows · Enter Select · Esc Back');
  }
  function key(e){
    if(document.fullscreenElement!==host||e.ctrlKey||e.altKey||e.metaKey||!scope().contains(e.target))return;
    if(usingPad)inputStyle(false);
    if(e.target.matches('input,textarea,select')||e.defaultPrevented)return;
    if(e.key.startsWith('Arrow')){e.preventDefault();command(e.key.slice(5).toLowerCase());}
    if(e.key==='Escape'&&scope()===host){e.preventDefault();command('back');}
  }
  function loop(now){
    if(document.fullscreenElement!==host||!document.hasFocus()||document.hidden){frame=0;return;}
    frame=requestAnimationFrame(loop);
    if(document.querySelector('dialog:modal:not(#libraryPage dialog)'))return;
    let action='';
    for(const pad of navigator.getGamepads?.()||[]){
      if(!pad||pad.mapping!=='standard')continue;
      const pressed=i=>pad.buttons[i]?.pressed;
      action=pressed(1)?'back':pressed(0)?'select':pressed(12)||pad.axes[1]<-.6?'up':pressed(13)||pad.axes[1]>.6?'down':pressed(14)||pad.axes[0]<-.6?'left':pressed(15)||pad.axes[0]>.6?'right':'';
      if(action)break;
    }
    if(action&&action!==held){inputStyle(true);command(action);repeat=now+380;}
    else if(action&&now>repeat&&!['select','back'].includes(action)){command(action);repeat=now+140;}
    held=action;
  }
  function start(){
    if(!frame&&document.fullscreenElement===host&&document.hasFocus()){
      held='';frame=requestAnimationFrame(loop);
    }
  }
  host.addEventListener('keydown',key);
  window.addEventListener('focus',start);
  document.addEventListener('visibilitychange',start);
  document.addEventListener('fullscreenchange',()=>{
    if(document.fullscreenElement===host){
      previous=document.activeElement;inputStyle(false);
      focus(host.querySelector('.lib-hero button.primary:not(:disabled)')||focusable()[0]);start();
    }else if(previous){
      cancelAnimationFrame(frame);frame=0;
      if(previous.isConnected&&!host.hidden)previous.focus({preventScroll:true});
      previous=null;
    }
  });
}
