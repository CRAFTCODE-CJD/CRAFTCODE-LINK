// Original vector panoramas. Each scene is built once, with no user strings in the SVG.
const panoramas=new Map();
const skies=[
  ['151c47','694581','ec7971','ffc787','402950','181e42','0c122a'],
  ['041e39','146477','2cbba6','e0edb0','116674','154257','061c36'],
  ['171135','753051','fa655d','ffce8f','a23d5b','592244','210f30'],
  ['0f2144','224b88','78d8f6','fedec4','5075a6','23416a','0e1e40'],
  ['16173f','533582','ce79cb','ffcd94','693a85','352459','120f33']
];
export function panorama(scene){
  if(panoramas.has(scene))return panoramas.get(scene);
  const c=skies[scene];
  let seed=scene+3021;
  const rand=n=>{seed=seed*16807%2147483647;return Math.floor(n*seed/2147483647);};
  const paint=color=>'fill="'+(typeof color==='number'?'#'+c[color]:color)+'"';
  const path=(d,color,alpha=1)=>'<path d="'+d+'" '+paint(color)+' opacity="'+alpha+'"/>';
  const stroke=(d,color,width=1)=>'<path d="'+d+'" stroke="'+color+'" stroke-width="'+width+'" fill="none"/>';
  const dot=(x,y,r,color)=>'<circle cx="'+x+'" cy="'+y+'" r="'+r+'" '+paint(color)+'/>';
  const sky=c.slice(0,4).map((tone,i)=>'<stop offset="'+[0,.31,.52,.67][i]+'" stop-color="#'+tone+'"/>').join('');
  const sx=scene===0?1130:1040,sy=scene===0?380:365;
  let svg='<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900">'+
    '<defs><linearGradient id="sky" x2="0" y2="1">'+sky+'</linearGradient>'+
    '<linearGradient id="disc" x2="0" y2="1"><stop stop-color="#fffdec"/><stop offset="1" stop-color="#ffbf90" stop-opacity=".38"/></linearGradient>'+
    '<radialGradient id="halo"><stop stop-color="#fff2b6" stop-opacity=".82"/><stop offset="1" stop-color="#ffb5a6" stop-opacity="0"/></radialGradient>'+
    '<pattern id="windows" width="22" height="32" patternUnits="userSpaceOnUse"><path fill="#ffcc96" d="M1 3h7v2H1zM14 12h4v2h-4zM7 25h5v2H7z"/></pattern>'+
    '</defs><path fill="url(#sky)" d="M0 0H1600V900H0z"/>';
  let stars='';
  for(let i=0;i<165;i++)stars+='M'+rand(1600)+' '+rand(390)+'h'+(1+rand(3))+'v2h-2z';
  svg+=path(stars,'#fff',.55)+dot(sx,sy,450,'url(#halo)')+dot(sx,sy,scene===0?149:99,'url(#disc)');
  if(scene===4||scene===1){
    svg+='<ellipse cx="1040" cy="365" rx="208" ry="25" transform="rotate(-24 1040 365)" fill="none" stroke="#fff4dd" stroke-width="8" opacity=".47"/>';
    svg+=dot(1260,205,20,'#fffad9');
  }
  for(let i=0;i<17;i++){
    const x=rand(1540),y=230+rand(230),w=rand(220)+50;
    svg+=path('M'+x+' '+y+'l'+w+' -7 -12 4 120 -1 -168 6z','#fff6db',.15);
  }
  const ridge=(y,amplitude,color,opacity)=>{
    let d='M0 900';
    for(let i=0;i<=100;i++){
      const level=y+Math.sin(i*.22)*amplitude+Math.sin(i*.71)*amplitude*.45+rand(25);
      d+='L'+i*16+' '+Math.round(level);
    }
    return path(d+'V900Z',color,opacity);
  };
  svg+=ridge(470,57,4,.42)+ridge(540,33,4,.59);
  if(scene===0){
    // A dusk harbour. The tall spire stays above the console's game rail.
    for(let row=0;row<3;row++){
      let towers='',trim='',lights='',spires='';
      for(let x=0;x<1600;){
        const w=17+rand(20+row*24),h=40+rand(124),y=570+row*80-h;
        towers+='M'+x+' '+y+'h'+w+'V900H'+x+'Z';
        if(rand(2))spires+='M'+(x+6)+' '+y+'v-'+(15+rand(44));
        trim+='M'+x+' '+y+'h'+w+'v4H'+x+'z';
        if(row&&rand(3))lights+='M'+(x+5)+' '+(y+10)+'h'+(w-10)+'v'+(h-10)+'h-'+(w-10)+'z';
        x+=w+rand(6);
      }
      svg+=path(towers,4+row,.84)+stroke(spires,'#'+c[4+row],2)+path(trim,'#ffa486',.52)+path(lights,'url(#windows)',.66);
    }
    svg+=path('M1240 706V336h10v-26l22-15 19 15v20h14v367zM1328 718V402h42v308zM893 702V378l37-21v349z',5);
    svg+=path('M1256 345h35v277h-35zM1333 420h31v208h-31zM901 390h26v190h-26z','url(#windows)',.83);
    svg+=stroke('M1273 319v-92m-8 100v-63m25 70v-51M915 393v-91','#292445',3)+dot(1273,227,4,'#ffd3a0');
    svg+=path('M1239 335h68v5h-68zM892 378l39-22v7l-39 21z','#ffbd92');
    svg+=path('M0 704Q878 671 1600 702V900H0Z',4);
    let wave='';for(let i=0;i<120;i++)wave+='M'+rand(1600)+' '+(694+rand(158))+'h'+(3+rand(73));
    svg+=stroke(wave,'#ffa78670',2);
    svg+=stroke('M0 659Q618 715 1000 518Q1300 776 1600 440','#151730',5);
    svg+=path('M0 653l1600 20v16L0 675zM986 731V507h21v229zM1490 804V522h29v282z',6);
    svg+=stroke('M0 649L1600 669','#ffbb81',3);
  }else if(scene===3){
    svg+=path('M0 562H1600V900H0Z',5);
    let water='';for(let i=0;i<180;i++)water+='M'+rand(1600)+' '+(563+rand(291))+'h'+rand(97);
    svg+=stroke(water,'#afe7fd70',3);
    svg+=path('M650 570l409-32 119 27 100-31 94-6 233-102v481H1281l-176-258 175-72z',6);
    svg+=path('M1210 554l12-129h26l14 129zM1211 428v-7h48v7zM1213 395l22-18 25 18z',6);
    svg+=path('M1219 419v-21h32v21zM1220 409L829 460l14 11z','#fff4bd')+dot(1236,409,80,'url(#halo)');
  }else{
    svg+=ridge(593,75,5,.9)+ridge(689,92,6,1);
    if(scene===4){
      svg+=path('M592 712L965 406l-79 112 71-28 33 33-9-66 190-207 246 393 162-64v341H592Z',5);
      svg+=path('M1171 250l-58 110 67 72-61-29-53 53 24-45-84 56zM965 406l-58 89-79 29z','#fbcaed',.89);
      svg+=path('M1171 250l153 279-94-80-41 19 24-55-41-49z','#b58ddf');
      svg+=ridge(723,66,6,1);
    }
    if(scene===2){
      svg+=path('M1330 720V390l15-11v-87l9-80 17-28 12 135 22 40 14 219 60 17 95 120zM1173 620l6-139 14-17 9-103 10 126 27 28 9 120z',5);
      svg+=path('M1369 194l-9 122-9 60-7 11 8-93zM1202 361l-10 118 10-19z','#ffaf79');
    }
    let forest='';
    for(let i=0;i<135;i++){
      const x=rand(1600),y=Math.round(745+73*Math.sin(x/110)),height=rand(68)+17;
      forest+='M'+x+' '+(y-height)+'l-'+Math.round(height*.19)+' '+height+'h'+Math.round(height*.38)+'z';
    }
    svg+=path(forest,6);
  }
  svg+=path('M0 588l320 119 510 36 168 75 330-54 272-123v259H0z',6);
  for(let i=0;i<6;i++)svg+=stroke('M'+(861+rand(190))+' '+(227+rand(113))+'q8-2 14 5q5-10 14-10','#252642',2);
  const url='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg+'</svg>');
  panoramas.set(scene,url);return url;
}
