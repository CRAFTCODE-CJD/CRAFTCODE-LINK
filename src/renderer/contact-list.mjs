import {tr} from './locale.mjs';
const collator=new Intl.Collator('ru',{sensitivity:'base',numeric:true});
export function contactStatusLabel(contact){
  if(!contact?.online)return tr('Не в сети');
  const status=tr(contact.status==='busy'?'Занят':contact.status==='away'?'Отошёл':'В сети');
  return contact.inCall===true ? tr('Сейчас в звонке')+(contact.status==='busy'||contact.status==='away'?' · '+status:'') : status;
}
const norm=v=>String(v??'').normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/g,'е');
export function contactMatcher(query){
  const tokens=norm(query).trim().split(/\s+/).filter(Boolean);
  return contact=>{
    if(!tokens.length)return true;
    const text=[contact.name,contact.id,contact.alias].map(norm).join(' ');
    return tokens.every(token=>text.includes(token));
  };
}
export function selectContacts(items,{query='',filter='all',sort='available'}={}){
  const matches=contactMatcher(query);
  return items.filter(c=>{
    return matches(c) && (filter==='all'||filter==='online'&&c.online||filter==='favorite'&&c.favorite||filter==='waiting'&&c.state!=='friend');
  }).sort((a,b)=>(sort==='available'?Number(b.online)-Number(a.online)||Number(b.favorite)-Number(a.favorite):
    sort==='recent'?(b.lastCall||0)-(a.lastCall||0):0)||collator.compare(a.name,b.name)||a.id.localeCompare(b.id));
}
