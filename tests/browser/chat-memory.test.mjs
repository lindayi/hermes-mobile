// Reopening a chat shows its last view at once, then updates it. Real UI, synthetic server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const waitFor=async(check,message)=>{for(let i=0;i<80 && !check();i++)await tick();assert.ok(check(),message || String(check));};
const failure=status=>Object.assign(new Error('Synthetic failure'),{status});
const rows=()=>[{id:1,role:'user',content:'First question',timestamp:10},{id:2,role:'assistant',content:'First answer',timestamp:20}];
const approval={id:'a',run_id:'r',run_session_id:'s',request_id:'q',session_id:'s',status:'pending',title:'Run a command',command:'synthetic command',action:'terminal',choices:['once','deny'],executable:true,expires_at:9999999999};

async function app(extra={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[];
  win.EventSource=class {constructor(){this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){}};
  const server={user:'owner',items:{s:rows(),two:[{id:50,role:'assistant',content:'Second chat'}]},run:null,extra:{},approvals:[],hold:null,fail:null,requests:[],...extra};
  const mounted=await mountApp(doc,{clear(){},async request(path,options={}){
    server.requests.push(`${options.method || 'GET'} ${path}`);
    if(path==='/auth/me'){if(!server.user)throw failure(401);return {user:{id:server.user,status:'ready',role:'owner',profile:'default'}};}
    if(path==='/auth/logout')return {};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'},{id:'two',title:'Second'}],total:2,deletion_available:true};
    const read=/^\/sessions\/([^/]+)\/messages/.exec(path);
    if(read){if(server.hold)await server.hold;if(server.fail)throw failure(server.fail);const items=server.items[read[1]];return {items:structuredClone(items),offset:0,total:items.length,run:server.run,...server.extra};}
    if(options.method==='DELETE' && /^\/sessions\/[^/]+$/.test(path)){if(server.refuseDelete)throw failure(409);return {id:path.split('/')[2],deleted:true};}
    if(path==='/approvals' || path.startsWith('/approvals?'))return {items:server.approvals,complete:true};
    if(path.startsWith('/approvals/'))return server.approvals[0];
    return {items:[]};
  }},win);
  let id=100;
  const h={win,doc,server,app:mounted,streams,$:selector=>doc.querySelector(selector),text:()=>h.$('.messages')?.textContent || '',
    saved:()=>h.$('.saved-view'),box:()=>h.$('textarea[name=message]'),
    button:name=>[...doc.querySelectorAll('button')].find(node=>(node.getAttribute('aria-label') || node.textContent).trim()===name),
    async open(which='Synthetic chat'){[...doc.querySelectorAll('.session-row')].find(node=>node.textContent.includes(which)).click();await tick();},
    async ready(){await waitFor(()=>h.$('.messages') && !h.saved(),'the fresh chat is open');await tick();},
    async leave(){h.button('Back to chats').click();await waitFor(()=>h.$('.session-row'));},
    pause(){let release;server.hold=new Promise(resolve=>{release=resolve;});return ()=>{server.hold=null;release();};},
    async emit(name,data){streams.at(-1).on[name]({data:JSON.stringify(data),lastEventId:String(++id)});await tick();},
    end(){mounted.destroy();win.close();}};
  await waitFor(()=>h.$('.session-row'));return h;
}

test('the last view shows before the server replies, then becomes the fresh one without duplicates',async()=>{
  const h=await app();try{
    await h.open();await h.ready();await h.leave();
    h.server.items.s.push({id:3,role:'user',content:'Later question',timestamp:30},{id:4,role:'assistant',content:'Later answer',timestamp:40});
    const release=h.pause();await h.open();
    assert.ok(h.saved(),'shown at once');assert.match(h.text(),/First question.*First answer/s);assert.doesNotMatch(h.text(),/Later/);assert.equal(h.$('.loading'),null);
    release();await h.ready();
    assert.equal(h.doc.querySelectorAll('.messages').length,1);assert.equal(h.doc.querySelectorAll('.messages .message').length,4);assert.match(h.text(),/Later answer/);
    assert.equal(h.doc.querySelectorAll('textarea[name=message]').length,1);
  }finally{h.end();}
});

test('a live answer is in the saved view, and it is not doubled by its saved message',async()=>{
  const h=await app({run:{id:'r',session_id:'s',status:'running',input:'Go',created_at:100}});try{
    await h.open();await waitFor(()=>h.$('.live-message'));await h.ready();await h.emit('done',{status:'completed',output:'The live answer',updated_at:120});
    h.server.run=null;h.server.items.s.push({id:3,role:'user',content:'Go',timestamp:100,run_id:'r'},{id:4,role:'assistant',content:'The live answer',timestamp:120});
    await h.leave();const release=h.pause();await h.open();
    assert.match(h.saved().textContent,/The live answer/);release();await h.ready();
    assert.equal(h.text().split('The live answer').length,2);assert.equal(h.text().split('Go').length,2);
  }finally{h.end();}
});

test('nothing in a saved view can be pressed, answered, stopped or sent',async()=>{
  const h=await app({run:{id:'r',session_id:'s',status:'running',input:'Go',created_at:100},approvals:[approval]});try{
    await h.open();await waitFor(()=>h.$('.live-message'));await h.ready();
    await h.emit('approval',approval);await waitFor(()=>h.$('.approval-card'),'approval card');await h.emit('delta',{text:'So far `code`\n',observed_at:110});
    assert.ok(h.button('Stop response') || h.$('.live-activity-heading button'),'the live view has Stop');
    await h.leave();const release=h.pause(),before=h.server.requests.length;await h.open();const saved=h.saved();assert.ok(saved);
    assert.equal(saved.querySelectorAll('.approval-card,[data-needed],input,textarea,select,form').length,0);
    assert.equal([...saved.querySelectorAll('button')].filter(node=>!node.disabled).length,0);assert.equal(saved.querySelectorAll('.live-activity-heading button').length,0);
    for(const node of saved.querySelectorAll('button'))node.click();
    const send=h.button('Send message');assert.equal(send.disabled,true);h.box().value='Draft';h.box().dispatchEvent(new h.win.Event('input'));send.click();h.$('form.composer').dispatchEvent(new h.win.Event('submit',{cancelable:true}));await tick();
    assert.deepEqual(h.server.requests.slice(before).filter(path=>!path.startsWith('GET ')),[],'nothing was sent');
    release();await h.ready();await waitFor(()=>h.$('.approval-card button:not([disabled])'),'fresh data makes it a real request again');assert.equal(h.box().value,'Draft');
  }finally{h.end();}
});

test('a draft typed over the saved view stays, with its caret',async()=>{
  const h=await app();try{
    await h.open();await h.ready();await h.leave();const release=h.pause();await h.open();
    const box=h.box();box.focus();box.value='Half a thought';box.setSelectionRange(4,6);box.dispatchEvent(new h.win.Event('input'));
    release();await h.ready();assert.equal(h.box().value,'Half a thought');assert.equal(h.doc.activeElement,h.box());assert.deepEqual([h.box().selectionStart,h.box().selectionEnd],[4,6]);
    await h.leave();await h.open();await h.ready();assert.equal(h.box().value,'Half a thought');
  }finally{h.end();}
});

test('a failed refresh keeps the view, says so and can be tried again',async()=>{
  const h=await app();try{
    await h.open();await h.ready();await h.leave();h.server.fail=503;await h.open();await waitFor(()=>h.$('.stale-view'));
    assert.match(h.$('.stale-view').textContent,/may be out of date/);assert.match(h.text(),/First answer/);assert.equal(h.button('Send message').disabled,true);
    h.box().value='Still here';h.box().dispatchEvent(new h.win.Event('input'));
    h.button('Retry opening session').click();await tick();await tick();assert.ok(h.$('.stale-view'),'still failing');assert.equal(h.doc.querySelectorAll('.stale-view').length,1);
    h.server.fail=null;h.button('Retry opening session').click();await h.ready();
    assert.equal(h.$('.stale-view'),null);assert.equal(h.box().value,'Still here');assert.equal(h.button('Send message').disabled,false);
  }finally{h.end();}
});

test('a chat that is gone or refused shows no old content',async()=>{
  for(const status of [404,409,403]){
    const h=await app();try{
      await h.open();await h.ready();await h.leave();h.server.fail=status;await h.open();await waitFor(()=>h.button('Retry opening session'));
      assert.equal(h.$('.messages'),null);assert.doesNotMatch(h.$('#main').textContent,/First answer/);
      await h.leave();const release=h.pause();await h.open();assert.equal(h.saved(),null,'it is forgotten');release();
    }finally{h.end();}
  }
});

test('signing out, an expired session, another account and deletion forget the view',async()=>{
  const opened=async h=>{await h.open();await h.ready();},hidden=async h=>{const release=h.pause();await h.open();assert.equal(h.saved(),null);assert.ok(h.$('.loading'));release();};
  let h=await app();try{ // sign out from the open chat, then the same account again
    await opened(h);h.$('[data-view=settings]').click();await waitFor(()=>h.button('Sign out'));h.button('Sign out').click();await waitFor(()=>!h.$('.app-shell'));
    await h.app.start();await waitFor(()=>h.$('.session-row'));await hidden(h);
  }finally{h.end();}
  h=await app();try{ // expired while the chat is open
    await opened(h);h.server.fail=401;h.win.dispatchEvent(new h.win.Event('online'));await waitFor(()=>!h.$('.app-shell'));h.server.fail=null;
    await h.app.start();await waitFor(()=>h.$('.session-row'));await hidden(h);
  }finally{h.end();}
  h=await app();try{ // expired while the saved view is on screen
    await opened(h);await h.leave();h.server.fail=401;await h.open();await waitFor(()=>!h.$('.app-shell'));h.server.fail=null;
    await h.app.start();await waitFor(()=>h.$('.session-row'));await hidden(h);
  }finally{h.end();}
  h=await app();try{ // another account
    await opened(h);await h.leave();h.server.user='member';await h.app.start();await waitFor(()=>h.$('.session-row'));await hidden(h);await h.ready();await h.leave();
    h.server.user='owner';await h.app.start();await waitFor(()=>h.$('.session-row'));await hidden(h);
  }finally{h.end();}
  h=await app();try{ // deletion forgets it when it starts, so a refused one is read afresh
    await opened(h);await h.leave();const remove=async()=>{h.button('Session actions: Synthetic chat').click();await tick();h.button('Delete session: Synthetic chat').click();await waitFor(()=>h.$('.dialog'));[...h.doc.querySelectorAll('.dialog button')].find(node=>node.textContent==='Delete session').click();await tick();await tick();};
    h.server.refuseDelete=true;await remove();await hidden(h);await h.ready();await h.leave();
    h.server.refuseDelete=false;await remove();await waitFor(()=>!h.button('Session actions: Synthetic chat') && h.$('.session-row'));
  }finally{h.end();}
});

test('nothing is written to the device',async()=>{
  const h=await app();try{
    await h.open();await h.ready();await h.leave();await h.open();await h.ready();
    for(const store of [h.win.localStorage,h.win.sessionStorage])for(let i=0;i<store.length;i++)assert.doesNotMatch(store.getItem(store.key(i)),/First/);
  }finally{h.end();}
});

test('the memory holds a few chats of a limited size and only passive content',async()=>{
  const {createChatMemory,MAX_VIEWS,MAX_CHARS,MAX_NODES}=await import('../../frontend/chat-memory.mjs');
  const doc=new JSDOM('').window.document,memory=createChatMemory(doc);
  const chat=(...parts)=>{const root=doc.createElement('div');root.className='messages';for(const part of parts){const node=doc.createElement('article');node.className='message';node.append(part);root.append(node);}return root;};
  for(let i=0;i<MAX_VIEWS+3;i++)memory.keep('me',`s${i}`,chat(`Chat ${i}`));
  assert.equal(memory.view('me','s0'),null,'the oldest goes first');assert.match(memory.view('me',`s${MAX_VIEWS+2}`).textContent,/Chat/);
  memory.keep('me','long',chat('x'.repeat(MAX_CHARS),'y'.repeat(MAX_CHARS-10),'newest'));
  const long=memory.view('me','long');assert.equal(long.children.length,2,'only the newest part that fits');assert.ok(long.textContent.length<=MAX_CHARS);
  memory.keep('me','one',chat('z'.repeat(MAX_CHARS+1)));assert.equal(memory.view('me','one'),null);
  const deep=doc.createElement('div');for(let i=0;i<=MAX_NODES;i++)deep.append(doc.createElement('i'));memory.keep('me','deep',chat(deep,'small'));assert.equal(memory.view('me','deep').children.length,1);
  const image=doc.createElement('img');image.src=`data:image/png;base64,${'A'.repeat(MAX_CHARS)}`;memory.keep('me','image',chat(image));assert.equal(memory.view('me','image').querySelector('img').hasAttribute('src'),false);
  memory.view('me','image').textContent='changed';assert.notEqual(memory.view('me','image').textContent,'changed','each view is its own copy');
  assert.equal(memory.view('someone','image'),null);assert.equal(memory.view('me','image'),null,'another account clears everything');
  memory.keep('me','s',chat('text'));memory.forget('s');assert.equal(memory.view('me','s'),null);
  memory.keep('me','s',chat('text'));memory.clear();assert.equal(memory.view('me','s'),null);
});

test('what was open when the chat was left is still open after the update',async()=>{
  const h=await app(),steps=[{id:1,role:'user',content:'Do it',timestamp:10},{id:2,role:'tool',name:'terminal',tool_call_id:'c1',status:'success',content:'first output',timestamp:12},
    {id:3,role:'assistant',content:'All done',timestamp:20}];
  h.server.items.s=[...steps,{id:4,role:'user',content:'And again',timestamp:30},{...steps[1],id:5,tool_call_id:'c2',timestamp:32},{id:6,role:'assistant',content:'Done again',timestamp:40}];
  try{
    await h.open();await h.ready();
    const lines=()=>[...h.doc.querySelectorAll('.turn-fold>button')],cards=()=>[...h.doc.querySelectorAll('.messages .tool-activity')];
    assert.deepEqual(lines().map(node=>node.getAttribute('aria-expanded')),['false','false']);
    lines()[0].click();cards()[0].open=true;await h.leave();
    const release=h.pause();await h.open();
    assert.equal(cards()[0].open,true,'open in the saved view');assert.equal(lines()[0].getAttribute('aria-expanded'),'true');
    release();await h.ready();
    assert.deepEqual(lines().map(node=>node.getAttribute('aria-expanded')),['true','false'],'only the line the reader opened');
    assert.deepEqual(cards().map(node=>node.open),[true,false]);assert.equal(cards()[0].hasAttribute('data-step-folded'),false);assert.equal(cards()[1].hasAttribute('data-step-folded'),true);
    lines()[0].click();assert.equal(lines()[0].getAttribute('aria-expanded'),'false','and it still closes');
  }finally{h.end();}
});
test('what the reader closed over the saved view stays closed',async()=>{
  const h=await app();h.server.items.s.push({id:3,role:'assistant',channel:'commentary',content:'A note on the way',timestamp:30});try{
    await h.open();await h.ready();const note=()=>h.$('.messages .activity-summary');assert.equal(note().open,true);await h.leave();
    const release=h.pause();await h.open();note().open=false;release();await h.ready();assert.equal(note().open,false);
  }finally{h.end();}
});
