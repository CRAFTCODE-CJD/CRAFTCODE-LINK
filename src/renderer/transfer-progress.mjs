import {language,tr} from './locale.mjs';

const precision=new Intl.NumberFormat(language,{maximumFractionDigits:1});
export function fileSize(bytes){
  const units=[tr('Б'),tr('КиБ'),tr('МиБ'),tr('ГиБ')];
  const size=Math.max(0,Number(bytes)||0);
  const i=Math.min(3,Math.max(0,Math.floor(Math.log(size||1)/Math.log(1024))));
  return precision.format(size/1024**i)+' '+units[i];
}
function transferParts(done,total,rate,showTime){
  const pos=Math.min(total,Math.max(0,done||0));
  const amount=[Math.floor(pos*100/Math.max(total,1))+'%',' · ',fileSize(pos),' / ',fileSize(total)];
  if(!(rate>0))return amount;
  const seconds=Math.ceil((total-pos)/rate);
  const two=n=>String(n).padStart(2,'0');
  const eta=seconds>=3600?Math.floor(seconds/3600)+':'+two(Math.floor(seconds/60)%60):Math.floor(seconds/60);
  amount.push(' · ',fileSize(rate)+tr('/с'));
  if(showTime&&seconds>0&&total>=1024**2)amount.push(' · ','≈ '+eta+':'+two(seconds%60));
  return amount;
}
export function transferText(done,total,rate,showTime=true){
  return transferParts(done,total,rate,showTime).join('');
}
function documentProgress(line,parts){
  // Keep the text (and copy/paste) identical to transferText. Only update
  // the changed values as bytes arrive, wrapping between complete units.
  if(line.childNodes.length!==parts.length){
    line.replaceChildren(...parts.map((text,i)=>i%2?document.createTextNode(text):document.createElement('span')));
  }
  for(let i=0;i<parts.length;i+=2){
    const value=line.childNodes[i];
    if(value.textContent!==parts[i])value.textContent=parts[i];
  }
}
export function transferMeter(container,done,total,rate,label){
  let meter=container.querySelector('progress');
  if(!meter){
    container.classList.add('chat-transfer');
    meter=document.createElement('progress');container.append(meter,document.createElement('small'));
  }
  meter.max=Math.max(total,1);meter.value=done||0;meter.setAttribute('aria-label',label);
  if(container.classList.contains('document-progress'))documentProgress(container.lastElementChild,transferParts(done,total,rate,true));
  else container.lastElementChild.textContent=transferText(done,total,rate);
}
