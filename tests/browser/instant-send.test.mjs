// A sent message shows at once and never twice. Real UI, synthetic server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const refused=status=>Object.assign(new Error('Synthetic refusal'),{status});

async function open({snapshot={items:[],run:null},post,upload,journal}={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[],posts=[];
  win.EventSource=class {constructor(url){this.url=url;this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){this.closed=true;}};
  win.URL.createObjectURL=file=>`blob:${file.name}`;win.URL.revokeObjectURL=()=>{};
  if(journal)win.sessionStorage.setItem('hermes:u:attempt:s1',JSON.stringify(journal));
  let current=snapshot;
  const app=await mountApp(doc,{clear(){},async request(path,options={}){
    if(path==='/auth/me')return {user:{id:'u',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s1',title:'Chat one'}],total:1};
    if(path.includes('/messages'))return path.includes('latest=true')?current:current.older;
    if(path.endsWith('/attachments'))return upload?upload():{id:'1'.repeat(32),status:'pending'};
    if(path==='/runs'){posts.push(options.body);return post(options.body,posts.length);}
    return {items:[]};
  }},win);
  const named=name=>[...doc.querySelectorAll('button')].find(el=>el.getAttribute('aria-label')===name || el.textContent.trim()===name);
  const h={doc,win,posts,streams,named,box:()=>doc.querySelector('textarea'),sent:()=>[...doc.querySelectorAll('.messages .user-message')],
    texts:()=>h.sent().map(node=>node.querySelector('.markdown').textContent.trim()),
    marker:()=>doc.querySelector('.send-state')?.textContent ?? null,
    journal:()=>JSON.parse(win.sessionStorage.getItem('hermes:u:attempt:s1')),draft:()=>win.sessionStorage.getItem('hermes:u:draft:s1'),
    click(name){const el=named(name);assert.ok(el,name);el.click();},
    type(text){const el=h.box();el.value=text;el.dispatchEvent(new win.Event('input',{bubbles:true}));},
    photo(name){const input=doc.querySelector('input[type=file]');Object.defineProperty(input,'files',{configurable:true,value:[new win.File(['synthetic'],name,{type:'image/png'})]});input.dispatchEvent(new win.Event('change'));},
    setSnapshot(value){current=value;},async leave(){h.click('Chats');await tick();},async enter(){doc.querySelector('.session-row').click();await tick();await tick();},
    end(){app.destroy();win.close();}};
  await h.enter();return h;
}
const accepted=(body,extra={})=>({id:'r1',session_id:'s1',input:body.input,idempotency_key:body.idempotency_key,status:'running',created_at:100,...extra});

test('the message shows and the box clears before the server replies',async()=>{
  const reply=deferred();const h=await open({post:()=>reply.promise});try{
    h.type('First\nline');h.click('Send message');
    assert.deepEqual(h.texts(),['First\nline'],'no wait for the server');assert.equal(h.box().value,'');assert.match(h.marker(),/Sending/);
    await tick();const node=h.sent()[0];
    reply.resolve(accepted(h.posts[0]));await tick();await tick();
    assert.equal(h.sent().length,1);assert.equal(h.sent()[0],node,'the same message is kept');assert.equal(h.marker(),null);
    assert.equal(node.dataset.historyRun,'r1');assert.equal(node.dataset.historyTime,'100');assert.ok(node.querySelector('time'));
    assert.equal(node.nextElementSibling,h.doc.querySelector('.live-message'));assert.equal(h.journal(),null);assert.equal(h.draft(),null);
  }finally{h.end();}
});

for(const status of [400,413,422,507])test(`a definite ${status} rejection removes the message and restores the text`,async()=>{
  const h=await open({post(){throw refused(status);}});try{
    h.type('  Keep this \n');h.click('Send message');assert.equal(h.sent().length,1);await tick();
    assert.equal(h.sent().length,0);assert.equal(h.box().value,'  Keep this \n');assert.equal(h.draft(),'  Keep this \n');assert.equal(h.journal(),null);
    assert.ok(h.doc.querySelector('.messages .empty'),'an empty chat looks empty again');
  }finally{h.end();}
});

test('a rejection keeps text typed while the message was being sent',async()=>{
  const reply=deferred();const h=await open({post:()=>reply.promise});try{
    h.type('Original');h.click('Send message');await tick();h.type('Newer thought');
    reply.reject(refused(413));await tick();
    assert.equal(h.sent().length,0);assert.equal(h.box().value,'Original\n\nNewer thought');assert.equal(h.draft(),'Original\n\nNewer thought');
  }finally{h.end();}
});

test('an uncertain send stays, marked, and is only retried by the reader with the same key',async()=>{
  const h=await open({post(body,count){if(count===1)throw new Error('Response lost');return accepted(body);}});try{
    h.type('Once');h.click('Send message');await tick();await tick();
    assert.deepEqual(h.texts(),['Once']);assert.match(h.marker(),/may already have been sent/i);assert.equal(h.posts.length,1,'nothing is resent');
    assert.equal(h.box().value,'Once','the unchanged text can be retried from the box');
    h.click('Send message');assert.equal(h.sent().length,1);assert.match(h.marker(),/Sending/);await tick();await tick();
    assert.equal(h.posts.length,2);assert.deepEqual(h.posts[1],h.posts[0]);assert.deepEqual(h.texts(),['Once']);assert.equal(h.marker(),null);assert.equal(h.box().value,'');
  }finally{h.end();}
});

test('an uncertain send can be retried without touching newer text',async()=>{
  const reply=deferred();const h=await open({post:(body,count)=>count===1?reply.promise:accepted(body)});try{
    h.type('Original');h.click('Send message');await tick();h.type('Newer thought');reply.reject(new Error('Response lost'));await tick();
    assert.equal(h.box().value,'Newer thought');assert.match(h.marker(),/may already have been sent/i);
    h.click('Retry this message');await tick();await tick();
    assert.deepEqual(h.posts[1],h.posts[0]);assert.deepEqual(h.texts(),['Original']);assert.equal(h.marker(),null);
    assert.equal(h.box().value,'Newer thought');assert.equal(h.draft(),'Newer thought');
  }finally{h.end();}
});

test('a newer message takes the retry away from an older uncertain one',async()=>{
  const h=await open({post(){throw new Error('Response lost');}});try{
    h.type('First');h.click('Send message');await tick();h.type('Second');h.click('Send message');await tick();
    assert.deepEqual(h.texts(),['First','Second']);assert.equal(h.doc.querySelectorAll('.send-state').length,2,'both stay marked');
    assert.equal(h.doc.querySelectorAll('[aria-label="Retry this message"]').length,1);assert.ok(h.sent()[1].querySelector('[aria-label="Retry this message"]'));
  }finally{h.end();}
});

for(const text of ['Something else','Yes'])test(`text typed while sending survives acceptance: ${text}`,async()=>{
  const reply=deferred();const h=await open({post:()=>reply.promise});try{
    h.type('Yes');h.click('Send message');await tick();h.type(text);reply.resolve(accepted(h.posts[0]));await tick();await tick();
    assert.deepEqual(h.texts(),['Yes']);assert.equal(h.box().value,text);assert.equal(h.draft(),text);
  }finally{h.end();}
});

const attempt={input:'Lost reply',idempotency_key:'k1',attachment_ids:[]};
test('a reload shows an uncertain send once and never resends it',async()=>{
  const h=await open({journal:attempt,post:body=>accepted(body)});try{
    assert.deepEqual(h.texts(),['Lost reply']);assert.match(h.marker(),/may already have been sent/i);assert.equal(h.posts.length,0);
    h.click('Retry this message');await tick();await tick();
    assert.deepEqual(h.posts,[{session_id:'s1',input:'Lost reply',idempotency_key:'k1'}]);assert.deepEqual(h.texts(),['Lost reply']);assert.equal(h.marker(),null);
  }finally{h.end();}
});
for(const [name,snapshot] of [
  ['the running overlay',{items:[],run:{id:'r1',session_id:'s1',input:'Lost reply',idempotency_key:'k1',status:'running'}}],
  ['saved history',{items:[{id:1,role:'user',content:'Lost reply',run_id:'r1',idempotency_key:'k1'},{id:2,role:'assistant',content:'Done'},{id:3,role:'user',content:'Other',run_id:'r2'}],run:null,last_run:{id:'r2',session_id:'s1',status:'completed',idempotency_key:'k2'}}],
])test(`a reload does not repeat a message that already arrived in ${name}`,async()=>{
  const h=await open({journal:attempt,snapshot});try{
    assert.equal(h.texts().filter(text=>text==='Lost reply').length,1);assert.equal(h.marker(),null);assert.equal(h.journal(),null,'the send is settled');
  }finally{h.end();}
});
test('older history that holds the message settles the uncertain copy',async()=>{
  const h=await open({journal:attempt,snapshot:{items:[{id:9,role:'user',content:'Later'}],offset:1,total:2,run:null,older:{items:[{id:1,role:'user',content:'Lost reply',run_id:'r1',idempotency_key:'k1'}],offset:0,total:2}}});try{
    assert.equal(h.texts().filter(text=>text==='Lost reply').length,1);assert.ok(h.marker());
    h.click('Load older messages');await tick();await tick();
    assert.deepEqual(h.texts(),['Lost reply','Later']);assert.equal(h.marker(),null);assert.equal(h.journal(),null);
  }finally{h.end();}
});
test('a retry that returns a saved run shows neither the message nor its answer again',async()=>{
  const items=[{id:1,role:'user',content:'Lost reply',run_id:'r1'},{id:2,role:'assistant',content:'Saved answer'}];
  const h=await open({journal:attempt,snapshot:{items,run:null},post:body=>accepted(body,{status:'completed',output:'Saved answer',updated_at:120})});try{
    h.click('Retry this message');await tick();await tick();
    assert.deepEqual(h.texts(),['Lost reply']);assert.equal(h.doc.querySelector('.messages').textContent.split('Saved answer').length-1,1);
    assert.equal(h.journal(),null);assert.equal(h.named('Send message').disabled,false);
  }finally{h.end();}
});

test('a retry pressed during another run explains the wait and sends nothing',async()=>{
  const h=await open({journal:attempt,snapshot:{items:[],run:{id:'r9',session_id:'s1',input:'Other work',status:'running'}},post:body=>accepted(body)});try{
    assert.deepEqual(h.texts(),['Lost reply','Other work']);h.click('Retry this message');await tick();
    assert.equal(h.posts.length,0);assert.match(h.doc.querySelector('.notice').textContent,/current run has finished/i);assert.ok(h.marker());
  }finally{h.end();}
});

test('leaving and reopening during the send shows one message and follows the accepted run',async()=>{
  const reply=deferred();const h=await open({post:()=>reply.promise});try{
    h.type('Slow');h.click('Send message');await tick();await h.leave();await h.enter();
    assert.deepEqual(h.texts(),['Slow']);assert.match(h.marker(),/Sending/);
    reply.resolve(accepted(h.posts[0]));await tick();await tick();
    assert.deepEqual(h.texts(),['Slow']);assert.equal(h.marker(),null);assert.equal(h.box().value,'','the sent text does not invite a second send');
    assert.equal(h.streams.length,1);assert.equal(h.posts.length,1);assert.equal(h.journal(),null);
  }finally{h.end();}
});
test('a rejection that arrives after reopening removes the message there',async()=>{
  const reply=deferred();const h=await open({post:()=>reply.promise});try{
    h.type('Slow');h.click('Send message');await tick();h.type('Newer');await h.leave();await h.enter();assert.deepEqual(h.texts(),['Slow']);
    reply.reject(refused(422));await tick();
    assert.equal(h.sent().length,0);assert.equal(h.box().value,'Slow\n\nNewer');assert.equal(h.draft(),'Slow\n\nNewer');
  }finally{h.end();}
});
test('a rejection that arrives while the chat is closed keeps both texts in the draft',async()=>{
  const reply=deferred();const h=await open({post:()=>reply.promise});try{
    h.type('Slow');h.click('Send message');await tick();h.type('Newer');await h.leave();reply.reject(refused(422));await tick();await h.enter();
    assert.equal(h.sent().length,0);assert.equal(h.box().value,'Slow\n\nNewer');
  }finally{h.end();}
});

test('photos move into the message and come back after a rejection',async()=>{
  const reply=deferred();const h=await open({post:()=>reply.promise});try{
    h.type('Look');h.photo('one.png');h.click('Send message');
    assert.equal(h.sent()[0].querySelector('.message-photos img').getAttribute('src'),'blob:one.png');
    await tick();await tick();assert.equal(h.posts.length,1);assert.equal(h.doc.querySelector('.photo-tray').hidden,true,'the box is clear while sending');
    reply.reject(refused(413));await tick();
    assert.equal(h.sent().length,0);assert.equal(h.box().value,'Look');assert.equal(h.doc.querySelectorAll('.photo-preview').length,1);assert.equal(h.named('Remove photo 1').disabled,false);
  }finally{h.end();}
});
test('an accepted photo message keeps its photo and shows it once',async()=>{
  const h=await open({post:body=>accepted(body,{attachments:[{id:'1'.repeat(32),status:'bound'}]})});try{
    h.photo('one.png');h.click('Send message');await tick();await tick();await tick();
    const images=[...h.doc.querySelectorAll('.message-photos img')];assert.equal(images.length,1);assert.match(images[0].getAttribute('src'),/attachments\/1{32}$/);
    assert.equal(h.sent().length,1);assert.equal(h.doc.querySelectorAll('.photo-preview').length,0);
  }finally{h.end();}
});

for(const outcome of ['accepted','rejected'])test(`a photo send that is ${outcome} after reopening leaves the photos usable`,async()=>{
  const reply=deferred();const h=await open({post:()=>reply.promise});try{
    h.type('Look');h.photo('one.png');h.click('Send message');await tick();await tick();assert.equal(h.posts.length,1);
    await h.leave();await h.enter();h.photo('two.png');await tick();
    if(outcome==='accepted')reply.resolve(accepted(h.posts[0],{attachments:[{id:'1'.repeat(32),status:'bound'}]}));else reply.reject(refused(413));
    await tick();await tick();
    const removes=[...h.doc.querySelectorAll('.photo-tray button')];
    assert.equal(removes.length,outcome==='accepted'?1:2,'a sent photo is no longer selected and a newer one stays');
    assert.ok(removes.every(node=>!node.disabled),'every photo left can be removed');
    assert.equal(h.sent().length,outcome==='accepted'?1:0);
  }finally{h.end();}
});
