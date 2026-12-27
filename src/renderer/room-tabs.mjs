// The room and Settings share the same fields, saved values and handlers.
// The dialog itself stays at home, so no other preference is inside the call.
export function roomTabs({$,chat,play,stream}){
  const tabs=[$('chatHeading'),$('playTab'),$('studioTab')];
  const dock=$('studioDock'),pane=$('pref-stream'),close=$('closeSettingsDialog');
  const paneHome=document.createComment('stream preferences'),closeHome=document.createComment('settings close');
  pane.before(paneHome);close.before(closeHome);
  const heading=tabs[0].parentElement;
  for(const [index,fn] of [chat,play,stream].entries())tabs[index].onclick=()=>fn();
  heading.onkeydown=e=>{
    if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
    const available=tabs.filter(tab=>!tab.hidden&&!tab.disabled);
    const current=available.indexOf(e.target);
    if(current===-1)return;
    e.preventDefault();
    const step=e.key==='ArrowRight'?1:-1;
    const next=e.key==='Home'?0:e.key==='End'?available.length-1:(current+step+available.length)%available.length;
    available[next].click();
  };
  function select(id){
    const studio=id==='studioTab',playing=id==='playTab';
    if(studio&&dock.hidden){
      dock.append(pane);pane.hidden=false;
      $('playClose').after(close);
    }else if(!studio&&!dock.hidden){
      paneHome.after(pane);closeHome.after(close);
      $('studioLive').hidden=true;
    }
    for(const tab of tabs){
      const selected=tab.id===id;
      tab.setAttribute('aria-selected',String(selected));
      tab.tabIndex=selected?0:-1;
      $(tab.getAttribute('aria-controls')).hidden=!selected;
    }
    $('playDialog').toggleAttribute('open',playing);
    $('closeRoomChat').hidden=id!=='chatHeading';
    $('playClose').hidden=!playing;
    $('playBtn').setAttribute('aria-expanded',String(playing));
    $('studioBtn').setAttribute('aria-expanded',String(studio));
  }
  return {select};
}
