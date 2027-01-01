// From 900 px the list stays beside the open chat. Real UI, synthetic server and a synthetic width.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const waitFor=async(check,message)=>{for(let i=0;i<80 && !check();i++)await tick();assert.ok(check(),message);};
const now=Math.floor(Date.now()/1000);
const running={id:'r',session_id:'s',status:'running',input:'Go',created_at:now-60};
const approval=(id,session)=>({id,run_id:`run-${id}`,run_session_id:session,request_id:`q-${id}`,session_id:session,status:'pending',title:'Run a command',command:'synthetic command',action:'terminal',choices:['once','deny'],executable:true,expires_at:now+1500});

async function open({width=1180,run=null,approvals=[],status={},query='',target=null,list=true}={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:`https://fixture.test/hermes/${query}`,pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[],media=new Set();
  const server={user:'owner',run,approvals,requests:[],targets:0,items:[{id:'s',title:'First chat',updated_at:now-5,run_status:status.s || (run?'running':'completed')},{id:'two',title:'Second chat',updated_at:now-9,run_status:status.two || 'completed'}]};
  const h={win,doc,server,streams,width,$:selector=>doc.querySelector(selector),all:selector=>[...doc.querySelectorAll(selector)],
    side:()=>h.$('.side'),main:()=>h.$('#main'),box:()=>h.$('.composer textarea'),row:id=>h.$(`.session-row[data-session-id="${id}"]`),
    heading:()=>h.side()?.querySelector('h1')?.textContent,sent:()=>server.requests.filter(line=>!line.startsWith('GET ')),
    type(value){h.box().value=value;h.box().dispatchEvent(new win.Event('input',{bubbles:true}));},
    async chat(id){h.row(id).click();await waitFor(()=>h.$('.composer .photo-input'),'the chat opens');await tick();},
    async place(view){h.$(`[data-view="${view}"]`).click();await tick();await tick();},
    async resize(next){h.width=next;for(const fn of [...media])fn({matches:next>=900});win.dispatchEvent(new win.Event('resize'));await tick();await tick();},
    end(){app?.destroy();win.close();}};
  win.matchMedia=query=>{const wide=/min-width:\s*900px/.test(query);return {media:query,get matches(){return wide?h.width>=900:true;},addEventListener(_,fn){if(wide)media.add(fn);},removeEventListener(_,fn){media.delete(fn);}};};
  win.EventSource=class {constructor(){this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){this.closed=true;}};
  let app;const mounted=mountApp(doc,{clear(){},async request(path,options={}){
    server.requests.push(`${options.method || 'GET'} ${path}`);
    if(!server.user)throw Object.assign(new Error('Signed out'),{status:401});
    if(path==='/auth/me')return {user:{id:server.user,status:'ready',role:'owner',profile:'default'}};
    if(path.endsWith('/target'))return target(++server.targets);
    if(path.startsWith('/sessions?'))return {items:structuredClone(server.items),total:server.items.length,deletion_available:true};
    const read=/^\/sessions\/([^/]+)\/messages/.exec(path);
    if(read)return {items:[{id:`${read[1]}-1`,role:'assistant',content:`Answer in ${read[1]}`,timestamp:now-30}],offset:0,total:1,run:read[1]==='s'?server.run:null,last_run:null};
    const one=/^\/sessions\/([^/?]+)$/.exec(path);if(one && !options.method)return server.items.find(item=>item.id===one[1]);
    if(path==='/runs/r2')return {id:'r2',session_id:'two',status:'completed',input:'Go',output:'Done',created_at:now-60};
    if(options.method==='DELETE'){const id=path.split('/')[2];server.items=server.items.filter(item=>item.id!==id);return {id,deleted:true};}
    if(path==='/approvals' || path.startsWith('/approvals?'))return {items:server.approvals,complete:true};
    if(path.startsWith('/approvals/'))return server.approvals.find(item=>path.endsWith(item.id));
    return {items:[]};
  }},win);
  const ready=mounted.then(value=>{app=value;});if(list){await ready;await waitFor(()=>h.row('s'),'the list opens');}else await tick();return h;
}

test('below 900 px one place shows at a time, as before',async()=>{
  const h=await open({width:899});try{
    assert.equal(h.side(),null);await h.chat('s');assert.equal(h.side(),null);assert.equal(h.row('s'),null);assert.equal(h.$('.no-chat'),null);
  }finally{h.end();}
});
test('the list stays beside the chat and marks the open session',async()=>{
  const h=await open();try{
    assert.ok(h.side().contains(h.row('s')));assert.ok(h.main().querySelector('.no-chat'),'the empty side says so');assert.equal(h.all('.session-row[aria-current]').length,0);
    const list=h.$('.session-list');await h.chat('s');assert.equal(h.$('.session-list'),list,'the list is not built again');assert.ok(h.main().contains(h.box()));assert.equal(h.$('.no-chat'),null);
    assert.deepEqual(h.all('.session-row[aria-current=true]').map(row=>row.dataset.sessionId),['s']);
    await h.chat('two');await waitFor(()=>/Answer in two/.test(h.main().textContent),'the other chat shows');assert.doesNotMatch(h.main().textContent,/Answer in s/);
    assert.equal(h.$('.session-list'),list);assert.deepEqual(h.all('.session-row[aria-current=true]').map(row=>row.dataset.sessionId),['two']);assert.equal(h.all('.composer').length,1);
  }finally{h.end();}
});
test('Scheduled, Settings and Sessions open on the left, and the chat keeps its run and draft',async()=>{
  const h=await open({run:running});try{
    await h.chat('s');await waitFor(()=>h.streams.length===1,'the run is followed');h.type('Half a thought');const box=h.box(),reads=()=>h.server.requests.filter(line=>line.includes('/messages')).length,before=reads();
    await h.place('scheduled');assert.equal(h.heading(),'Scheduled');assert.equal(h.$('[data-view=scheduled]').getAttribute('aria-current'),'page');
    await h.place('chats');assert.equal(h.heading(),'Sessions');await waitFor(()=>h.row('s')?.getAttribute('aria-current')==='true','the new list marks it too');
    h.side().querySelector('[aria-label=Settings]').click();await waitFor(()=>h.heading()==='Settings','settings open');
    assert.equal(h.box(),box);assert.equal(box.value,'Half a thought');assert.equal(h.streams.length,1);assert.ok(!h.streams[0].closed);assert.equal(reads(),before);assert.deepEqual(h.sent().filter(line=>/runs/.test(line)),[]);
  }finally{h.end();}
});
test('another chat ends the live view of the first one',async()=>{
  const h=await open({run:running});try{
    await h.chat('s');await waitFor(()=>h.streams.length===1,'the run is followed');await h.chat('two');assert.equal(h.streams[0].closed,true);assert.equal(h.streams.filter(stream=>!stream.closed).length,0);
  }finally{h.end();}
});
test('crossing 900 px keeps the open chat, its draft and its one stream',async()=>{
  const h=await open({width:390,run:running});try{
    await h.chat('s');await waitFor(()=>h.streams.length===1,'the run is followed');h.type('Keep me');const box=h.box(),messages=h.$('.messages'),sent=h.sent().length;
    await h.resize(1180);await waitFor(()=>h.side()?.contains(h.row('s')),'the list comes beside it');assert.equal(h.box(),box);assert.equal(h.$('.messages'),messages);assert.equal(h.row('s').getAttribute('aria-current'),'true');
    await h.resize(390);assert.equal(h.side(),null);assert.equal(h.box(),box);assert.equal(box.value,'Keep me');assert.equal(h.$('.messages'),messages);
    assert.equal(h.streams.length,1);assert.ok(!h.streams[0].closed);assert.equal(h.sent().length,sent);
    [...h.doc.querySelectorAll('button')].find(node=>node.getAttribute('aria-label')==='Back to chats').click();await waitFor(()=>h.row('s'),'Back still works');
  }finally{h.end();}
});
test('crossing 900 px without a chat keeps the place and what was typed there',async()=>{
  const h=await open({width:390});try{
    h.$('[aria-label="Search sessions"]').click();const search=h.$('input[type=search]');search.value='heat';
    await h.resize(1180);assert.ok(h.side().contains(search));assert.equal(search.value,'heat');assert.ok(h.$('.no-chat'));
    await h.resize(390);assert.equal(h.side(),null);assert.ok(h.main().contains(search));assert.equal(search.value,'heat');assert.equal(h.$('.no-chat'),null);
  }finally{h.end();}
});
test('an approval of the open chat has one card, in the chat',async()=>{
  const waiting='waiting_for_approval',h=await open({approvals:[approval('a','s'),approval('b','two')],status:{s:waiting,two:waiting},run:{...running,id:'run-a',status:waiting}});try{
    await waitFor(()=>h.side().querySelectorAll('.home-approval').length===2,'both cards are in the list');await h.chat('s');
    await waitFor(()=>h.side().querySelectorAll('.home-approval').length===1,'its card leaves the list');assert.equal(h.row('s').closest('[hidden]'),null,'its row is in the list');assert.ok(h.row('two').closest('[hidden]'),'the card stands for the other row');
    await waitFor(()=>h.main().querySelectorAll('.approval-card').length===1,'the chat has it');
    await h.chat('two');await waitFor(()=>h.row('s').closest('[hidden]') && !h.row('two').closest('[hidden]'),'the cards change places');
  }finally{h.end();}
});
test('deletion of the open session closes it, and deletion of another one does not',async()=>{
  const h=await open(),remove=async id=>{h.row(id).closest('.session-entry').querySelector('.session-actions').click();h.$(`[data-delete-id="${id}"]`).click();await waitFor(()=>h.$('[role=dialog]'),'it asks first');[...h.$('[role=dialog]').querySelectorAll('button')].find(node=>!/cancel|keep/i.test(node.textContent)).click();await waitFor(()=>!h.row(id),'the row goes');await tick();};
  try{
    await h.chat('s');h.type('Still here');const box=h.box();await remove('two');assert.equal(h.box(),box);assert.equal(box.value,'Still here');
    await remove('s');assert.equal(h.$('.composer'),null);assert.ok(h.$('.no-chat'));assert.ok(h.side());
  }finally{h.end();}
});
test('an expired session clears both sides',async()=>{
  const h=await open({run:running});try{
    await h.chat('s');await waitFor(()=>h.streams.length===1,'the run is followed');h.server.user=null;await h.place('scheduled');await waitFor(()=>!h.$('.composer'),'the chat goes');
    assert.equal(h.side(),null);assert.equal(h.row('s'),null);assert.equal(h.streams[0].closed,true);
  }finally{h.end();}
});
const down=()=>{throw Object.assign(new Error('Down'),{status:503});},gone=()=>{throw Object.assign(new Error('Gone'),{status:404});};
for(const [name,answer,place] of [['opens Scheduled',()=>({kind:'inbox'}),'Scheduled'],['is gone',gone,'Sessions']])test(`a notification that ${name} after a retry leaves no old failure on the right`,async()=>{
  const h=await open({query:'?notification=n1',target:n=>n===1?down():answer()});try{
    await waitFor(()=>h.main().querySelector('.notification-target-retry button:not([disabled])'),'the failure shows');h.main().querySelector('.notification-target-retry button').click();
    await waitFor(()=>h.server.targets===2 && !h.$('.notification-target-retry'),'the failure goes');await waitFor(()=>h.heading()===place,'the place opens');assert.ok(h.main().querySelector('.no-chat'));
  }finally{h.end();}
});
test('a place that is opened while the failure shows keeps an open chat, and ends the retry',async()=>{
  let late;const h=await open({query:'?notification=n1',target:n=>n===1?down():new Promise(done=>{late=done;})});try{
    await waitFor(()=>h.$('.notification-target-retry button:not([disabled])'),'the failure shows');h.$('.notification-target-retry button').click();await waitFor(()=>late,'it is asked again');
    await h.place('scheduled');assert.ok(h.main().querySelector('.no-chat'));late({kind:'request',session_id:'two',run_id:'r2'});await tick();await tick();
    assert.equal(h.heading(),'Scheduled');assert.equal(h.$('.composer'),null,'a late answer does not open a chat');
  }finally{h.end();}
});
test('Clear local drafts also empties the box of the chat beside Settings',async()=>{
  const h=await open({run:running});try{
    await h.chat('s');await waitFor(()=>h.streams.length===1,'the run is followed');h.type('Private words');
    h.side().querySelector('[aria-label=Settings]').click();await waitFor(()=>h.heading()==='Settings','settings open');
    h.all('.side button').find(node=>node.textContent==='Clear local drafts').click();assert.match(h.$('.notice').textContent,/Local drafts cleared/);
    await waitFor(()=>h.$('.composer .photo-input') && h.box().value==='','the box is empty');await tick();await tick();
    assert.equal(h.box().value,'');assert.equal(h.heading(),'Settings');assert.match(h.main().textContent,/Answer in s/,'the chat stays open');
    assert.equal(h.streams.filter(stream=>!stream.closed).length,1);assert.deepEqual(h.sent().filter(line=>/runs/.test(line)),[]);
    assert.equal(Object.values({...h.win.sessionStorage}).some(value=>value.includes('Private words')),false);
  }finally{h.end();}
});
test('a failed notification stays on the right when the screen gets wide, and the list opens beside it',async()=>{
  const h=await open({width:390,query:'?notification=n1',target:n=>n===1?down():{kind:'inbox'},list:false});try{
    await waitFor(()=>h.$('.notification-target-retry button:not([disabled])'),'the failure shows');await h.resize(1180);
    await waitFor(()=>h.side()?.contains(h.row('s')),'the list opens');assert.ok(h.main().querySelector('.notification-target-retry'));assert.equal(h.all('.notification-target-retry').length,1);
    await h.resize(390);assert.ok(h.main().querySelector('.notification-target-retry'),'it stays when the screen gets narrow');await h.resize(1180);
    h.$('.notification-target-retry button').click();await waitFor(()=>h.heading()==='Scheduled','the retry works');assert.ok(h.main().querySelector('.no-chat'));assert.equal(h.server.targets,2);
  }finally{h.end();}
});
test('a screen that gets wide while a notification is looked up has the list, and then the chat',async()=>{
  let late;const h=await open({width:390,query:'?notification=n1',target:()=>new Promise(done=>{late=done;}),list:false});try{
    await waitFor(()=>late,'it is looked up');await h.resize(1180);await waitFor(()=>h.side()?.contains(h.row('s')),'the list opens');assert.ok(h.main().querySelector('.no-chat'));
    late({kind:'request',session_id:'two',run_id:'r2'});await waitFor(()=>h.$('.composer .photo-input'),'the chat opens');assert.equal(h.row('two').getAttribute('aria-current'),'true');
  }finally{h.end();}
});
