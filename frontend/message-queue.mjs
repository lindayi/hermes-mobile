// Messages waiting behind the current run. The server owns the list, sends each
// one once and keeps the order. This only shows its latest answer and asks for changes.
const POLL=4000,QUIET=10000,SETTLE=[250,750,1500,3000]; // After a run ends the next message starts within seconds.

export function createMessageQueue({doc,win,api,h,button,icon,root,sessionId,current,active,place,choice,lookup,unasked,changed,sent,expired,announce,leave}) {
  const path=`/sessions/${encodeURIComponent(sessionId)}/queue`;
  const count=h('strong',{}),why=h('span',{}),head=h('div',{class:'queue-head'},h('p',{role:'status','aria-live':'polite'},count,why)),list=h('ol',{class:'queue-list'});
  const element=h('section',{class:'message-queue','aria-label':'Queued messages',hidden:true},head,list);
  let view={items:[],paused:null,waiting:null,sent:null},revision=0,asked=0,applied=0,reset=0,timer=null,settle=SETTLE.length,disposed=false,failed=false,face='',note='',editor=null,busy=false,kept=null;
  const live=()=>!disposed && current();
  // A press must not take focus from the message box and close the keyboard.
  const press=(label,run,name,action,content=label)=>{
    const node=button(content,()=>void change(run),'quiet',{'aria-label':name,title:label,'data-queue-action':action});
    node.addEventListener('mousedown',event=>event.preventDefault());node.disabled=busy;return node;
  };
  const modelLabel=item=>{const named=item.selection || item.default_model;return named?`${item.default_model?'Default — ':''}${[named.model,named.reasoning_effort].filter(Boolean).join(' · ')}`:'';};
  const row=(item,index)=>{
    const starting=item.state==='sending',number=index+1,url=`${path}/${encodeURIComponent(item.id)}`;
    const detail=starting?'Starting…':modelLabel(item);
    const actions=[
      // The first message, or the one behind a message that starts, is at the top already.
      index>(view.items[0].state==='sending'?1:0)?press('Move to top',()=>api.request(`${url}/next`,{method:'POST',body:{revision:item.revision}}),`Move to top, queued message ${number}`,`next ${item.id}`):null,
      button(icon('edit'),()=>edit(item),'quiet',{'aria-label':`Edit queued message ${number}`,title:'Edit','data-queue-action':`edit ${item.id}`}),
      press('Remove',()=>api.request(url,{method:'DELETE',body:{revision:item.revision}}),`Remove queued message ${number}`,`remove ${item.id}`,icon('trash')),
    ].filter(Boolean);
    if(starting || busy)for(const action of actions)action.disabled=true;
    return h('li',{'data-queue-item':item.id,'data-state':item.state},h('div',{class:'queue-text'},h('p',{},item.input),detail?h('p',{class:'caption'},detail):null),actions);
  };
  // Every change replaces the buttons. Focus goes back to the same action of the same
  // message, else to what is beside it. A busy list has no usable button, so wait for it.
  const held=node=>{const action=node?.dataset?.queueAction;return action && element.contains(node)?{action,index:[...list.children].indexOf(node.closest('li'))}:null;};
  const refocus=()=>{
    if(!kept || busy)return;
    const usable=node=>node && !node.disabled && !element.hidden,find=action=>[...element.querySelectorAll('[data-queue-action]')].find(node=>node.dataset.queueAction===action);
    const [verb,id]=kept.action.split(' '),row=list.children[Math.min(Math.max(kept.index,0),list.children.length-1)],beside=[...(row?.querySelectorAll('[data-queue-action]') || [])];
    const target=[find(kept.action),...['next','edit','remove'].map(other=>find(`${other} ${id}`)),beside.find(node=>node.dataset.queueAction.startsWith(`${verb} `)),...beside,find('resume'),...element.querySelectorAll('[data-queue-action]')].find(usable);
    kept=null;if(target)target.focus({preventScroll:true});else leave();
  };
  const render=()=>{
    if(!live())return;
    if(element.contains(doc.activeElement))kept=held(doc.activeElement);
    else if(doc.activeElement && doc.activeElement!==doc.body)kept=null;   // The reader went elsewhere.
    const next=JSON.stringify([view.items,view.paused,view.waiting,busy,note]);if(next===face)return;face=next;
    place(()=>{
      element.hidden=!view.items.length;
      // One line says it all: a separate note would push the message box down.
      const text=note || view.paused?.reason || view.waiting?.reason;
      count.textContent=view.items.length?`${view.items.length} queued`:'';why.textContent=text?` · ${text}`:'';
      head.querySelector('button')?.remove();
      if(view.paused)head.append(press('Resume',()=>api.request(`${path}/resume`,{method:'POST'}),'Resume queued messages','resume'));
      list.replaceChildren(...view.items.map(row));
    });
    refocus();
  };
  // Replies can arrive out of order. The newer list wins, whoever asked first. Between
  // equal ones the later question wins. An answer that there is no queue has no revision.
  // It holds from its question on: a list asked for earlier cannot bring the queue back.
  const accept=(data,order)=>{
    if(!live() || !Array.isArray(data?.items) || !data.items.every(item=>typeof item?.id==='string' && typeof item.input==='string'))return false;
    const at=Number(data.revision) || 0;
    if(at && at!==revision?at<revision || order<reset:order<applied)return false;
    if(!at)reset=order;
    applied=Math.max(applied,order);revision=Math.max(revision,at);
    const before=JSON.stringify([view.items,view.paused]);
    view={items:data.items,paused:data.paused || null,waiting:data.waiting || null,sent:data.sent || null};
    if(JSON.stringify([view.items,view.paused])!==before)note='';   // It was about the list as it was.
    render();changed({...view,receipt:data.receipt || null});if(view.sent?.run_id)sent(view.sent);
    return true;
  };
  const schedule=()=>{
    win.clearTimeout(timer);timer=null;if(!live() || doc.hidden)return;
    const wait=settle<SETTLE.length?SETTLE[settle++]:view.items.length?POLL:active()?QUIET:unasked()?failed?QUIET:SETTLE[0]:0;
    if(wait)timer=win.setTimeout(()=>void refresh(),wait);
  };
  async function refresh() {
    if(!live())return;
    const order=++asked,key=lookup();
    try{accept(await api.request(key?`${path}?key=${encodeURIComponent(key)}`:path),order);failed=false;}
    catch(error){failed=true;if(live() && error.status===401)return expired();if([404,409].includes(error.status))accept({items:[],revision:0},order);}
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
    const opener=doc.activeElement,spot={action:`edit ${item.id}`,index:view.items.findIndex(other=>other.id===item.id)},shell=root.querySelector('.app-shell'),held=['model','default'].includes(view.paused?.code) && view.paused.item_id===item.id;
    const before=view.paused?.code==='default'?`The default model was ${item.default_model?.model || 'different'}.`:`${modelLabel(item)} is not available.`;let picked=null;
    const text=h('textarea',{name:'queued-message','aria-label':'Queued message',maxlength:32000}),note=h('p',{class:'caption',role:'status','aria-live':'polite'},held?`${before} Saving uses the model selected now.`:'');
    text.value=item.input;
    const save=button('Save',()=>void store(),'primary'),cancel=button('Cancel',()=>close(),'secondary');
    const dialog=h('section',{class:'editor-dialog queue-editor',role:'dialog','aria-modal':'true','aria-label':'Edit queued message'},h('h2',{},'Edit queued message'),text,note,h('div',{class:'form-actions'},cancel,save));
    const overlay=h('div',{class:'dialog-overlay editor-overlay'},dialog);
    const close=(focus=true)=>{overlay.remove();shell?.removeAttribute('inert');editor=null;if(!focus)return;if(opener?.isConnected && !opener.disabled)opener.focus({preventScroll:true});else{kept=spot;refocus();}};
    async function store() {
      const input=text.value.trim();if(!input){note.textContent='A queued message needs text. Use Remove to delete it.';return;}
      save.disabled=text.readOnly=true;const order=++asked,body={input,revision:item.revision};
      if(held)Object.assign(body,picked);
      try{const data=await api.request(`${path}/${encodeURIComponent(item.id)}`,{method:'PATCH',body});accept(data,order);if(editor===close)close();schedule();}
      catch(error){
        if(!live())return;if(error.status===401)return expired();
        await refresh();if(editor!==close)return;
        // The words stay here whatever happened, so nothing typed is lost.
        const latest=view.items.find(other=>other.id===item.id);
        note.textContent=error.status?error.message:'Not confirmed. Check the queue, then save again.';
        if(!latest || latest.state==='sending'){cancel.textContent='Close';return;}
        text.readOnly=false;
        if(latest.revision!==item.revision)note.textContent+=` It now says: ${latest.input}`;
        item=latest;if(held)void name(`${note.textContent} `);else save.disabled=false;
      }
    }
    dialog.addEventListener('keydown',event=>{
      if(event.key==='Escape'){event.preventDefault();close();}
      if(event.key!=='Tab')return;
      const stops=[text,cancel,save].filter(node=>!node.disabled),last=stops.at(-1);
      if(event.shiftKey && doc.activeElement===stops[0]){event.preventDefault();last.focus();}
      else if(!event.shiftKey && doc.activeElement===last){event.preventDefault();stops[0].focus();}
    });
    // Name the new model before it can be accepted. Without a name there is nothing to save.
    async function name(said='') {
      save.disabled=true;const value=await choice();if(editor!==close)return;
      picked=value;save.disabled=!value;
      note.textContent=`${said}${before} ${value?`Saving uses the model selected now: ${modelLabel(value)}.`:'There is no model to replace it yet. Close this, choose a model, then edit the message again.'}`;
    }
    shell?.setAttribute('inert','');root.append(overlay);editor=close;if(held)void name();text.focus();text.setSelectionRange(text.value.length,text.value.length);
  }
  const visible=()=>{if(doc.hidden){win.clearTimeout(timer);timer=null;}else void refresh();};
  win.addEventListener('focus',visible);doc.addEventListener('visibilitychange',visible);
  return {
    element,refresh,
    // What the server knows about one request: its state, null for nothing, undefined if it did not say.
    receipt:async key=>{try{return (await api.request(`${path}?key=${encodeURIComponent(key)}`)).receipt?.state;}catch{return undefined;}},
    // Something is about to start by itself, so a new message belongs behind it.
    pending:()=>view.items.length>0 && !view.paused,
    // The next message starts soon after a run ends. Look for it more often. Another
    // device may have queued one, so look after every run that this page saw end.
    settle(ended=false){if(ended || view.items.length || view.sent){settle=0;schedule();}},
    add(body){const order=++asked;return api.request(path,{method:'POST',body}).then(data=>{accept(data,order);schedule();return data;});},
    destroy(){disposed=true;win.clearTimeout(timer);editor?.(false);win.removeEventListener('focus',visible);doc.removeEventListener('visibilitychange',visible);},
  };
}
