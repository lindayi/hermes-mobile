// Holds what the reader is looking at while content around it changes. The chat
// turns the browser's own scroll anchoring off, so each change does this itself.

// Remembers the first visible part, from the message down to the paragraph, so
// a change inside a long message is noticed too. Call the result to put it back.
export function holdPlace(messages) {
  const view=messages.getBoundingClientRect(),marks=[];
  let nodes=messages.children;
  for(let depth=0;depth<6 && nodes.length;depth++){
    const node=[...nodes].find(node=>{
      const box=node.getBoundingClientRect();
      return box.height && box.bottom>view.top && box.top<view.bottom && !node.matches('.turn-fold,.turn-kinds,.turn-failed,.live-activity-heading,.message-author');
    });
    if(!node)break;
    const top=node.getBoundingClientRect().top;marks.unshift({node,top});
    if(top>=view.top)break;
    nodes=node.children;
  }
  return ()=>{
    const mark=marks.find(({node})=>messages.contains(node) && node.getClientRects().length);
    if(mark)messages.scrollTop+=mark.node.getBoundingClientRect().top-mark.top;
    return !!mark;
  };
}

export const atBottom=messages=>messages.scrollHeight-messages.scrollTop-messages.clientHeight<100
  && !messages.ownerDocument.defaultView.getSelection()?.toString();

// A reader at the bottom stays there. Anyone else keeps their place.
export function keepPlace(messages,change) {
  const follow=atBottom(messages),release=follow?null:holdPlace(messages),result=change();
  if(follow)messages.scrollTop=messages.scrollHeight;else release();
  return result;
}
