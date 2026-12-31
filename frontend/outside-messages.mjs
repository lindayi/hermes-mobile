// Works out which saved messages are new to the open chat and where they belong.
// Messages from WhatsApp or the CLI join this way. It draws nothing itself.
export const MAX_PAGES=5;

// Compression copies a message under a new ID. Nothing else that the server
// returns changes, so all of it is compared, as it is and not as a checksum.
// _native_rewrites in backend/native_catalog.py uses the same rule.
const FIELDS=['content','tool_call_id','tool_name'];
const calls=item=>item.tool_calls?.length?JSON.stringify(item.tool_calls):'';
const equal=(one,other)=>FIELDS.every(name=>(one[name] ?? null)===(other[name] ?? null)) && calls(one)===calls(other);

export function trackSaved(messages) {
  const known=new Map(),drawn=new Map(),stand=new Map();let count=0;
  const moment=item=>`${item.role}:${item.timestamp}`;
  // Only a message with a time or without an ID can be told by its content.
  const telling=item=>Number.isFinite(item.timestamp) || item.id==null;
  const note=item=>{
    if(item.id!=null && known.has(String(item.id)))return;
    const id=String(item.id ?? `none:${count}`);count++;
    if(item.id!=null)known.set(id,id);
    if(telling(item))drawn.set(moment(item),[...(drawn.get(moment(item)) || []),{id,item}]);
  };
  // Which of these the chat already shows, and under which ID. Each message on screen
  // stands for one of them: the same word can really be sent twice in one second.
  const match=items=>{
    const found=new Map(),taken=new Set();
    for(const item of items){const id=item.id==null?undefined:known.get(String(item.id));if(id!==undefined){found.set(item,id);taken.add(id);}}
    // From the newest back, because the oldest may be further up than the screen reaches.
    for(const item of [...items].reverse()){
      if(found.has(item) || !telling(item))continue;
      const copy=drawn.get(moment(item))?.findLast(({id,item:other})=>!taken.has(id) && equal(other,item));
      if(copy){found.set(item,copy.id);taken.add(copy.id);}
    }
    return found;
  };
  const starts=item=>item.role==='user' && item.kind!=='guidance';
  const top=node=>{while(node && node.parentElement!==messages)node=node.parentElement;return node;};
  return {
    note,hasId:id=>known.has(String(id)),size:()=>count,
    // True when these messages reach back to something the chat already shows.
    meets:(items,own)=>{const found=match(items);return items.some(item=>found.has(item) || starts(item) && !!own(item));},
    // Groups of new messages, each with the part of the chat it comes after.
    // `own` gives the element of a turn this chat ran itself, which stands for all its messages.
    // `first` is the position of these messages in the saved history and `oldest` that of
    // the oldest one on screen. `sent` has the messages without an outcome and their times.
    // `covers` tells if a message belongs to an own turn, or undefined when that is not known.
    // Every message is known, part of an own turn, older than the screen, or in a group.
    place(items,own,{first=0,oldest=0,sent=new Map(),covers=()=>undefined}={}) {
      const found=match(items),places=new Map(),groups=[],kids=[...messages.children].filter(node=>!node.matches('.empty'));
      let slot=null,mine=null,past=null,met=false,position=first,early=[];
      for(const node of messages.querySelectorAll('[data-history-id]'))places.set(node.dataset.historyId,top(node));
      const anchored=node=>node.dataset.historyId || node.dataset.historyRun;
      // History says nothing about an uncertain message, so there the time decides. A turn stays together.
      const pass=item=>{for(let next=slot;next<kids.length && !anchored(kids[next]);next++)if(sent.has(kids[next]) && item.timestamp>=sent.get(kids[next]))slot=next+1;};
      const put=item=>{if(groups.at(-1)?.slot!==slot)groups.push({slot,after:kids[slot-1] || null,items:[]});groups.at(-1).items.push(item);};
      // New messages before everything that is known go in front of it.
      const lead=end=>{
        if(!early.length)return;
        slot=end;while(sent.has(kids[slot-1]))slot--;
        early.forEach((item,i)=>{if(!i || starts(item))pass(item);put(item);});early=[];
      };
      for(const item of items){
        const at=position;if(item.kind!=='guidance')position++;// guidance is not counted by the server
        // Later work of a subagent starts from its result, not from a user message.
        if(starts(item)){mine=found.has(item)?null:own(item);past=stand.get(found.get(item)) || null;}else if(item.kind==='delegation')mine=past=null;
        // An own turn stands for what was saved in its time, also when it was matched before
        // and its answer has a new ID now. Anything after its end is new.
        const turn=mine && (starts(item) || covers(mine,item)!==false)?mine:!found.has(item) && past && covers(past,item)===true?past:null;
        if(turn || found.has(item)){
          met=true;const id=found.get(item) ?? String(item.id);
          if(found.has(item)){if(item.id!=null)known.set(String(item.id),id);}else note(item);
          if(turn)stand.set(id,turn);
          const node=stand.get(id) || places.get(id),index=kids.indexOf(node);if(index<0)continue;
          // An own turn is named by its end, so go back to its question.
          const asked=turn?kids.slice(0,index+1).findLastIndex(kid=>kid.dataset.turnStart==='true'):-1;
          lead(asked<0?index:asked);slot=index+1;
        }else if(slot!==null){if(starts(item))pass(item);put(item);}
        else if(met || at>=oldest)early.push(item);
        // Otherwise the reader gets it with the older messages, from the top.
      }
      lead(kids.length);
      return groups;
    }};
}
