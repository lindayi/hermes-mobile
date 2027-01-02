// A finished turn reads as one line and an answer. Steps are marked, never
// moved: background results and approvals are placed against the same nodes.
import {sameNode} from './chat-memory.mjs';
import {stepKinds} from './plain-words.mjs';

const STEPS='.tool-activity:not([hidden]),.activity-summary,.assistant-message[data-turn-step]';
const DONE=new Set(['completed','done']);
const RECENT=3; // The steps of an unfolded turn that always show.

export function workedFor(started,finished) {
  if(![started,finished].every(Number.isFinite) || finished<started)return '';
  const total=Math.round(finished-started),hours=Math.floor(total/3600),minutes=Math.floor(total%3600/60),seconds=total%60;
  if(total<1)return 'less than 1s';
  return [hours && `${hours}h`,minutes && `${minutes}m`,!hours && seconds && `${seconds}s`].filter(Boolean).join(' ');
}

// What started each turn whose steps are open in a view.
export function openTurns(view) {
  return [...view.querySelectorAll('.turn-fold>button[aria-expanded=true],.steps-earlier[aria-expanded=true]')].flatMap(button=>{
    const earlier=button.matches('.steps-earlier'),line=earlier?button:button.parentElement;
    let owner=line.closest('.live-message') || line.previousElementSibling;
    while(owner && !owner.matches('.live-message,[data-turn-start=true],.delegation-result'))owner=owner.previousElementSibling;
    // Without the start of its turn, the first step stands for it.
    owner ||= earlier?line.nextElementSibling:null;
    return owner?[{owner,every:earlier || line.nextElementSibling?.dataset.every==='true'}]:[];
  });
}

export function observeTurnFolds(messages,disclosure,current=()=>true,tryAgain=null,icon=null) {
  const doc=messages.ownerDocument,win=doc.defaultView,folds=new Map(),failures=new Map(),runs=new WeakMap(),trims=new Map();
  let frame=0,disposed=false,wanted=[];
  // Each turn is opened once. After that the reader decides.
  const wants=owner=>{
    const {historyId,historyRun}=owner.dataset;
    const at=wanted.findIndex(({owner:old})=>historyId && old.dataset.historyId===historyId || historyRun && old.dataset.historyRun===historyRun || sameNode(messages,old)===owner);
    return at>=0?wanted.splice(at,1)[0]:null;
  };
  const step=node=>node.matches(STEPS),shows=node=>node?.textContent.trim() || node?.querySelector('.model-image');

  function turns() {
    const found=[];let turn=null;
    for(const node of messages.children){
      if(node.matches('.live-message')){
        turn=null;
        found.push({owner:node,run:runs.get(node) || {},running:!runs.has(node),nodes:[...node.children],answer:node.querySelector(':scope > .message-body'),live:true});
      }else if(node.dataset.turnStart==='true')found.push(turn={owner:node,run:runs.get(node) || {},nodes:[]});
      // A finished subagent starts more work later. That work has its own line and time.
      else if(turn && node.matches('.delegation-result'))found.push(turn={owner:node,run:{},nodes:[]});
      else if(!node.matches('.turn-failed')){
        // The start of this turn is on an older page, so it has no line of its own yet.
        if(!turn && step(node))found.push(turn={owner:node,run:{},nodes:[],partial:true});
        turn?.nodes.push(node);
      }
    }
    return found;
  }
  // A turn that failed, or one with a final answer after its last step and no other recorded outcome.
  function finished({run,nodes,answer,live,running,partial}) {
    const steps=nodes.filter(step);
    if(running || partial || !steps.length || steps.some(node=>node.querySelector('.tool-preview[data-status=running]')))return null;
    if(run.status==='failed')return {steps,answer:null};
    answer=live?answer:nodes.findLast(node=>node.matches('.assistant-message:not([data-turn-step])'));
    if(run.error || run.status && !DONE.has(run.status) || !shows(live?answer:answer?.querySelector('.markdown'))
      || nodes.indexOf(answer)<nodes.lastIndexOf(steps.at(-1)))return null;
    return {steps,answer};
  }
  const rowsOf=steps=>steps.flatMap(node=>[...node.querySelectorAll('.tool-preview')]);
  function label({owner,run},{steps,answer}) {
    let time=workedFor(run.started,run.finished);
    if(!time && run.started==null && answer){
      // Without a run record, saved message times count only when they are in order.
      const at=node=>node.dataset.historyTime===undefined?NaN:Number(node.dataset.historyTime),start=at(owner),end=at(answer);
      const times=[start,...steps.map(at).filter(Number.isFinite),end];
      if(end-start>=1 && times.every((value,i)=>!i || value>=times[i-1]))time=workedFor(start,end);
    }
    const count=rowsOf(steps).length,words=`${count} step${count===1?'':'s'}`;
    return time?`Worked for ${time}${count?` · ${words}`:''}`:count?`Finished ${words}`:'Finished steps';
  }
  // What the reader has on screen, selected or in focus.
  function watcher() {
    const selection=win.getSelection(),range=selection && !selection.isCollapsed && selection.rangeCount?selection.getRangeAt(0):null,view=messages.getBoundingClientRect();
    return (node,following=false)=>{
      if(node.contains(doc.activeElement) || range?.intersectsNode(node))return true;
      if(following)return false;
      const box=node.getBoundingClientRect();return box.height>0 && box.bottom>view.top && box.top<view.bottom;
    };
  }
  function reading(steps,following) {const watched=watcher();return steps.some(node=>watched(node,following));}
  const show=fold=>{
    // Without a count there is nothing between the line and the notes.
    const counted=!!fold.words.textContent,every=fold.open && (fold.every || !counted);fold.shown=every;
    fold.button.setAttribute('aria-expanded',String(fold.open));fold.kinds.hidden=!fold.open || !counted;
    fold.kinds.dataset.every=String(fold.every);fold.each.textContent=every?'Hide the steps':'Show each step';
    for(const node of fold.steps){node.toggleAttribute('data-step-folded',!every);node.toggleAttribute('data-step-open',every);}
  };
  const clear=nodes=>{for(const node of nodes){node.removeAttribute('data-step-folded');node.removeAttribute('data-step-open');}};
  // Once its place scrolls away, an open line floats while its steps are on
  // screen. It stays narrow so a step's own fold bar behind it is reachable,
  // and a very short view has no room for it.
  const stick=()=>{
    frame=0;if(disposed)return;
    const view=messages.getBoundingClientRect();
    for(const {bar,shown,steps} of folds.values())bar.toggleAttribute('data-stuck',shown && view.height>=240
      && bar.previousElementSibling.getBoundingClientRect().bottom<view.top && steps.at(-1).getBoundingClientRect().bottom>view.top+bar.offsetHeight);
  };
  const schedule=()=>{if(!disposed && !frame && [...folds.values()].some(fold=>fold.open))frame=win.requestAnimationFrame?.(stick) || 0;};
  function create(turn) {
    const name=doc.createElement('span'),button=doc.createElement('button'),bar=doc.createElement('div'),kinds=doc.createElement('div'),words=doc.createElement('ul'),each=doc.createElement('button'),fold={bar,button,name,kinds,words,each,steps:[],open:false,every:false,shown:false};
    kinds.className='turn-kinds';kinds.hidden=true;each.type='button';kinds.append(words,each);
    button.type='button';button.append(name,disclosure());bar.className='turn-fold';bar.append(button);
    const press=(from,change)=>from.addEventListener('click',()=>{
      if(!current())return;
      const top=from.getBoundingClientRect().top;change();show(fold);stick();
      messages.scrollTop+=from.getBoundingClientRect().top-top;
    });
    press(button,()=>{fold.open=!fold.open;if(!fold.open)fold.every=false;});press(each,()=>{fold.every=!fold.every;});
    if(turn.live)turn.owner.querySelector(':scope > .message-author').after(bar,kinds);
    return fold;
  }
  // A turn that is not folded shows its last steps and its newest note. The others are behind one line.
  // Away from the end of the chat, everything from the first step the reader looks at stays too.
  const mark=(part,following)=>{
    const {steps,rows}=part,inside=new Map(steps.map(node=>[node,[...node.querySelectorAll('.tool-preview')]]));
    const units=steps.flatMap(node=>node.matches('.tool-activity')?inside.get(node):[node,...inside.get(node)]),newest=steps.findLast(node=>!node.matches('.tool-activity'));
    const start=units.indexOf(rows.at(-RECENT)),shown=new Set(part.open?units:units.slice(start));
    if(!part.open && !following){
      // What is hidden already stays hidden. The newest note always shows, so it brings nothing back.
      const watched=watcher(),visible=units.slice(0,start).filter(node=>!node.closest('[data-step-earlier]')),first=visible.findIndex(node=>watched(node));
      if(first>=0)for(const node of visible.slice(first))shown.add(node);
    }
    for(const row of rows)row.toggleAttribute('data-step-earlier',!shown.has(row));
    for(const node of steps)node.toggleAttribute('data-step-earlier',!shown.has(node) && node!==newest && !inside.get(node).some(row=>shown.has(row)));
    // A hidden note needs the line too, also when every step is on screen.
    const count=part.open?rows.length-RECENT:rows.filter(row=>!shown.has(row)).length,notes=steps.filter(node=>!node.matches('.tool-activity') && node.hasAttribute('data-step-earlier')).length;
    const of=(n,word)=>`${n} earlier ${word}${n===1?'':'s'}`,words=count?of(count,'step'):of(notes,'note');
    if(part.name.textContent!==words)part.name.textContent=words;
    part.button.hidden=!count && !notes;part.button.setAttribute('aria-expanded',String(part.open));
  };
  const untrim=owner=>{
    const part=trims.get(owner);if(!part)return false;
    for(const node of [...part.rows,...part.steps])node.removeAttribute('data-step-earlier');
    part.button.remove();trims.delete(owner);return part.open;
  };
  function trim({owner,nodes},following=false,open=false) {
    const steps=nodes.filter(step),rows=rowsOf(steps);
    if(rows.length<=RECENT){untrim(owner);return;}
    let part=trims.get(owner);
    if(!part){
      const button=doc.createElement('button'),name=doc.createElement('span');
      button.type='button';button.className='steps-earlier';button.append(name,disclosure());
      part={button,name,open:!!wants(owner) || open};trims.set(owner,part);
      button.addEventListener('click',()=>{
        if(!current())return;
        const top=button.getBoundingClientRect().top;part.open=!part.open;mark(part,true);
        messages.scrollTop+=button.getBoundingClientRect().top-top;
      });
    }
    part.steps=steps;part.rows=rows;mark(part,following);
    if(steps[0].previousElementSibling!==part.button)steps[0].before(part.button);
  }
  // A failed run says so in its own turn, after everything it did. A failed step alone does not.
  function showFailures(found) {
    const failed=new Set();
    for(const {owner,run,nodes,live} of found){
      if(run.status!=='failed')continue;
      failed.add(owner);
      let line=failures.get(owner);if(!line){line=doc.createElement('div');line.className='turn-failed';line.append(doc.createElement('p'));line.firstChild.append(doc.createElement('strong'),doc.createElement('span'));line.querySelector('strong').textContent='This request failed.';failures.set(owner,line);}
      const reason=typeof run.error==='string'?run.error.trim():'',words=line.querySelector('span');
      if(words.textContent.trim()!==reason)words.textContent=reason && ` ${reason}`;
      if(tryAgain && run.input?.trim() && !line.querySelector('button')){
        const again=doc.createElement('button');again.type='button';again.className='secondary';again.textContent='Try again';
        again.addEventListener('click',()=>{if(current())tryAgain(run.input);});line.append(again);
      }
      const last=live?owner.lastElementChild:nodes.findLast(node=>node.matches('.tool-activity,.activity-summary,.assistant-message')) || owner;
      if(last!==line && last.nextElementSibling!==line)last.after(line);
    }
    for(const [owner,line] of failures)if(!failed.has(owner)){line.remove();failures.delete(owner);}
  }
  function refresh({older=null,following}={}) {
    const kept=new Set(),found=turns(),owners=new Set(found.map(turn=>turn.owner)),opened=new Set();showFailures(found);
    const held=[...trims.values()].find(part=>part.button===doc.activeElement),heldStep=held?.steps[0];
    // An older page can bring the start of a turn, which then has another owner.
    for(const [owner,part] of [...trims])if(!owners.has(owner) && untrim(owner))for(const node of part.steps)opened.add(node);
    for(const turn of found){
      const continued=turn.nodes.some(node=>opened.has(node)),done=finished(turn);if(!done){trim(turn,following,continued);continue;}
      const wasOpen=untrim(turn.owner) || continued;
      let fold=folds.get(turn.owner);kept.add(turn.owner);
      if(!fold){
        fold=create(turn);folds.set(turn.owner,fold);
        const want=wants(turn.owner),stays=wasOpen || (older?done.steps.some(node=>!older.has(node)):!!turn.live && reading(done.steps,following ?? true));
        fold.open=!!want || stays;fold.every=want?want.every:stays;
      }
      if(!turn.live && !fold.bar.isConnected)done.steps[0].before(fold.bar,fold.kinds);
      clear(fold.steps.filter(node=>!done.steps.includes(node)));fold.steps=done.steps;
      const next=label(turn,done);if(fold.name.textContent!==next)fold.name.textContent=next;
      const kinds=stepKinds(rowsOf(done.steps).map(row=>({name:row.dataset.tool || '',status:row.dataset.status})));
      if(fold.counts!==kinds.join()){
        fold.counts=kinds.join();
        fold.words.replaceChildren(...kinds.map(text=>{
          const line=doc.createElement('li'),words=doc.createElement('span');words.textContent=text;
          if(icon)line.append(icon(text.includes('did not work')?'skip':'check'));
          line.append(words);return line;
        }));
      }
      show(fold);
    }
    for(const [owner,fold] of folds)if(!kept.has(owner)){
      clear(fold.steps);fold.bar.remove();fold.kinds.remove();folds.delete(owner);
    }
    // The line that had keyboard focus can be replaced by another one for the same steps.
    if(held && !held.button.isConnected)[...folds.values(),...trims.values()].find(part=>part.steps.includes(heldStep))?.button.focus({preventScroll:true});
    stick();
  }
  // Holds the reader's place until released, against the first thing on screen that
  // still shows then. Steps can open or fold around it, so each step counts by itself.
  // When a turn finishes, the steps on screen are what the reader follows, so they come first.
  function hold(stepsFirst=false) {
    const view=messages.getBoundingClientRect(),marks=[],parts=node=>node.matches('.live-message')?[...node.children].flatMap(parts):node.matches('.tool-activity')?[...node.querySelectorAll('.tool-preview')]:[node];
    for(const node of [...messages.children].flatMap(parts)){
      const box=node.getBoundingClientRect();
      if(box.height && box.bottom>view.top && box.top<view.bottom && !node.matches('.message-author,.turn-fold,.turn-kinds,.turn-failed,.steps-earlier'))marks.push({node,top:box.top});
    }
    const rank=({node})=>node.matches('.tool-preview') || step(node)?0:1;
    if(stepsFirst)marks.sort((a,b)=>rank(a)-rank(b));
    return ()=>{
      const mark=marks.find(({node})=>node.isConnected && node.getClientRects().length);
      if(mark)messages.scrollTop+=mark.node.getBoundingClientRect().top-mark.top;
    };
  }
  const resized=[win,win.visualViewport].filter(Boolean);
  for(const target of resized)target.addEventListener('resize',schedule);
  messages.addEventListener('scroll',schedule,{passive:true});
  return {refresh,hold:()=>hold(true),
    // A new step of the running turn. It must not move a reader who is elsewhere.
    steps(article,following){const release=following?null:hold();trim({owner:article,nodes:[...article.children]},following);release?.();},
    // Turns that were open before stay open, also those that are drawn later.
    restore(turns){wanted=[...turns];for(const [owner,fold] of folds){const want=wants(owner);if(want){fold.open=true;fold.every=want.every;show(fold);}}
      for(const [owner,part] of trims)if(wants(owner)){part.open=true;mark(part,true);}
      stick();},
    // What the server recorded about the turn a user message started.
    saved(node,item){if(node.dataset?.turnStart==='true' && (item.run_status || item.run_error))runs.set(node,{status:item.run_status,error:item.run_error,started:item.run_created_at,finished:item.run_updated_at,input:typeof item.content==='string'?item.content:''});},
    // Steps a reader away from the bottom can see are never folded.
    finish(article,run,following){runs.set(article,run);refresh({following});},
    destroy(){
      disposed=true;win.cancelAnimationFrame?.(frame);for(const target of resized)target.removeEventListener('resize',schedule);
      messages.removeEventListener('scroll',schedule);
    }};
}
