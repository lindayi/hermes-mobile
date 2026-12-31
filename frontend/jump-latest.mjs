// A way back for a reader who left the bottom. Only a press ever scrolls.
const MESSAGES='.message,.activity-summary,.background-result,.clarification-card';
const NEAR=100; // The distance at which the chat itself follows new text.

export function observeLatest(messages,button,icon,current=()=>true) {
  const doc=messages.ownerDocument,win=doc.defaultView;
  let frame=0,disposed=false,approval=null;
  const away=()=>messages.scrollHeight-messages.scrollTop-messages.clientHeight>=NEAR;
  // A running answer is a message once it has words. The reader's own guidance and the
  // steps of a finished turn are not news.
  const counts=node=>!node.matches('.live-message,[data-guidance-key],[data-step-folded],[data-step-open]') || node.matches('.live-message') && [node.querySelector(':scope > .message-body')].some(body=>body?.textContent.trim() || body?.querySelector('.model-image'));
  const units=root=>[root,...root.querySelectorAll(MESSAGES)].filter(node=>node.matches?.(MESSAGES) && node.dataset.read!=='true' && counts(node));
  const unread=()=>units(messages);
  const read=root=>{for(const node of units(root))node.dataset.read='true';};
  const hiddenApproval=()=>{
    const cards=messages.querySelectorAll('.approval-card[data-needed=true]');if(!cards.length)return null;
    const view=messages.getBoundingClientRect();
    return [...cards].find(card=>{const box=card.getBoundingClientRect();return Math.min(box.bottom,view.bottom)-Math.max(box.top,view.top)<Math.min(44,box.height);}) || null;
  };
  const update=()=>{
    frame=0;if(disposed || !current())return;
    const left=away();if(!left)read(messages);
    approval=hiddenApproval();
    const count=left?unread().length:0;
    const kind=approval?'approval':left?'latest':'',text=approval?'Approval needed':count?`${count>99?'99+':count} new`:'Latest';
    const name=approval?text:`Jump to latest${count?`, ${text} message${count===1?'':'s'}`:''}`;
    const up=!!approval && approval.getBoundingClientRect().top<messages.getBoundingClientRect().top,face=kind && `${name}${up}`;
    if(button.dataset.face!==face){
      // A hidden button has no words, so it adds nothing to the page text.
      button.dataset.face=face;button.setAttribute('aria-label',name);
      button.replaceChildren(...(kind?[icon(up?'up':'down'),doc.createTextNode(text)]:[]));
    }
    button.dataset.kind=kind;button.hidden=!kind;
  };
  const schedule=()=>{
    if(disposed || frame)return;
    if(win.requestAnimationFrame)frame=win.requestAnimationFrame(update);else update();
  };
  function showApproval(card) {
    const view=messages.getBoundingClientRect(),box=card.getBoundingClientRect();
    // Keep clear of the sticky Activity bar above and of this button below.
    const bar=card.parentElement.querySelector(':scope > .live-activity-heading')?.offsetHeight || 0,top=view.top+bar,space=view.height-bar-button.offsetHeight-16;
    messages.scrollTop+=box.height>space?box.top-top:box.top+box.height/2-top-space/2;
  }
  const press=()=>{
    const card=approval?.isConnected && approval.dataset.needed==='true'?approval:null,focused=doc.activeElement;
    if(card)showApproval(card);else messages.scrollTop=messages.scrollHeight;
    // The button may hide now, so a keyboard user continues from where they landed.
    if(focused===button || card && focused===doc.body){
      if(card)card.focus({preventScroll:true});
      else{messages.tabIndex=-1;messages.focus({preventScroll:true});messages.addEventListener('blur',()=>messages.removeAttribute('tabindex'),{once:true});}
    }
    win.cancelAnimationFrame?.(frame);update();
  };
  // Pressing must not take focus from the message box and close the keyboard.
  const keepFocus=event=>event.preventDefault();
  const changes=new win.MutationObserver(schedule),resized=[win,win.visualViewport].filter(Boolean);
  button.addEventListener('click',press);button.addEventListener('mousedown',keepFocus);
  for(const target of resized)target.addEventListener('resize',schedule);
  messages.addEventListener('scroll',schedule,{passive:true});messages.addEventListener('load',schedule,true);
  changes.observe(messages,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['open','hidden','data-needed','data-step-folded']});
  read(messages);schedule();
  return {read,destroy(){
    if(disposed)return;disposed=true;win.cancelAnimationFrame?.(frame);changes.disconnect();
    for(const target of resized)target.removeEventListener('resize',schedule);
    button.removeEventListener('click',press);button.removeEventListener('mousedown',keepFocus);
    messages.removeEventListener('scroll',schedule);messages.removeEventListener('load',schedule,true);
  }};
}
