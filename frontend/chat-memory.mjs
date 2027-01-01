// The last view of a few chats, so reopening one shows it at once. Memory only:
// nothing here is written to the device. A saved view is a copy without any
// handlers, and everything that could decide, stop, retry or send is taken out.
export const MAX_VIEWS=8,MAX_CHARS=300000,MAX_NODES=6000;
const ACTIONS='.approval-card,[data-needed],.notification-target,.notification-unavailable,form,input,textarea,select';
const PASSIVE='.message-copy,.copy-code,.model-image,.turn-fold>button,.turn-kinds>button,.turn-failed>button,.steps-earlier,button.file-chip';

function passive(node) {
  if(node.matches(ACTIONS))return null;
  for(const item of node.querySelectorAll(ACTIONS))item.remove();
  for(const item of [node,...node.querySelectorAll('*')]){
    if(item.matches('button')){
      // These keep their place, so the fresh view does not shift. The rest go.
      if(item.matches(PASSIVE))item.disabled=true;else{if(item===node)return null;item.remove();}
    }
    // Announcements were made when they were news.
    item.removeAttribute('id');item.removeAttribute('aria-live');if(item.getAttribute('role')==='status')item.removeAttribute('role');
    const source=item.matches('img')?item.getAttribute('src') || '':'';
    // A preview of an unsent photo is gone by then, and a large embedded picture would fill the memory.
    if(source.startsWith('blob:') || source.length>20000)item.removeAttribute('src');
  }
  return node;
}

export function createChatMemory(doc) {
  // A document of its own, where copied pictures do not load.
  const store=doc.implementation.createHTMLDocument(''),views=new Map();let account=null;
  const enter=owner=>{if(owner!==account){views.clear();account=owner;}};
  return {
    keep(owner,id,messages) {
      enter(owner);views.delete(id);
      const view=store.createElement('div');let chars=0,nodes=0;
      // From the newest back, so a very long chat keeps its end.
      for(let node=messages.lastElementChild;node;node=node.previousElementSibling){
        nodes+=node.getElementsByTagName('*').length+1;chars+=node.textContent.length;
        if(nodes>MAX_NODES || chars>MAX_CHARS)break;
        const copy=passive(store.importNode(node,true));if(copy)view.prepend(copy);
      }
      if(!view.childElementCount)return;
      views.set(id,view);
      while(views.size>MAX_VIEWS)views.delete(views.keys().next().value);
    },
    view(owner,id){enter(owner);const saved=views.get(id);return saved?doc.importNode(saved,true):null;},
    forget(id){views.delete(id);},
    clear(){views.clear();account=null;}
  };
}

// What the reader of a saved view is looking at, by the identity of the message.
// Null at the bottom, where the fresh view opens anyway.
export function readingMarks(view) {
  if(view.scrollHeight-view.scrollTop-view.clientHeight<100)return null;
  const box=view.getBoundingClientRect(),marks=[];
  for(const node of [...view.children].flatMap(node=>node.matches('.live-message')?[...node.children]:[node])){
    const place=node.getBoundingClientRect();
    if(place.height && place.bottom>box.top && place.top<box.bottom && marks.length<6)marks.push({node,offset:place.top-box.top});
  }
  return marks;
}

const kindOf=node=>['user-message','assistant-message'].find(name=>node.classList.contains(name)) || node.classList[0];
const wordsOf=node=>node.matches('.message')?node.querySelector('.markdown')?.textContent ?? '':null;

// The fresh node that shows the same thing. A finished live turn has other IDs once
// saved, and compression or a late save gives a saved message a new one.
export function sameNode(messages,node) {
  const {historyId,historyRun,historyTime,turnStart}=node.dataset,find=(selector,test)=>[...messages.querySelectorAll(selector)].find(test) || null;
  const ofRun=item=>item.dataset.historyRun===historyRun;
  const same=historyId && find('[data-history-id]',item=>item.dataset.historyId===historyId);if(same)return same;
  // Without its ID, a saved message must agree in more than its place.
  const agrees=item=>!historyId || kindOf(item)===kindOf(node) && wordsOf(item)===wordsOf(node) && (!historyRun || !item.dataset.historyRun || ofRun(item));
  if(historyRun && node.matches('.user-message')){
    const asked=find('.user-message[data-history-run]',item=>ofRun(item) && (!historyId || item.dataset.turnStart===turnStart && (turnStart || agrees(item))));
    if(asked || !historyId)return asked;
  }
  if(historyRun && node.matches('.message-body,.assistant-message[data-history-id]')){
    const live=find('.live-message',ofRun);if(live)return live.querySelector(':scope > .message-body');
    let item=find('[data-turn-start=true]',ofRun),answer=null;
    while((item=item?.nextElementSibling) && item.dataset.turnStart!=='true')if(item.matches('.assistant-message') && agrees(item))answer=historyId?item:item.querySelector('.markdown') || item;
    if(answer || !historyId)return answer;
  }
  return historyTime?find('[data-history-time]',item=>item.dataset.historyTime===historyTime && item.classList[0]===node.classList[0] && agrees(item)):null;
}

// Puts the reader of the saved view back where they were. False when that part is not there.
export function restoreMarks(messages,marks) {
  for(const {node,offset} of marks){
    const found=sameNode(messages,node);if(!found?.getClientRects().length)continue;
    messages.scrollTop+=found.getBoundingClientRect().top-messages.getBoundingClientRect().top-offset;
    return true;
  }
  return false;
}

// The result gives the same parts of the fresh view the open state they have here.
// A running turn is drawn later, so what was not found yet can be asked for again.
export function watchOpened(view) {
  let left=[...view.querySelectorAll('details')];
  const parts=root=>[root,...root.querySelectorAll('details')].filter(item=>item.matches('details'));
  return messages=>{
    left=left.filter(node=>{
      const owner=node.closest('[data-history-id]') || node,fresh=sameNode(messages,owner);if(!fresh)return true;
      const target=parts(fresh)[parts(owner).indexOf(node)];if(target && target.open!==node.open)target.open=node.open;
      return false;
    });
  };
}
