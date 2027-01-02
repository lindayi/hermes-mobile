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
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[],posts=[],deletes=[],runs=new Map();
  win.EventSource=class {constructor(url){this.url=url;this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){this.closed=true;}};
  win.URL.createObjectURL=file=>`blob:${file.name}`;win.URL.revokeObjectURL=()=>{};
  if(journal)win.sessionStorage.setItem('hermes:u:attempt:s1',JSON.stringify(journal));
  let current=snapshot;
  const app=await mountApp(doc,{clear(){},async request(path,options={}){
    if(path==='/auth/me')return {user:{id:'u',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s1',title:'Chat one'}],total:1};
    if(path.includes('/messages'))return path.includes('latest=true')?current:current.older;
    if(options.method==='DELETE')deletes.push(path);
    if(path.endsWith('/attachments'))return upload?upload():{id:'1'.repeat(32),status:'pending'};
    if(path==='/runs'){posts.push(options.body);return post(options.body,posts.length);}
    if(path.startsWith('/runs/') && runs.has(path.slice(6)))return runs.get(path.slice(6));
    return {items:[]};
  }},win);
  const named=name=>[...doc.querySelectorAll('button')].find(el=>el.getAttribute('aria-label')===name || el.textContent.trim()===name);
  const h={doc,win,posts,deletes,runs,streams,named,box:()=>doc.querySelector('textarea'),sent:()=>[...doc.querySelectorAll('.messages .user-message')],
    texts:()=>h.sent().map(node=>node.querySelector('.markdown').textContent.trim()),
    marker:()=>doc.querySelector('.send-state')?.textContent ?? null,
    journal:()=>JSON.parse(win.sessionStorage.getItem('hermes:u:attempt:s1')),draft:()=>win.sessionStorage.getItem('hermes:u:draft:s1'),
    click(name){const el=named(name);assert.ok(el,name);el.click();},
    type(text){const el=h.box();el.value=text;el.dispatchEvent(new win.Event('input',{bubbles:true}));},
    photo(name){const input=doc.querySelector('input[type=file]');Object.defineProperty(input,'files',{configurable:true,value:[new win.File(['synthetic'],name,{type:'image/png'})]});input.dispatchEvent(new win.Event('change'));},
    setSnapshot(value){current=value;},async leave(){h.click('Sessions');await tick();},async enter(){doc.querySelector('.session-row').click();await tick();await tick();},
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

test('Try again on an older failed turn never replaces the kept text of an uncertain send',async()=>{
  const failed={items:[{id:1,role:'user',content:'Old request',timestamp:10,run_id:'old',run_status:'failed',run_created_at:10,run_updated_at:20}],run:null};
  const h=await open({snapshot:failed,post(){throw new Error('Response lost');}});try{
    h.click('Try again');assert.equal(h.box().value,'Old request','an empty box takes the request');
    h.type('Once');h.click('Send message');await tick();await tick();
    assert.equal(h.box().value,'Once');assert.match(h.marker(),/may already have been sent/i);
    h.click('Try again');assert.equal(h.box().value,'Once');assert.equal(h.posts.length,1,'nothing is sent');
    h.click('Send message');await tick();await tick();assert.deepEqual(h.posts[1],h.posts[0],'the retry keeps its own key');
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
for(const status of ['running','completed'])test(`a message accepted as ${status} while the chat is still opening is kept and followed`,async()=>{
  const reply=deferred(),read=deferred();const h=await open({post:()=>reply.promise});try{
    h.type('Slow');h.click('Send message');await tick();await h.leave();h.setSnapshot(read.promise);await h.enter();
    reply.resolve(accepted(h.posts[0],status==='completed'?{status,output:'Its answer',updated_at:105}:{}));await tick();await tick();
    // The server read this history before it accepted the message.
    read.resolve({items:[],run:null});await tick();await tick();await tick();
    assert.deepEqual(h.texts(),['Slow']);assert.equal(h.marker(),null);assert.equal(h.box().value,'');assert.equal(h.journal(),null);assert.equal(h.posts.length,1);
    if(status==='running')assert.equal(h.streams.filter(stream=>!stream.closed).length,1,'the run is followed');
    else assert.equal(h.doc.querySelector('.messages').textContent.split('Its answer').length-1,1,'its answer shows once');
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

test('a rejected message gives its text back although a later message is in the journal',async()=>{
  const replies=[deferred(),deferred()];const h=await open({post:(body,count)=>replies[count-1].promise});try{
    h.type('First');h.click('Send message');await tick();await h.leave();await h.enter();
    h.type('Second');h.click('Send message');await tick();assert.deepEqual(h.texts(),['First','Second']);assert.equal(h.journal().input,'Second');
    replies[0].reject(refused(422));await tick();
    assert.deepEqual(h.texts(),['Second']);assert.equal(h.box().value,'First');assert.equal(h.draft(),'First');assert.equal(h.journal().input,'Second','the later send is untouched');
    replies[1].resolve(accepted(h.posts[1]));await tick();await tick();
    assert.deepEqual(h.texts(),['Second']);assert.equal(h.box().value,'First','its acceptance does not clear the other text');assert.equal(h.draft(),'First');assert.equal(h.posts.length,2);
  }finally{h.end();}
});
test('photos leave the box before they are uploaded and come back when an upload fails',async()=>{
  const uploads=[deferred(),deferred()];let count=0;const h=await open({post:body=>accepted(body),upload:()=>uploads[count++].promise}),tray=()=>[...h.doc.querySelectorAll('.photo-preview img')].map(node=>node.getAttribute('src'));try{
    h.type('Look');h.photo('one.png');h.photo('two.png');h.click('Send message');
    assert.deepEqual(tray(),[],'they are in the message');assert.equal(h.sent()[0].querySelectorAll('.message-photos img').length,2);assert.equal(h.named('Remove photo 1'),undefined,'so nothing can take them out of it');
    await tick();h.photo('newer.png');assert.deepEqual(tray(),['blob:newer.png']);
    uploads[0].resolve({id:'1'.repeat(32),status:'pending'});await tick();uploads[1].reject(refused(503));await tick();await tick();
    assert.deepEqual(tray(),['blob:one.png','blob:two.png','blob:newer.png']);assert.ok([1,2,3].every(number=>!h.named(`Remove photo ${number}`).disabled));
    assert.equal(h.sent().length,0);assert.equal(h.box().value,'Look');assert.equal(h.posts.length,0);assert.equal(h.journal(),null);
  }finally{h.end();}
});

test('the same words cannot be sent again while they are still on their way',async()=>{
  const reply=deferred();const h=await open({post:()=>reply.promise});try{
    h.type('Yes');h.click('Send message');await tick();await h.leave();await h.enter();assert.equal(h.box().value,'','the message has the text');
    h.type('Yes');h.click('Send message');await tick();
    assert.equal(h.posts.length,1);assert.deepEqual(h.texts(),['Yes']);assert.equal(h.box().value,'Yes');assert.match(h.doc.querySelector('.notice').textContent,/still being sent/);
    reply.resolve(accepted(h.posts[0],{status:'completed',output:'Done',updated_at:120}));await tick();await tick();assert.equal(h.box().value,'Yes','it is a newer draft');assert.equal(h.draft(),'Yes');
  }finally{h.end();}
});
test('leaving during an upload releases what was uploaded at once and keeps the files for later',async()=>{
  const second=deferred();let count=0;const h=await open({post:body=>accepted(body),upload:()=>++count===2?second.promise:{id:String(count).repeat(32),status:'pending'}});try{
    h.type('Look');h.photo('one.png');h.photo('two.png');h.click('Send message');await tick();await tick();assert.equal(count,2);
    await h.leave();assert.deepEqual(h.deletes,[`/sessions/s1/attachments/${'1'.repeat(32)}`]);
    second.resolve({id:'2'.repeat(32),status:'pending'});await tick();assert.deepEqual(h.deletes.slice(1),[`/sessions/s1/attachments/${'2'.repeat(32)}`]);assert.equal(h.posts.length,0);
    await h.enter();assert.equal(h.doc.querySelectorAll('.photo-preview').length,2);assert.equal(h.box().value,'Look');h.click('Send message');await tick();await tick();await tick();
    assert.deepEqual(h.posts.map(post=>post.attachments),[['3'.repeat(32),'4'.repeat(32)]],'released uploads are not used again');
  }finally{h.end();}
});

test('reopening during an upload gives the text and the photos back at once, and the old upload cannot touch them',async()=>{
  const old=deferred();let count=0;const h=await open({post:body=>accepted(body),upload:()=>++count===2?old.promise:{id:String(count).repeat(32),status:'pending'}});try{
    h.type('Look');h.photo('one.png');h.photo('two.png');h.click('Send message');await tick();await tick();assert.equal(count,2);
    await h.leave();await h.enter();
    const tray=()=>[...h.doc.querySelectorAll('.photo-preview img')].map(node=>node.getAttribute('src'));
    assert.deepEqual(tray(),['blob:one.png','blob:two.png']);assert.equal(h.box().value,'Look');assert.equal(h.sent().length,0);assert.match(h.doc.querySelector('.photo-status').textContent,/not sent/);
    h.click('Send message');await tick();await tick();await tick();assert.deepEqual(h.posts.map(post=>post.attachments),[['3'.repeat(32),'4'.repeat(32)]]);
    old.resolve({id:'2'.repeat(32),status:'pending'});await tick();await tick();
    assert.deepEqual(h.deletes,['1','2'].map(id=>`/sessions/s1/attachments/${id.repeat(32)}`),'only the old uploads are released');
    assert.equal(h.posts.length,1);assert.deepEqual(h.texts(),['Look']);assert.deepEqual(tray(),[]);
  }finally{h.end();}
});

// What was written and picked must be somewhere, once, whatever happens and whenever.
const FIRST='First words',NEWER='Newer thought',SECOND='Second message';
const OUTCOMES=['accepted','rejected','uncertain, then found in history','upload fails'],TIMES=['chat still open','chat left','chat reopened'];
const LATER=['nothing newer','newer text','the same words again','a second message','a second message that is accepted first','a second message that is uncertain first','a newer photo'];
function possible(outcome,time,later,photo) {
  const second=later.startsWith('a second');
  if(outcome==='upload fails' && !photo)return false;
  // An unsent selection never survived leaving the chat, and a photo message must be settled before another one is sent.
  if(later==='a newer photo' && time==='chat left' || second && photo)return false;
  // Send is off while the message is on its way, so in the same chat another one can only follow an uncertain one.
  if(second && time==='chat still open' && (!outcome.startsWith('uncertain') || later.endsWith(' first')))return false;
  // Opening the chat again already gives this message back, words and photos.
  return !(outcome==='upload fails' && time==='chat reopened' && later==='the same words again');
}
for(const outcome of OUTCOMES)for(const time of TIMES)for(const later of LATER)for(const photo of [false,true]){
  if(!possible(outcome,time,later,photo))continue;
  test(`send table: ${photo?'photo message':'message'}, ${outcome}, ${time}, ${later}`,async()=>{
    const replies=[deferred(),deferred()],upload=deferred(),history=[],second=later.startsWith('a second'),fails=outcome==='upload fails';let id=1;
    const h=await open({snapshot:{items:[],total:0,offset:0,run:null},post:(body,count)=>replies[count-1].promise,upload:()=>fails?upload.promise:{id:'1'.repeat(32),status:'pending'}});
    const settle=async()=>{for(let i=0;i<4;i++)await tick();};
    const attachments=()=>photo?[{id:'1'.repeat(32),status:'bound'}]:[];
    const save=(post,run)=>{history.push({id:id++,role:'user',content:post.input,timestamp:100+id,run_id:run,idempotency_key:post.idempotency_key,...(post.input===FIRST && photo?{attachments:attachments()}:{})},{id:id++,role:'assistant',content:`Answer to ${post.input}`,timestamp:100+id});h.setSnapshot({items:[...history],total:history.length,offset:0,run:null});};
    const accept=async index=>{
      const post=h.posts[index],run=accepted(post,{id:`run${index}`,status:'completed',output:`Answer to ${post.input}`,updated_at:120,...(index===0?{attachments:attachments()}:{})});
      h.runs.set(run.id,run);save(post,run.id);replies[index].resolve(run);await settle();
    };
    const write=text=>h.type(h.box().value.trim()?`${h.box().value}\n\n${text}`:text);
    const count=(text,part)=>text.split(part).length-1,tray=()=>[...h.doc.querySelectorAll('.photo-preview img')].map(node=>node.getAttribute('src'));
    // Every piece is in the chat or in the box, and only in one of them.
    const whole=(firstSent,label)=>{
      const again=later==='the same words again',box=h.box().value,own=firstSent && !again?0:1;
      assert.equal(h.texts().filter(text=>text===FIRST).length,firstSent?1:0,`${label}: the message in the chat`);
      assert.equal(count(box,FIRST),own,`${label}: its words in the box`);assert.equal(count(box,NEWER),later==='newer text'?1:0,`${label}: the newer text`);
      assert.equal(box.replace(FIRST,'').replace(NEWER,'').trim(),later.endsWith('uncertain first') && h.journal() && firstSent?SECOND:'',`${label}: nothing else in the box, unless the unchanged text can be retried`);if(h.journal()===null)assert.equal((h.draft() ?? '').trim(),box.trim(),`${label}: the draft is what the box shows`);
      const newer=later==='a newer photo'?1:0;
      assert.equal(tray().filter(src=>!src.includes('newer')).length,photo && !firstSent?1:0,`${label}: its photo in the box`);assert.equal(tray().filter(src=>src.includes('newer')).length,newer,`${label}: the newer photo`);
      assert.equal([...h.doc.querySelectorAll('.message-photos img')].length,photo && firstSent?1:0,`${label}: its photo in the chat`);
    };
    const free=label=>{
      for(const node of h.doc.querySelectorAll('.photo-remove'))assert.equal(node.disabled,false,`${label}: ${node.getAttribute('aria-label')}`);
      assert.equal(h.named('Send message')?.disabled,false,`${label}: Send`);assert.equal(h.named('Add photos or files').disabled,false,`${label}: Add photos`);assert.equal(h.box().disabled,false);
      assert.equal(h.journal(),null,`${label}: no attempt stays open`);assert.equal(h.doc.querySelector('.send-state'),null,`${label}: no mark stays`);
    };
    try{
      h.type(FIRST);if(photo)h.photo('one.png');h.click('Send message');await settle();
      assert.deepEqual(h.texts(),[FIRST]);assert.equal(h.box().value,'');assert.deepEqual(tray(),[],'the message has the photo');
      const sendSecond=async()=>{h.type(SECOND);h.click('Send message');await settle();};
      const work=async()=>{
        if(later==='newer text')write(NEWER);else if(later==='the same words again')write(FIRST);else if(later==='a newer photo')h.photo('newer.png');
        else if(second && time!=='chat still open')await sendSecond();
        if(later.endsWith('accepted first'))await accept(1);
        if(later.endsWith('uncertain first')){replies[1].reject(new Error('Response lost'));await settle();}
      };
      if(time==='chat reopened' || time==='chat left' && second){await h.leave();await h.enter();}
      if(fails && time==='chat reopened')assert.match(h.doc.querySelector('.photo-status').textContent,/not sent/);
      await work();if(time==='chat left')await h.leave();
      if(outcome==='accepted')await accept(0);
      else if(outcome==='rejected')replies[0].reject(refused(422));
      else if(fails)upload.reject(refused(503));
      else{
        replies[0].reject(new Error('Response lost'));await settle();
        if(time==='chat left')await h.enter();
        assert.ok(h.sent().find(node=>node.querySelector('.markdown').textContent.trim()===FIRST).querySelector('.send-state'),'marked as uncertain');assert.equal(h.posts.filter(post=>post.input===FIRST).length,1);
        assert.equal(h.doc.querySelectorAll('[aria-label="Retry this message"]').length,second && time!=='chat still open' && !later.endsWith('uncertain first')?0:1,'only the newest attempt can be retried');
        if(second && time==='chat still open')await sendSecond();
        if(time==='chat left')await h.leave();
        save(h.posts[0],'run0');if(time!=='chat left')h.win.dispatchEvent(new h.win.Event('focus'));
      }
      await settle();if(time==='chat left')await h.enter();await settle();
      const sent=outcome==='accepted' || outcome.startsWith('uncertain'),pending=second && !later.endsWith('accepted first');
      whole(sent,'after the outcome');
      if(pending){assert.equal(h.journal().input,SECOND);if(later.endsWith('uncertain first'))save(h.posts[1],'run1');else await accept(1);if(time==='chat left'){await h.leave();await h.enter();}else h.win.dispatchEvent(new h.win.Event('focus'));await settle();whole(sent,'after the second is accepted');}
      free('at the end');
      if(second)assert.equal(h.texts().filter(text=>text===SECOND).length,1);
      // Without an open message left, the chat reads as history has it.
      const answers=()=>[...h.doc.querySelectorAll('.messages .user-message .markdown,.messages .assistant-message .markdown,.messages .live-message>.message-body')].map(node=>node.textContent.trim()).filter(Boolean);
      assert.equal(new Set(answers()).size,answers().length,'no answer is shown twice');
      const inputs=h.posts.map(post=>post.input).sort();assert.deepEqual(inputs,[...(fails?[]:[FIRST]),...(second?[SECOND]:[])],'nothing is sent twice');assert.equal(new Set(h.posts.map(post=>post.idempotency_key)).size,h.posts.length);
      const box=h.box().value;await h.leave();await h.enter();assert.equal(h.box().value,box,'the draft survives');assert.equal(h.texts().filter(text=>text===FIRST).length,sent?1:0);assert.equal(h.posts.length,inputs.length);
    }finally{h.end();}
  });
}
