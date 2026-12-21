// One local preference per device. Narrow layouts use drawers and keep the wide preference intact.
export function bindSidebarWidth(shell,rail,handle){
  const key='craftlink.appearance.sidebarWidth';
  const min=212,max=380;
  let drag;
  function set(value){
    if(value===null)shell.style.removeProperty('--preferred-sidebar');
    else shell.style.setProperty('--preferred-sidebar',value+'px');
  }
  function save(){
    const value=shell.style.getPropertyValue('--preferred-sidebar');
    try{
      if(value)localStorage.setItem(key,String(parseInt(value,10)));
      else localStorage.removeItem(key);
    }catch{} // Layout remains adjustable if persistent storage is unavailable.
  }
  try{
    const value=Number(localStorage.getItem(key));
    if(Number.isInteger(value)&&value>=min&&value<=max)set(value);
  }catch{}
  function limit(){
    // Keep room for the channel list and the call controls even at the desktop breakpoint.
    const spare=shell.dataset.scope==='group'?720:650;
    return Math.max(min,Math.min(max,shell.clientWidth-spare));
  }
  const clamp=value=>Math.max(min,Math.min(limit(),Math.round(value)));
  function reset(){set(null);save();}
  function finish(commit){
    if(!drag)return;
    const {id,previous}=drag;
    drag=null;
    delete handle.dataset.dragging;
    if(handle.hasPointerCapture(id))handle.releasePointerCapture(id);
    if(commit)save();
    else set(previous);
  }
  function layout(){
    shell.style.setProperty('--sidebar-limit',limit()+'px');
    handle.setAttribute('aria-valuemin',min);
    handle.setAttribute('aria-valuemax',limit());
    if(!handle.getClientRects().length){finish(false);return;}
    handle.setAttribute('aria-valuenow',clamp(rail.offsetWidth));
  }
  const observer=new ResizeObserver(layout);
  observer.observe(shell);
  observer.observe(rail);
  new MutationObserver(layout).observe(shell,{attributes:true,attributeFilter:['data-scope']});
  layout();
  handle.addEventListener('pointerdown',event=>{
    if(event.button!==0||!event.isPrimary||drag)return;
    const previous=parseInt(shell.style.getPropertyValue('--preferred-sidebar'),10)||null;
    drag={id:event.pointerId,x:event.clientX,width:rail.offsetWidth,previous};
    handle.setPointerCapture(event.pointerId);
    handle.dataset.dragging='';
  });
  handle.addEventListener('pointermove',event=>{
    if(event.pointerId===drag?.id)set(clamp(drag.width+event.clientX-drag.x));
  });
  handle.addEventListener('pointerup',event=>{if(event.pointerId===drag?.id)finish(true);});
  for(const name of ['pointercancel','lostpointercapture']){
    handle.addEventListener(name,event=>{if(event.pointerId===drag?.id)finish(false);});
  }
  window.addEventListener('blur',()=>finish(false));
  handle.addEventListener('dblclick',reset);
  handle.addEventListener('keydown',event=>{
    if(event.altKey||event.ctrlKey||event.metaKey)return;
    const step=event.shiftKey?32:8;
    const widths={Home:min,End:limit(),ArrowLeft:rail.offsetWidth-step,ArrowRight:rail.offsetWidth+step};
    if(event.key==='Escape'&&drag)finish(false);
    else if(drag)return;
    else if(event.key==='Enter')reset();
    else if(Object.hasOwn(widths,event.key)){set(clamp(widths[event.key]));save();}
    else return;
    event.stopPropagation();
    event.preventDefault();
  });
}
