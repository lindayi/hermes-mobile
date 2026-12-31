// Messages waiting behind the current run. The server owns the list, sends each
// one once and keeps the order. This only shows its latest answer and asks for changes.
const POLL=4000,QUIET=10000,SETTLE=[250,750,1500,3000]; // After a run ends the next message starts within seconds.

export function createMessageQueue({doc,win,api,h,button,icon,root,sessionId,current,active,place,choice,changed,sent,expired,announce}) {
  const path=`/sessions/${encodeURIComponent(sessionId)}/queue`;
  const count=h('strong',{}),why=h('span',{}),head=h('div',{class:'queue-head'},h('p',{role:'status','aria-live':'polite'},count,why)),list=h('ol',{class:'queue-list'});
  const element=h('section',{class:'message-queue','aria-label':'Queued messages',hidden:true},head,list);
  let view={items:[],paused:null,waiting:null,sent:null},revision=0,asked=0,applied=0,timer=null,settle=SETTLE.length,disposed=false,face='',note='',editor=null,busy=false;
  const live=()=>!disposed && current();
  // A press must not take focus from the message box and close the keyboard.
  const press=(label,run,name,content=label)=>{
    const node=button(content,()=>void change(run),'quiet',{'aria-label':name,title:label,'data-queue-action':name});
    node.addEventListener('mousedown',event=>event.preventDefault());node.disabled=busy;return node;
  };
  const modelLabel=item=>item.selection?[item.selection.model,item.selection.reasoning_effort].filter(Boolean).join(' · '):item.default_model?`Default — ${item.default_model.model}`:'';
  const row=(item,index)=>{
    const starting=item.state==='sending',number=index+1,url=`${path}/${encodeURIComponent(item.id)}`;
    const detail=starting?'Starting…':modelLabel(item);
    const actions=[
      press('Send now',()=>api.request(`${url}/next`,{method:'POST',body:{revision:item.revision}}),`Send now, queued message ${number}`),
      button(icon('edit'),()=>edit(item),'quiet',{'aria-label':`Edit queued message ${number}`,title:'Edit','data-queue-action':`edit ${item.id}`}),
      press('Remove',()=>api.request(url,{method:'DELETE',body:{revision:item.revision}}),`Remove queued message ${number}`,icon('trash')),
    ];
    if(starting || busy)for(const action of actions)action.disabled=true;
    return h('li',{'data-queue-item':item.id,'data-state':item.state},h('div',{class:'queue-text'},h('p',{},item.input),detail?h('p',{class:'caption'},detail):null),actions);
  };
  const render=()=>{
    if(!live())return;
    const next=JSON.stringify([view.items,view.paused,view.waiting,busy,note]);if(next===face)return;face=next;
    const focused=element.contains(doc.activeElement)?doc.activeElement.dataset.queueAction:null;
    place(()=>{
      element.hidden=!view.items.length;
      // One line says it all: a separate note would push the message box down.
      const text=note || view.paused?.reason || view.waiting?.reason;
      count.textContent=view.items.length?`${view.items.length} queued`:'';why.textContent=text?` · ${text}`:'';
      head.querySelector('button')?.remove();
      if(view.paused)head.append(press('Resume',()=>api.request(`${path}/resume`,{method:'POST'}),'Resume queued messages'));
      list.replaceChildren(...view.items.map(row));
    });
    if(focused)[...element.querySelectorAll('[data-queue-action]')].find(node=>node.dataset.queueAction===focused && !node.disabled)?.focus({preventScroll:true});
  };
  // Replies can arrive out of order. A later question, or a newer list, wins.
  const accept=(data,order)=>{
    if(!live() || order<applied || !Array.isArray(data?.items) || !data.items.every(item=>typeof item?.id==='string' && typeof item.input==='string'))return false;
    const at=Number(data.revision) || 0;if(at<revision && at!==0)return false;
    applied=order;revision=Math.max(revision,at);
    const before=JSON.stringify([view.items,view.paused]);
    view={items:data.items,paused:data.paused || null,waiting:data.waiting || null,sent:data.sent || null};
    if(JSON.stringify([view.items,view.paused])!==before)note='';   // It was about the list as it was.
    render();changed(view);if(view.sent?.run_id)sent(view.sent);
    return true;
  };
  const schedule=()=>{
    win.clearTimeout(timer);timer=null;if(!live() || doc.hidden)return;
    const wait=settle<SETTLE.length?SETTLE[settle++]:view.items.length?POLL:active()?QUIET:0;
    if(wait)timer=win.setTimeout(()=>void refresh(),wait);
  };
  async function refresh() {
    if(!live())return;
    const order=++asked;
    try{accept(await api.request(path),order);}
    catch(error){if(live() && error.status===401)return expired();if([404,409].includes(error.status))accept({items:[],revision:0},order);}
    schedule();
  }
  async function change(run) {
    if(!live() || busy)return;
    busy=true;note='';render();const order=++asked;
    try{const data=await run();busy=false;accept(data,order);note=data?.notice || '';settle=0;}
    catch(error){
      busy=false;if(!live())return;if(error.status===401)return expired();
      await refresh();note=error.status?error.message || 'The queue was not changed.':'Not confirmed. This is the current list.';
      if(!view.items.length){announce(note);note='';}  // An empty list is not on screen.
    }
    render();schedule();
  }
  function edit(item) {
    const opener=doc.activeElement,shell=root.querySelector('.app-shell'),held=['model','default'].includes(view.paused?.code) && view.paused.item_id===item.id;
    const before=view.paused?.code==='default'?`The default model was ${item.default_model?.model || 'different'}.`:`${modelLabel(item)} is not available.`;let picked=null;
    const text=h('textarea',{name:'queued-message','aria-label':'Queued message',maxlength:32000}),note=h('p',{class:'caption',role:'status','aria-live':'polite'},held?`${before} Saving uses the model selected now.`:'');
    text.value=item.input;
    const save=button('Save',()=>void store(),'primary'),cancel=button('Cancel',()=>close(),'secondary');
    const dialog=h('section',{class:'editor-dialog queue-editor',role:'dialog','aria-modal':'true','aria-label':'Edit queued message'},h('h2',{},'Edit queued message'),text,note,h('div',{class:'form-actions'},cancel,save));
    const overlay=h('div',{class:'dialog-overlay editor-overlay'},dialog);
    const close=(focus=true)=>{overlay.remove();shell?.removeAttribute('inert');editor=null;if(focus)(opener?.isConnected?opener:element.querySelector('button'))?.focus?.({preventScroll:true});};
    async function store() {
      const input=text.value.trim();if(!input){note.textContent='A queued message needs text. Use Remove to delete it.';return;}
      save.disabled=true;const order=++asked,body={input,revision:item.revision};
      if(held)Object.assign(body,picked);
      try{const data=await api.request(`${path}/${encodeURIComponent(item.id)}`,{method:'PATCH',body});accept(data,order);if(editor===close)close();schedule();}
      catch(error){
        if(!live())return;if(error.status===401)return expired();
        await refresh();if(editor!==close)return;
        // The words stay here whatever happened, so nothing typed is lost.
        const latest=view.items.find(other=>other.id===item.id);
        note.textContent=error.status?error.message:'Not confirmed. Check the queue, then save again.';
        if(!latest || latest.state==='sending'){text.readOnly=true;cancel.textContent='Close';return;}
        if(latest.revision!==item.revision)note.textContent+=` It now says: ${latest.input}`;
        item=latest;save.disabled=false;
      }
    }
    dialog.addEventListener('keydown',event=>{
      if(event.key==='Escape'){event.preventDefault();close();}
      if(event.key!=='Tab')return;
      const stops=[text,cancel,save].filter(node=>!node.disabled),last=stops.at(-1);
      if(event.shiftKey && doc.activeElement===stops[0]){event.preventDefault();last.focus();}
      else if(!event.shiftKey && doc.activeElement===last){event.preventDefault();stops[0].focus();}
    });
    // Name the new model before it can be accepted.
    if(held){save.disabled=true;void choice().then(value=>{if(editor!==close)return;picked=value;save.disabled=false;const name=modelLabel(value);if(name)note.textContent=`${before} Saving uses the model selected now: ${name}.`;});}
    shell?.setAttribute('inert','');root.append(overlay);editor=close;text.focus();text.setSelectionRange(text.value.length,text.value.length);
  }
  const visible=()=>{if(doc.hidden){win.clearTimeout(timer);timer=null;}else void refresh();};
  win.addEventListener('focus',visible);doc.addEventListener('visibilitychange',visible);
  return {
    element,refresh,
    // Something is about to start by itself, so a new message belongs behind it.
    pending:()=>view.items.length>0 && !view.paused,
    // The next message starts soon after a run ends. Look for it more often.
    settle(){if(view.items.length || view.sent){settle=0;schedule();}},
    add(body){const order=++asked;return api.request(path,{method:'POST',body}).then(data=>{accept(data,order);schedule();return data;});},
    destroy(){disposed=true;win.clearTimeout(timer);editor?.(false);win.removeEventListener('focus',visible);doc.removeEventListener('visibilitychange',visible);},
  };
}
