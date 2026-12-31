// A finished turn reads as one line and an answer. Steps are marked, never
// moved: background results and approvals are placed against the same nodes.
import {sameNode} from './chat-memory.mjs';
import {stepKinds} from './plain-words.mjs';

const STEPS='.tool-activity:not([hidden]),.activity-summary,.assistant-message[data-turn-step]';
const DONE=new Set(['completed','done']);

export function workedFor(started,finished) {
  if(![started,finished].every(Number.isFinite) || finished<started)return '';
  const total=Math.round(finished-started),hours=Math.floor(total/3600),minutes=Math.floor(total%3600/60),seconds=total%60;
  if(total<1)return 'less than 1s';
  return [hours && `${hours}h`,minutes && `${minutes}m`,!hours && seconds && `${seconds}s`].filter(Boolean).join(' ');
}

// What started each turn whose steps are open in a view.
export function openTurns(view) {
  return [...view.querySelectorAll('.turn-fold>button[aria-expanded=true]')].flatMap(({parentElement:bar})=>{
    let owner=bar.closest('.live-message') || bar.previousElementSibling;
    while(owner && !owner.matches('.live-message,[data-turn-start=true],.delegation-result'))owner=owner.previousElementSibling;
    return owner?[owner]:[];
  });
}

export function observeTurnFolds(messages,disclosure,current=()=>true) {
  const doc=messages.ownerDocument,win=doc.defaultView,folds=new Map(),failures=new Map(),runs=new WeakMap(),opened=new WeakSet();
  let frame=0,disposed=false,wanted=[];
  // Each turn is opened once. After that the reader decides.
  const wants=owner=>{
    const {historyId,historyRun}=owner.dataset;
    const at=wanted.findIndex(old=>historyId && old.dataset.historyId===historyId || historyRun && old.dataset.historyRun===historyRun || sameNode(messages,old)===owner);
    if(at>=0)wanted.splice(at,1);return at>=0;
  };
  const step=node=>node.matches(STEPS),shows=node=>node?.textContent.trim() || node?.querySelector('.model-image');

  function turns() {
    const found=[];let turn=null;
    for(const node of messages.children){
      if(node.matches('.live-message')){
        turn=null;
        if(runs.has(node))found.push({owner:node,run:runs.get(node),nodes:[...node.children],answer:node.querySelector(':scope > .message-body'),live:true});
      }else if(node.dataset.turnStart==='true')found.push(turn={owner:node,run:runs.get(node) || {},nodes:[]});
      // A finished subagent starts more work later. That work has its own line and time.
      else if(turn && node.matches('.delegation-result'))found.push(turn={owner:node,run:{},nodes:[]});
      else if(!node.matches('.turn-failed'))turn?.nodes.push(node);
    }
    return found;
  }
  // Only a turn with a final answer after its last step, and no other recorded outcome.
  function finished({run,nodes,answer,live}) {
    const steps=nodes.filter(step);
    answer=live?answer:nodes.findLast(node=>node.matches('.assistant-message:not([data-turn-step])'));
    if(!steps.length || run.error || run.status && !DONE.has(run.status) || !shows(live?answer:answer?.querySelector('.markdown'))
      || nodes.indexOf(answer)<nodes.lastIndexOf(steps.at(-1)) || steps.some(node=>node.querySelector('.tool-preview[data-status=running]')))return null;
    return {steps,answer};
  }
  const rowsOf=steps=>steps.flatMap(node=>[...node.querySelectorAll('.tool-preview')]);
  function label({owner,run},{steps,answer}) {
    let time=workedFor(run.started,run.finished);
    if(!time && run.started==null){
      // Without a run record, saved message times count only when they are in order.
      const at=node=>node.dataset.historyTime===undefined?NaN:Number(node.dataset.historyTime),start=at(owner),end=at(answer);
      const times=[start,...steps.map(at).filter(Number.isFinite),end];
      if(end-start>=1 && times.every((value,i)=>!i || value>=times[i-1]))time=workedFor(start,end);
    }
    const count=rowsOf(steps).length,words=`${count} step${count===1?'':'s'}`;
    return time?`Worked for ${time}${count?` · ${words}`:''}`:count?`Finished ${words}`:'Finished steps';
  }
  function reading(steps,following) {
    const selection=win.getSelection(),range=selection && !selection.isCollapsed && selection.rangeCount?selection.getRangeAt(0):null,view=messages.getBoundingClientRect();
    return steps.some(node=>{
      const box=node.getBoundingClientRect();
      return opened.has(node) || node.matches('.tool-activity[open]') || node.contains(doc.activeElement) || range?.intersectsNode(node)
        || !following && box.bottom>view.top && box.top<view.bottom;
    });
  }
  const show=fold=>{
    fold.button.setAttribute('aria-expanded',String(fold.open));fold.kinds.hidden=!fold.open || !fold.kinds.textContent;
    for(const node of fold.steps){node.toggleAttribute('data-step-folded',!fold.open);node.toggleAttribute('data-step-open',fold.open);}
  };
  const clear=nodes=>{for(const node of nodes){node.removeAttribute('data-step-folded');node.removeAttribute('data-step-open');}};
  // Once its place scrolls away, an open line floats while its steps are on
  // screen. It stays narrow so a step's own fold bar behind it is reachable,
  // and a very short view has no room for it.
  const stick=()=>{
    frame=0;if(disposed)return;
    const view=messages.getBoundingClientRect();
    for(const {bar,open,steps} of folds.values())bar.toggleAttribute('data-stuck',open && view.height>=240
      && bar.previousElementSibling.getBoundingClientRect().bottom<view.top && steps.at(-1).getBoundingClientRect().bottom>view.top+bar.offsetHeight);
  };
  const schedule=()=>{if(!disposed && !frame && [...folds.values()].some(fold=>fold.open))frame=win.requestAnimationFrame?.(stick) || 0;};
  function create(turn) {
    const name=doc.createElement('span'),button=doc.createElement('button'),bar=doc.createElement('div'),kinds=doc.createElement('p'),fold={bar,button,name,kinds,steps:[],open:false};
    kinds.className='turn-kinds';kinds.hidden=true;
    button.type='button';button.append(disclosure(),name);bar.className='turn-fold';bar.append(button);
    button.addEventListener('click',()=>{
      if(!current())return;
      const top=bar.getBoundingClientRect().top;fold.open=!fold.open;show(fold);stick();
      messages.scrollTop+=bar.getBoundingClientRect().top-top;
    });
    if(turn.live){turn.owner.querySelector(':scope > .message-author').after(bar,kinds);turn.owner.querySelector(':scope > .live-activity-heading').hidden=true;}
    return fold;
  }
  // A failed run says so in its own turn, after everything it did. A failed step alone does not.
  function showFailures(found) {
    const failed=new Set();
    for(const {owner,run,nodes,live} of found){
      if(run.status!=='failed')continue;
      failed.add(owner);
      let line=failures.get(owner);if(!line){line=doc.createElement('p');line.className='turn-failed';failures.set(owner,line);}
      const reason=typeof run.error==='string'?run.error.trim():'',words=reason?`This request failed. ${reason}`:'This request failed.';
      if(line.textContent!==words)line.textContent=words;
      const last=live?owner.lastElementChild:nodes.findLast(node=>node.matches('.tool-activity,.activity-summary,.assistant-message')) || owner;
      if(last!==line && last.nextElementSibling!==line)last.after(line);
    }
    for(const [owner,line] of failures)if(!failed.has(owner)){line.remove();failures.delete(owner);}
  }
  function refresh({older=null,following=true}={}) {
    const kept=new Set(),found=turns();showFailures(found);
    for(const turn of found){
      const done=finished(turn);if(!done)continue;
      let fold=folds.get(turn.owner);kept.add(turn.owner);
      if(!fold){
        fold=create(turn);folds.set(turn.owner,fold);
        fold.open=wants(turn.owner) || (older?done.steps.some(node=>!older.has(node)):!!turn.live && reading(done.steps,following));
      }
      if(!turn.live && !fold.bar.isConnected)done.steps[0].before(fold.bar,fold.kinds);
      clear(fold.steps.filter(node=>!done.steps.includes(node)));fold.steps=done.steps;
      const next=label(turn,done);if(fold.name.textContent!==next)fold.name.textContent=next;
      const kinds=stepKinds(rowsOf(done.steps).map(row=>({name:row.querySelector('.tool-name')?.textContent || '',status:row.dataset.status}))).join(' · ');
      if(fold.kinds.textContent!==kinds)fold.kinds.textContent=kinds;
      show(fold);
    }
    for(const [owner,fold] of folds)if(!kept.has(owner)){
      clear(fold.steps);fold.bar.remove();fold.kinds.remove();folds.delete(owner);
      const heading=owner.querySelector(':scope > .live-activity-heading');if(heading)heading.hidden=false;
    }
    stick();
  }
  // Holds the reader's place against the first thing on screen until released.
  function hold() {
    const view=messages.getBoundingClientRect(),anchor=[...messages.children].flatMap(node=>node.matches('.live-message')?[...node.children]:[node]).find(node=>{
      const box=node.getBoundingClientRect();return box.height && box.bottom>view.top && box.top<view.bottom && !node.matches('.live-activity-heading,.turn-fold,.turn-kinds,.turn-failed');});
    const top=anchor?.getBoundingClientRect().top;
    return ()=>{if(anchor?.getClientRects().length)messages.scrollTop+=anchor.getBoundingClientRect().top-top;};
  }
  const noteOpen=event=>{
    const card=event.target.closest?.('summary')?.parentElement;if(!card || !step(card))return;
    if(card.open)opened.delete(card);else opened.add(card);
  };
  const resized=[win,win.visualViewport].filter(Boolean);
  for(const target of resized)target.addEventListener('resize',schedule);
  messages.addEventListener('click',noteOpen,true);messages.addEventListener('scroll',schedule,{passive:true});
  return {refresh,hold,
    // Turns that were open before stay open, also those that are drawn later.
    restore(turns){wanted=[...turns];for(const [owner,fold] of folds)if(wants(owner)){fold.open=true;show(fold);}stick();},
    // What the server recorded about the turn a user message started.
    saved(node,item){if(node.dataset?.turnStart==='true' && (item.run_status || item.run_error))runs.set(node,{status:item.run_status,error:item.run_error,started:item.run_created_at,finished:item.run_updated_at});},
    // Steps a reader away from the bottom can see are never folded.
    finish(article,run,following){runs.set(article,run);refresh({following});},
    destroy(){
      disposed=true;win.cancelAnimationFrame?.(frame);for(const target of resized)target.removeEventListener('resize',schedule);
      messages.removeEventListener('click',noteOpen,true);messages.removeEventListener('scroll',schedule);
    }};
}
