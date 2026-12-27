// Use the very same controls and event handlers in both layouts. The browser
// top layer also covers a fullscreen stream, without changing its capture.
export function roomOverlay({$,t,enabled,visible,show,close,turn,resume}){
  const panel=$('playDialog'),home=panel.parentNode,after=panel.nextSibling;
  const cover=document.createElement('dialog'),head=document.createElement('header');
  cover.id='playOverlay';
  cover.setAttribute('aria-labelledby','playOverlayTitle');
  head.className='play-overlay-head';
  const title=document.createElement('h2'),key=document.createElement('kbd');
  title.id='playOverlayTitle';title.textContent=t('Играть вместе','Play together');
  key.textContent='Esc';key.setAttribute('aria-hidden','true');
  const back=document.createElement('button');
  back.type='button';back.id='playOverlayClose';
  const label=t('Закрыть оверлей','Close overlay');
  back.title=label+t(' (Esc или Shift + Ё)',' (Esc or Shift + Backquote)');
  back.setAttribute('aria-label',label);
  back.setAttribute('aria-keyshortcuts','Escape Shift+`');
  const mark=panel.querySelector('.play-mark').cloneNode(true);
  mark.setAttribute('aria-hidden','true');
  back.append(key,$('playClose').querySelector('svg').cloneNode(true));
  head.append(mark,title,back);
  cover.append(head);document.body.append(cover);
  let docked=false,previous=null,playing=null;
  const otherDialog=()=>document.querySelector('dialog[open]:not(#playOverlay)');
  const editing=el=>el?.isContentEditable||el?.closest?.('input:not([type=checkbox],[type=radio]),textarea,select');
  function move(into,before=null){
    // Keep an in-progress controller picker, video preview and seat draft live.
    if(into.moveBefore)into.moveBefore(panel,before);
    else into.insertBefore(panel,before);
  }
  function unmount(){
    if(panel.parentNode!==cover)return;
    cover.close();move(home,after?.parentNode===home?after:null);
    previous=playing=null;
    panel.setAttribute('role','tabpanel');panel.setAttribute('aria-labelledby','playTab');
  }
  function dismiss(){
    if(!cover.open)return;
    const focus=previous,id=playing;
    // Closing a panel opened during a turn can continue just that turn.
    // Never auto-accept a new invitation, undo a manual pause or reactivate
    // controls when another window has focus.
    const restore=id&&id===turn?.()&&visible()&&enabled()&&document.hasFocus()&&
      !document.hidden&&!otherDialog()&&!$('playCurrent').hidden;
    if(docked)unmount();else close();
    if(restore&&id===turn?.())resume?.();
    else if(focus?.isConnected&&focus.getClientRects().length&&!focus.disabled&&!otherDialog())
      focus.focus({preventScroll:true});
  }
  function open(){
    if(cover.open||!enabled()||$('playBtn').disabled||document.querySelector('dialog[open]'))return;
    previous=document.activeElement;
    const surface=$('playSurface');
    playing=!surface.hidden&&(previous===surface||previous===$('playBarOverlay'))?turn?.():null;
    docked=!panel.hidden&&!home.hidden;
    show(true);
    if(panel.hidden){previous=playing=null;return;}
    move(cover);panel.setAttribute('role','region');panel.setAttribute('aria-labelledby',title.id);
    cover.showModal();
    back.focus({preventScroll:true});
  }
  function toggle(){
    if(!visible()||otherDialog())return;
    if(cover.open)dismiss();
    else if(!editing(document.activeElement))open();
  }
  cover.addEventListener('cancel',e=>{e.preventDefault();dismiss();});
  cover.addEventListener('close',()=>{if(!cover.open&&panel.parentNode===cover)close();});
  back.onclick=dismiss;
  cover.addEventListener('click',e=>{
    if(e.target!==cover||!e.isTrusted)return;
    const r=cover.getBoundingClientRect();
    if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dismiss();
  });
  // The spectator player handles Esc on document capture while the game
  // surface is paused. Consume the dialog shortcut before that handler.
  window.addEventListener('keydown',e=>{
    if(!e.isTrusted||e.defaultPrevented||e.isComposing)return;
    // A held game action may start repeating on a newly focused control
    // after the surface yields focus. Only a fresh press may activate it.
    if(cover.open&&e.repeat&&(e.key===' '||e.key==='Enter')&&!otherDialog()&&!editing(e.target)){
      e.preventDefault();e.stopPropagation();return;
    }
    if(cover.open&&e.key==='Tab'&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!otherDialog()){
      // Chrome can tab out to browser chrome at the native dialog boundary.
      // Keep native tab order everywhere except the two ends of the panel.
      const last=[...cover.querySelectorAll('button,input,select,textarea,summary,a[href],[tabindex]')].reverse()
        .find(el=>el.tabIndex>=0&&!el.matches(':disabled')&&el.getClientRects().length&&
          (!el.matches('input[type=radio]')||el.checked));
      if(e.shiftKey?e.target===back:e.target===last){
        e.preventDefault();(e.shiftKey?last:back).focus();
      }
      return;
    }
    if(cover.open&&e.key==='Escape'&&!otherDialog()){
      e.preventDefault();e.stopPropagation();
      if(!e.repeat)dismiss();
      return;
    }
    if(e.altKey||e.ctrlKey||e.metaKey||!e.shiftKey||e.code!=='Backquote'||!visible()||!enabled()||
      otherDialog()||!cover.open&&editing(e.target))return;
    e.preventDefault();e.stopPropagation();
    if(!e.repeat)toggle();
  },true);
  return {open,toggle,unmount};
}
