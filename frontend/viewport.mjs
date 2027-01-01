// Viewport geometry and bounded in-app scrolling only: never focus, scroll the
// document, submit, or replace editor nodes.
export function observeViewport(root) {
 const win=root.ownerDocument.defaultView,vv=win.visualViewport;
 const properties=['--app-viewport-height','--app-viewport-top'];
 const previous=properties.map(name=>[name,root.style.getPropertyValue(name),root.style.getPropertyPriority(name)]);
 const attributes=['data-viewport','data-keyboard'].map(name=>[name,root.getAttribute(name)]);
 let frame=0,baseline=win.innerHeight,width=win.innerWidth,active=false,disposed=false,reading,pause=0;
 // The words at the top edge. Line breaks and an answer that grows do not change them.
 // Headings that float over the text are not what is being read.
 const floating='.turn-fold,.turn-kinds,.turn-failed,.live-activity-heading,.message-author,summary';
 const scrolls=node=>node.scrollHeight>node.clientHeight+1 && /auto|scroll/.test(win.getComputedStyle(node).overflowY);
 function first(count,test){let low=0,high=count;while(low<high){const middle=(low+high)>>1;if(test(middle))high=middle;else low=middle+1;}return low<count?low:-1;}
 function markWords(node,top){
  const doc=node.ownerDocument,walker=doc.createTreeWalker(node,4),texts=[],range=doc.createRange();
  while(walker.nextNode())if(walker.currentNode.length)texts.push(walker.currentNode);
  // A range that starts at the first word only gets taller, also over hidden spaces.
  const reaches=(text,end)=>{range.setEnd(text,end);return range.getBoundingClientRect().bottom>top+1;};
  if(!texts.length)return null;
  range.setStart(texts[0],0);const index=first(texts.length,k=>reaches(texts[k],texts[k].length));if(index<0)return null;
  const text=texts[index];range.setStart(text,0);const offset=first(text.length,k=>reaches(text,k+1));if(offset<0)return null;
  range.setStart(text,offset);return {text,offset,down:top-range.getBoundingClientRect().top};
 }
 function markReading(messages){
  const top=messages.getBoundingClientRect().top;let nodes=messages.children,mark=null;
  for(let depth=0;depth<6 && nodes.length;depth++){
   const node=[...nodes].find(node=>{const box=node.getBoundingClientRect();return box.height && box.bottom>top+1 && !node.matches(floating);});
   if(!node)break;
   const box=node.getBoundingClientRect();mark={node,part:(top-box.top)/box.height,gap:top-box.top};
   if(box.top>=top || scrolls(node))break;
   // Words beside a link or strong text have no element of their own, so their paragraph is the mark.
   if(node.matches('p,pre,h1,h2,h3,h4,h5,h6') || [...node.childNodes].some(child=>child.nodeType===3 && child.data.trim())){mark.words=markWords(node,top);break;}
   nodes=node.children;
  }
  return mark;
 }
 function toMark(messages,{node,part,gap,words}){
  const top=messages.getBoundingClientRect().top;
  if(words && node.contains(words.text) && words.offset<words.text.length){
   const range=node.ownerDocument.createRange();range.setStart(words.text,words.offset);range.setEnd(words.text,words.offset+1);
   const box=range.getBoundingClientRect();if(box.height){messages.scrollTop+=box.top+words.down-top;return;}
  }
  const box=node.getBoundingClientRect();
  messages.scrollTop+=box.top+(gap>0?part*box.height:gap)-top;
 }
 // Finding the words takes too long for each scroll event, so it waits for a pause.
 function markSoon(){
  win.clearTimeout(pause);
  pause=win.setTimeout(()=>{
   const node=reading?.node;
   if(active && node?.isConnected && !reading.mark && reading.width===node.clientWidth && reading.at===node.scrollTop)reading.mark=markReading(node);
  },100);
 }
 function rememberReading(event){
  const node=event.target;
  if(!node.matches?.('.messages'))return;
  // Reflow can dispatch scroll after a resize has already changed line wrapping.
  // Keep the pre-reflow intent until update applies the new viewport rectangle.
  // Height-only changes must still accept a newer intentional reader scroll.
  if(reading?.node===node && reading.width!==node.clientWidth)return;
  // Our own correction also sends a scroll event. The same words stay the mark, so turning back and forth does not drift.
  const same=reading?.node===node && reading.at===node.scrollTop && reading.mark;
  reading={node,width:node.clientWidth,height:node.clientHeight,follow:node.scrollHeight-node.clientHeight-node.scrollTop<100,at:node.scrollTop,mark:same || null};
  if(!same)markSoon();
 }
 function update() {
  frame=0;
  // A magnified viewport is not a keyboard. Preserve its unzoomed layout and native panning.
  if(Math.abs((vv?.scale ?? 1)-1)>.01)return;
  const height=Math.round(vv?.height ?? win.innerHeight),top=Math.max(0,Math.round(vv?.offsetTop ?? 0));
  if(!Number.isFinite(height) || height<=0 || !Number.isFinite(top))return;
  if(Math.abs(win.innerWidth-width)>80){baseline=win.innerHeight;width=win.innerWidth;}
  baseline=Math.max(baseline,height,win.innerHeight);
  const focused=root.ownerDocument.activeElement;
  const editable=root.contains(focused) && !focused.readOnly && !focused.disabled &&
   (focused.tagName==='TEXTAREA' || focused.isContentEditable ||
    (focused.tagName==='INPUT' && /^(text|search|email|url|tel|password|number)$/.test(focused.type)));
  // Read before changing geometry; the shell retains its last explicit height
  // even when window.resize has already updated dynamic viewport CSS units.
  const messages=root.querySelector('.messages'),scrollTop=messages?.scrollTop;
  const follow=messages && (reading?.node===messages && (reading.width!==messages.clientWidth || reading.height!==messages.clientHeight)
   ? reading.follow : messages.scrollHeight-messages.clientHeight-scrollTop<100);
  const shell=root.querySelector('.app-shell[data-wide]>.conversation') || root.querySelector('.app-shell'),composer=editable?focused.closest('.composer'):null;
  const composerBox=composer?.getBoundingClientRect(),shellBox=shell?.getBoundingClientRect();
  const revealComposer=composer && shell && (shell.scrollHeight-shell.clientHeight<2 ||
   (composerBox.top>=shellBox.top-1 && composerBox.bottom<=shellBox.bottom+1));
  const heightChanged=root.style.getPropertyValue(properties[0])!==`${height}px`;
  const topChanged=root.style.getPropertyValue(properties[1])!==`${top}px`;
  root.dataset.viewport='managed';
  // Keep controls stationary between pointerdown focusout and click. Only real
  // unzoomed viewport recovery dismisses a keyboard already observed as open.
  root.dataset.keyboard=(editable || root.dataset.keyboard==='open') && baseline-height>Math.max(150,baseline*.2)?'open':'closed';
  for(const [name,value] of [[properties[0],`${height}px`],[properties[1],`${top}px`]])
   if(root.style.getPropertyValue(name)!==value)root.style.setProperty(name,value);
  if(messages){
   // Focus can schedule an update between pointerdown and pointerup. Reconcile
   // reading position only for real geometry changes, not a focus-only frame.
   const turned=reading?.node===messages && reading.width!==messages.clientWidth && messages.contains(reading.mark?.node);
   if(heightChanged || topChanged || reading?.node!==messages || reading.width!==messages.clientWidth || reading.height!==messages.clientHeight){
    if(turned && !follow)toMark(messages,reading.mark);
    else messages.scrollTop=follow?messages.scrollHeight:scrollTop;
   }
   const same=turned && !follow || reading?.node===messages && reading.at===messages.scrollTop && reading.mark;
   reading={node:messages,width:messages.clientWidth,height:messages.clientHeight,follow,at:messages.scrollTop,mark:same?reading.mark:null};
   if(!same)markSoon();
  }
  // Only the bounded app scroller may move; never scrollIntoView/the document.
  // Do not pull a user who scrolled up to safety notices back to the composer.
  if(revealComposer && heightChanged){
   const box=composer.getBoundingClientRect();
   const target=box.height<=height?box:focused.getBoundingClientRect();
   const bounds=shell.getBoundingClientRect();
   if(target.bottom>bounds.bottom)shell.scrollTop+=target.bottom-bounds.bottom;
   else if(target.top<bounds.top)shell.scrollTop+=target.top-bounds.top;
  }
 }
 function schedule(){if(active && !frame)frame=win.requestAnimationFrame(update);}
 const events=[[vv,'resize'],[vv,'scroll'],[win,'resize'],[root,'focusin'],[root,'focusout']];
 function resume(){
  if(disposed)return;
  if(!active){active=true;for(const [target,name] of events)target?.addEventListener(name,schedule);root.addEventListener('scroll',rememberReading,true);}
  schedule();
 }
 function suspend(){
  active=false;win.cancelAnimationFrame(frame);frame=0;win.clearTimeout(pause);
  root.removeEventListener('scroll',rememberReading,true);
  for(const [target,name] of events)target?.removeEventListener(name,schedule);
 }
 win.addEventListener('pagehide',suspend);win.addEventListener('pageshow',resume);resume();
 return ()=>{
  if(disposed)return;disposed=true;suspend();
  win.removeEventListener('pagehide',suspend);win.removeEventListener('pageshow',resume);
  for(const [name,value,priority] of previous)if(value)root.style.setProperty(name,value,priority);else root.style.removeProperty(name);
  for(const [name,value] of attributes)if(value===null)root.removeAttribute(name);else root.setAttribute(name,value);
 };
}
