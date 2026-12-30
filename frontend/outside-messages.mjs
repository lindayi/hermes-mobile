// Works out which saved messages are new to the open chat and where they belong.
// Messages from WhatsApp or the CLI join this way. It draws nothing itself.
export const MAX_PAGES=5;

const digest=text=>{let value=0;for(let i=0;i<text.length;i++)value=Math.imul(value,31)+text.charCodeAt(i)|0;return `${text.length}:${value}`;};
// Compression copies a message under a new ID. Role, time and words stay the same.
function names(item) {
  if(item.id==null)return [];
  const list=[`id:${item.id}`];
  if(Number.isFinite(item.timestamp)){
    if(typeof item.content==='string')list.push(`${item.role}:${item.timestamp}:${digest(item.content)}`);
    if(item.role==='tool' && item.tool_call_id)list.push(`call:${item.timestamp}:${item.tool_call_id}`);
  }
  return list;
}

export function trackSaved(messages) {
  const known=new Map(),stand=new Map();
  const shown=item=>{for(const name of names(item))if(known.has(name))return known.get(name);return undefined;};
  const has=item=>item.id==null || shown(item)!==undefined;
  const note=item=>{const id=shown(item) ?? String(item.id);for(const name of names(item))if(!known.has(name))known.set(name,id);};
  const starts=item=>item.role==='user' && item.kind!=='guidance';
  const top=node=>{while(node && node.parentElement!==messages)node=node.parentElement;return node;};
  return {
    note,has,hasId:id=>known.has(`id:${id}`),
    // True when these messages reach back to something the chat already shows.
    meets:(items,own)=>items.some(item=>item.id!=null && (shown(item)!==undefined || starts(item) && !!own(item))),
    // Groups of new messages, each with the part of the chat it comes after.
    // `own` gives the element of a turn this chat ran itself, which stands for all its messages.
    place(items,own) {
      const places=new Map(),groups=[];let after=null,group=null,mine=null,met=!known.size && !messages.querySelector('.message,.live-message');
      for(const node of messages.querySelectorAll('[data-history-id]'))places.set(node.dataset.historyId,top(node));
      for(const item of items){
        // Later work of a subagent starts from its result, not from a user message.
        if(starts(item))mine=has(item)?null:own(item);else if(item.kind==='delegation')mine=null;
        if(mine || has(item)){
          if(item.id!=null)note(item);
          const id=shown(item);if(mine && id!==undefined)stand.set(id,mine);
          after=stand.get(id) || places.get(id) || after;met=true;group=null;
        }else if(met){
          if(!group)groups.push(group={after,items:[]});
          group.items.push(item);
        }// Otherwise it is older than the chat on screen, which loads it from the top.
      }
      return groups;
    }};
}
