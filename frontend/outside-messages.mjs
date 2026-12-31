// Works out which saved messages are new to the open chat and where they belong.
// Messages from WhatsApp or the CLI join this way. It draws nothing itself.
export const MAX_PAGES=5;

function names(item) {
  if(item.id==null)return [];
  const list=[`id:${item.id}`];
  if(Number.isFinite(item.timestamp) && item.role==='tool' && item.tool_call_id)list.push(`call:${item.timestamp}:${item.tool_call_id}`);
  return list;
}

export function trackSaved(messages) {
  const known=new Map(),copies=new Map(),stand=new Map();
  // Compression copies a message under a new ID. Role, time and words stay the same.
  // The words are compared as they are: a checksum can be equal for different ones.
  const moment=item=>item.id!=null && Number.isFinite(item.timestamp) && typeof item.content==='string'?`${item.role}:${item.timestamp}`:null;
  const shown=item=>{for(const name of names(item))if(known.has(name))return known.get(name);return copies.get(moment(item))?.get(item.content);};
  const has=item=>item.id==null || shown(item)!==undefined;
  const note=item=>{
    const id=shown(item) ?? String(item.id),at=moment(item);for(const name of names(item))if(!known.has(name))known.set(name,id);
    if(at){if(!copies.has(at))copies.set(at,new Map());if(!copies.get(at).has(item.content))copies.get(at).set(item.content,id);}
  };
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
