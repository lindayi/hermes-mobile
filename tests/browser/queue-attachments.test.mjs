// Photos and files on queued messages. Real UI, one small synthetic server for uploads and the queue.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=(ms=5)=>new Promise(resolve=>setTimeout(resolve,ms));
const settle=async()=>{for(let i=0;i<4;i++)await tick();};
const failure=(status,message='Synthetic refusal',code='')=>Object.assign(new Error(message),{status,code});
const running={id:'r1',session_id:'s1',status:'running',input:'First',created_at:100};
const photoWords='Please describe the attached image(s), including any visible text.',fileWords='Please look at the attached file(s).';
const queueKey='hermes:u:queue:s1',draftKey='hermes:u:draft:s1';

// Uploads, items and receipts as the real server keeps them. hold(match) stops the next
// request that matches: accept() lets it reach the server, lose() also drops its answer,
// and fail() stops it on the way.
function server({run=running,steering=true}={}) {
  const s={items:[],uploads:new Map(),receipts:{},revision:0,number:0,paused:null,sent:null,run,last:null,history:[],steering,calls:[],posts:[],held:[],rules:[]};
  const entry=id=>{const {state,key,...shown}=[...s.uploads.values()].find(item=>item.id===id);return {...shown,status:'queued',session_id:'s1'};};
  s.view=extra=>({items:s.items.map(item=>({...item,attachments:item.attachments.map(entry)})),paused:s.paused,waiting:null,sent:s.sent,revision:s.revision,limit:20,...extra});
  const claim=(ids,mine=[])=>{for(const id of ids){const found=[...s.uploads.values()].find(item=>item.id===id);if(!found || !mine.includes(id) && found.state!=='pending')throw failure(409,found?.state==='queued'?'A selected attachment already belongs to another message.':'A selected attachment is no longer available for this Session.','attachment_error');}};
  const mark=(ids,state)=>{for(const item of s.uploads.values())if(ids.includes(item.id))item.state=state;};
  const answer=(path,{method='GET',body,rawBody,headers}={})=>{
    s.calls.push(`${method} ${path}`);
    if(path==='/auth/me')return {user:{id:'u',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s1',title:'Chat one'}],total:1,deletion_available:true};
    if(path.includes('/messages'))return {items:s.history,offset:0,total:s.history.length,run:s.run,last_run:s.run?null:s.last};
    if(path.endsWith('/controls'))return {steering:s.steering,attempts:[]};
    if(path==='/runs'){s.posts.push(['run',body]);return {...running,id:'direct',input:body.input,idempotency_key:body.idempotency_key,status:'completed'};}
    if(path.startsWith('/runs/'))return s.run || s.last;
    const stored=/^\/sessions\/s1\/(files|attachments)(?:\/([0-9a-f]{32}))?$/.exec(path);
    if(stored && method==='POST'){
      const key=headers['Idempotency-Key'],kind=stored[1]==='files'?'file':'photo';
      if(!s.uploads.has(key))s.uploads.set(key,{key,id:String(s.uploads.size+1).padStart(32,'0'),kind,state:'pending',size:rawBody.size,...(kind==='file'?{name:decodeURIComponent(headers['X-File-Name'])}:{})});
      const {state,key:_,...shown}=s.uploads.get(key);return {...shown,status:state};
    }
    if(stored && method==='DELETE'){const item=[...s.uploads.values()].find(item=>item.id===stored[2]);if(item.state!=='pending')throw failure(409,'This file belongs to a queued message. Edit or remove that message.');item.state='released';return {released:true};}
    const [route,query]=path.split('?'),match=route.match(/^\/sessions\/s1\/queue(?:\/([^/]+))?(?:\/(next))?$/);if(!match)return {items:[]};
    if(method==='GET'){const key=new URLSearchParams(query).get('key');return s.view(key?{receipt:{idempotency_key:key,state:s.receipts[key] || null}}:{});}
    s.posts.push([`${method} ${match[1] || ''}`,body]);
    if(match[1]==='resume'){s.paused=null;s.revision++;return s.view();}
    const ids=body.attachments;
    if(!match[1]){
      if(s.receipts[body.idempotency_key])return s.view();
      claim(ids || []);mark(ids || [],'queued');s.revision++;s.receipts[body.idempotency_key]='queued';
      s.items.push({id:`q${++s.number}`,input:body.input,attachments:ids || [],idempotency_key:body.idempotency_key,selection:null,default_model:null,revision:1,state:'queued',created_at:1});
      return s.view();
    }
    const item=s.items.find(item=>item.id===match[1]);if(!item)throw failure(409,'This message has already started, so it cannot be changed.');
    const same=method==='PATCH' && item.input===body.input && (!ids || ids.join()===item.attachments.join());if(same)return s.view();
    if(item.revision!==body.revision)throw failure(409,'This message was changed on another device. Check it and try again.');
    if(method==='DELETE'){s.items.splice(s.items.indexOf(item),1);mark(item.attachments,'released');}
    else if(match[2]){s.items.splice(s.items.indexOf(item),1);s.items.unshift(item);}
    else{if(ids){claim(ids,item.attachments);mark(item.attachments,'released');mark(ids,'queued');item.attachments=ids;}item.input=body.input;item.revision++;}
    s.revision++;return s.view();
  };
  s.request=async(path,options={})=>{
    const name=`${options.method || 'GET'} ${path}`,rule=s.rules.findIndex(match=>match.test(name));
    if(rule<0)return structuredClone(answer(path,options));
    s.rules.splice(rule,1);
    return new Promise((resolve,reject)=>s.held.push({name,body:options.body,
      async accept(){try{resolve(structuredClone(answer(path,options)));}catch(error){reject(error);}await settle();},
      async lose(){try{answer(path,options);}catch{}reject(new Error('Reply lost'));await settle();},
      async fail(error=new Error('Network')){reject(error);await settle();}}));
  };
  s.hold=match=>{s.rules.push(match);};
  s.attached=id=>s.items.filter(item=>item.attachments.includes(id)).length;
  s.names=item=>item.attachments.map(id=>entry(id).name || 'photo');
  s.states=()=>Object.fromEntries([...s.uploads.values()].map(item=>[item.name || 'photo',item.state]));
  return s;
}

async function open(s,{storage={}}={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[],urls=new Set();
  win.EventSource=class {constructor(url){this.url=url;this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){this.closed=true;}};
  let made=0;win.URL.createObjectURL=file=>{const url=`blob:${file.name}#${++made}`;urls.add(url);return url;};win.URL.revokeObjectURL=url=>urls.delete(url);
  for(const [key,value] of Object.entries(storage))win.sessionStorage.setItem(key,value);
  const app=await mountApp(doc,{clear(){},request:(...args)=>s.request(...args)},win);
  const visible=el=>!el.closest('[hidden]') && !el.hidden && !el.closest('[inert]');
  const names=root=>[...root.querySelectorAll('.file-chip .file-name')].map(node=>node.title);
  const h={doc,win,urls,streams,
    named:(name,root=doc)=>[...root.querySelectorAll('button')].find(el=>(el.getAttribute('aria-label') || el.textContent.trim())===name && visible(el)) || null,
    click(name,root){const el=h.named(name,root);assert.ok(el,name);assert.equal(el.disabled,false,`${name} is enabled`);el.click();},
    box:()=>doc.querySelector('textarea[name=message]'),
    type(text,box=h.box()){box.value=text;box.dispatchEvent(new win.Event('input',{bubbles:true}));},
    file:(name,body='synthetic',type='')=>new win.File([body],name,{type}),
    picture:(name='p.png')=>new win.File(['png'],name,{type:'image/png'}),
    pick(files,input=doc.querySelector('.composer .photo-input')){Object.defineProperty(input,'files',{configurable:true,value:files});input.dispatchEvent(new win.Event('change'));},
    chosen:()=>[...names(doc.querySelector('.composer .photo-tray')),...[...doc.querySelectorAll('.composer .photo-preview')].map(()=>'photo')],
    status:()=>{const node=doc.querySelector('.photo-status');return node.hidden?'':node.textContent;},
    panel:()=>doc.querySelector('.message-queue'),
    rows:()=>h.panel().hidden?[]:[...h.panel().querySelectorAll('li')].map(row=>({text:row.querySelector('.queue-text>p:not(.caption)')?.textContent || '',files:names(row),photos:row.querySelectorAll('.queue-files img').length})),
    editor:()=>doc.querySelector('.queue-editor'),
    send(){h.click(h.named('Queue message')?'Queue message':'Choose how to send');if(h.named('Queue'))h.click('Queue');},
    stored:()=>JSON.parse(win.sessionStorage.getItem(queueKey) || '[]'),
    storage:()=>({...win.sessionStorage}),
    focus:async()=>{win.dispatchEvent(new win.Event('focus'));await settle();},
    async enter(){doc.querySelector('.session-row').click();await settle();},async leave(){h.click('Sessions');await settle();},
    async done(status='completed'){streams.findLast(stream=>stream.url.includes('/runs/')).on.done({data:JSON.stringify({status,output:'Answer',updated_at:150}),lastEventId:'9'});await settle();},
    stuck:()=>[...doc.querySelectorAll('.composer button')].filter(el=>visible(el) && el.disabled).map(el=>el.getAttribute('aria-label') || el.textContent),
    end(){app.destroy();win.close();}};
  await h.enter();return h;
}
const using=(name,options,run)=>test(name,async()=>{const s=server(options),h=await open(s);try{await run(h,s);}finally{h.end();}});

// -- queue --------------------------------------------------------------------

using('Queue uploads first, sends the IDs in order, and the list shows what waits',{},async(h,s)=>{
  assert.equal(h.named('Add photos or files').disabled,false,'attachments can be added during a run');
  h.pick([h.file('report with a long name.pdf','x'.repeat(2048)),h.picture(),h.file('b.txt')]);h.type('Look at these');
  h.click('Choose how to send');assert.equal(h.named('Guide').disabled,true);assert.match(h.named('Guide').textContent,/Only text can be sent to this run/);
  s.hold(/POST .*\/files$/);h.click('Queue');await tick();
  assert.equal(h.status(),'Uploading attachment 1 of 3…');assert.equal(s.posts.length,0);assert.deepEqual(h.stored().filter(item=>!item.upload_pending),[]);
  for(const name of ['Remove report with a long name.pdf','Remove photo 1'])assert.equal(h.named(name).disabled,true,'it is on its way');
  await s.held[0].accept();
  const [[route,body]]=s.posts;assert.equal(route,'POST ');assert.equal(body.input,'Look at these');
  assert.deepEqual(body.attachments,[1,2,3].map(number=>String(number).padStart(32,'0')));assert.deepEqual(Object.keys(body).sort(),['attachments','idempotency_key','input'],'no name or size goes with it');
  assert.deepEqual(h.rows(),[{text:'Look at these',files:['report with a long name.pdf','b.txt'],photos:1}]);
  assert.equal(h.box().value,'');assert.deepEqual(h.chosen(),[]);assert.equal(h.status(),'');assert.deepEqual(h.stored(),[]);
  assert.equal(s.calls.some(call=>call.startsWith('DELETE')),false,'they belong to the message now');assert.equal(h.urls.size,0);assert.deepEqual(h.stuck(),[]);
  const image=h.panel().querySelector('.queue-files img');assert.equal(image.getAttribute('src'),`/hermes/app-api/sessions/s1/attachments/${'2'.padStart(32,'0')}`);assert.equal(image.alt,'Photo 1');
  await h.focus();s.revision++;s.paused={code:'failed',reason:'Paused because the last run failed.'};await h.focus();
  assert.equal(h.panel().querySelector('.queue-files img'),image,'a new list does not load the picture again');
});

using('without text the usual words go, and neither the row nor the editor shows them',{},async(h,s)=>{
  for(const [files,words] of [[[h.picture()],photoWords],[[h.picture(),h.file('a.txt')],fileWords]]){
    h.pick(files);h.send();await settle();assert.equal(s.posts.at(-1)[1].input,words);assert.equal(h.status(),'');
  }
  assert.deepEqual(h.rows(),[{text:'',files:[],photos:1},{text:'',files:['a.txt'],photos:1}]);assert.doesNotMatch(h.panel().textContent,/Please/);
  h.click('Edit queued message 2');assert.equal(h.editor().querySelector('textarea').value,'');h.click('Cancel',h.editor());
  // The same words typed for a message without attachments are its text.
  h.type(fileWords);h.send();await settle();assert.equal(h.rows()[2].text,fileWords);
});

using('between two queued messages Send queues without asking, also with attachments',{},async(h,s)=>{
  h.type('Two');h.send();await settle();s.run=null;s.last={...running,status:'completed'};await h.done();
  h.pick([h.file('a.txt')]);h.type('Three');assert.equal(h.named('Choose how to send'),null);h.click('Queue message');await settle();
  assert.deepEqual(s.posts.map(([route])=>route),['POST ','POST ']);assert.deepEqual(h.rows()[1],{text:'Three',files:['a.txt'],photos:0});
});

for(const status of [0,413,507,503])using(`an upload that fails (${status || 'no answer'}) queues nothing and keeps everything`,{},async(h,s)=>{
  h.pick([h.file('a.txt'),h.file('b.txt')]);h.type('Keep me');s.hold(/POST .*\/files$/);h.send();await tick();await s.held[0].accept;s.hold(/POST .*\/files$/);await s.held[0].accept();
  await s.held[1].fail(status?failure(status):new Error('Network'));
  assert.equal(s.posts.length,0);assert.equal(h.box().value,'Keep me');assert.deepEqual(h.chosen(),['a.txt','b.txt']);assert.match(h.status(),/^Message was not queued\. Your text and attachments are kept\./);
  assert.deepEqual(h.stored(),[]);assert.deepEqual(h.stuck(),[]);
  const first=s.calls.filter(call=>call.startsWith('POST')).length;h.send();await settle();
  assert.equal(s.calls.filter(call=>call.startsWith('POST')).length-first,2,'only the second file and the message');assert.equal(s.uploads.size,2);
  assert.deepEqual(h.rows(),[{text:'Keep me',files:['a.txt','b.txt'],photos:0}]);
});

using('the run ends while a file is uploading: Send cannot send the same message too',{},async(h,s)=>{
  h.pick([h.file('a.txt')]);h.type('Once');s.hold(/POST .*\/files$/);h.send();await tick();
  s.run=null;s.last={...running,status:'completed'};await h.done();
  assert.equal(h.named('Queue message').disabled,true);await s.held[0].accept();
  assert.deepEqual(s.posts.map(([route])=>route),['POST ']);assert.equal(h.named('Queue message').disabled,false);
});

using('leaving during an upload cancels it, and the files are still there',{},async(h,s)=>{
  h.pick([h.file('a.txt'),h.picture()]);h.type('Later');s.hold(/POST .*\/attachments$/);h.send();await tick();await settle();
  await h.leave();await s.held[0].accept();
  assert.equal(s.posts.length,0);assert.deepEqual(s.states(),{'a.txt':'released',photo:'released'});
  await h.enter();assert.equal(h.box().value,'Later');assert.deepEqual(h.chosen(),['a.txt','photo']);assert.match(h.status(),/was not queued, because the chat was closed during the upload/);
  h.send();await settle();assert.equal(s.uploads.size,4,'the old uploads are not used again');assert.deepEqual(h.rows(),[{text:'Later',files:['a.txt'],photos:1}]);
});

using('an older request that settles during a newer upload does not forget that upload',{},async(h,s)=>{
  h.type('Older');s.hold(/POST .*\/queue$/);h.send();await settle();
  await h.leave();await h.enter();h.type('Newer');h.pick([h.file('a.txt')]);s.hold(/POST .*\/files$/);h.send();await settle();
  assert.equal(s.held.length,2);await s.held[0].accept();
  assert.deepEqual(h.stored().map(item=>!!item.upload_pending),[true]);assert.match(h.status(),/^Uploading file 1 of 1/);
  await h.leave();await s.held[1].accept();await h.enter();
  assert.equal(h.box().value,'Newer');assert.deepEqual(h.chosen(),['a.txt']);assert.match(h.status(),/was not queued, because the chat was closed during the upload/);
});

test('a reload during an upload keeps the text and says that the files must be chosen again',async()=>{
  const s=server(),first=await open(s);let storage;
  try{first.pick([first.file('a.txt')]);first.type('Later');s.hold(/POST .*\/files$/);first.send();await tick();storage=first.storage();}finally{first.end();}
  const h=await open(s,{storage});
  try{
    assert.equal(h.box().value,'Later');assert.deepEqual(h.chosen(),[]);assert.match(h.status(),/could not be restored.*select them again/);assert.deepEqual(h.stored(),[]);
    h.pick([h.file('a.txt')]);h.send();await settle();assert.deepEqual(h.rows(),[{text:'Later',files:['a.txt'],photos:0}]);
  }finally{h.end();}
});

// -- a request without a known outcome --------------------------------------------

using('an unconfirmed request is matched by its text and its attachments, and repeated with the same key and IDs',{},async(h,s)=>{
  h.pick([h.file('a.txt','x'.repeat(2048)),h.picture()]);h.type('Once');s.hold(/POST .*\/queue$/);h.send();await settle();await s.held[0].fail();
  const body=s.held[0].body;assert.match(h.status(),/Not confirmed\. Your text and attachments are kept\. Send it again/);
  assert.deepEqual(h.stored(),[{input:'Once',idempotency_key:body.idempotency_key,attachments:[{id:body.attachments[0],kind:'file',name:'a.txt',size:2048},{id:body.attachments[1],kind:'photo',name:'p.png',size:3}]}]);
  assert.equal(h.named('Remove a.txt').disabled,true,'its attachments are locked');
  // With another file it is another message, and the first one has to be settled before it.
  h.pick([h.file('new.txt')]);h.send();await settle();assert.equal(s.posts.length,0);assert.match(h.status(),/earlier message.*not confirmed/i);assert.equal(h.named('Remove new.txt').disabled,false);
  h.click('Remove new.txt');await settle();h.send();await settle();
  assert.deepEqual(s.posts,[['POST ',body]]);assert.deepEqual(h.rows(),[{text:'Once',files:['a.txt'],photos:1}]);assert.deepEqual(h.chosen(),[]);assert.deepEqual(h.stored(),[]);
  assert.equal(s.calls.some(call=>call.startsWith('DELETE')),false);
});

using('ordinary Send does not take the attachments of an unconfirmed request',{},async(h,s)=>{
  h.pick([h.file('a.txt')]);h.type('Once');s.hold(/POST .*\/queue$/);h.send();await settle();await s.held[0].fail();
  s.run=null;s.last={...running,status:'completed'};await h.done();
  assert.equal(h.named('Send message'),null);assert.ok(h.named('Queue message'));
  h.type('Other words');assert.ok(h.named('Send message'));h.click('Send message');await settle();
  assert.equal(s.posts.length,0);assert.match(h.status(),/earlier message.*not confirmed/i);assert.equal(h.box().value,'Other words');
  h.click('Retry the earlier message');await settle();
  assert.equal(s.posts.at(-1)[1].input,'Once');assert.equal(s.posts.at(-1)[1].idempotency_key,s.held[0].body.idempotency_key);
  assert.equal(h.box().value,'Other words');assert.deepEqual(h.chosen(),[]);assert.equal(h.status(),'');
});

// Every combination of what happened to a request, where the reader was, and what was done since.
const outcomes=['accepted','refused','lost and found','lost and not accepted','upload failure'],moments=['open','left','reopened','reloaded'],works=['nothing','newer text','newer attachment','same words again'];
for(const outcome of outcomes)for(const moment of moments)for(const work of works)test(`nothing is lost or doubled: ${outcome}, chat ${moment}, ${work}`,async()=>{
  const s=server(),views=[];let h=await open(s);views.push(h);
  const upload=outcome==='upload failure';
  const newer=()=>{if(work==='newer text')h.type('Newer words');if(work==='newer attachment')h.pick([h.file('newer.txt')]);if(work==='same words again'){h.type('');h.type('Look');}};
  try{
    h.pick([h.file('a.txt'),h.picture()]);h.type('Look');
    s.hold(upload?/POST .*\/attachments$/:/POST .*\/queue$/);h.send();await settle();assert.equal(s.held.length,1);
    if(moment!=='open' && moment!=='reloaded')await h.leave();
    if(moment==='reopened')await h.enter();
    if(moment==='reloaded'){const storage=h.storage();h.end();views.pop();h=await open(s,{storage});views.push(h);}
    if(moment!=='left')newer();
    const held=s.held[0];
    if(outcome==='accepted')await held.accept();
    if(outcome==='refused')await held.fail(failure(409,'The queue is full.'));
    if(outcome==='lost and found')await held.lose();
    if(outcome==='lost and not accepted')await held.fail();
    if(upload)await held.fail(failure(507));
    await settle();
    if(moment==='left'){await h.enter();newer();}
    await h.focus();await h.focus();

    const arrived=['accepted','lost and found'].includes(outcome),files=h.chosen().filter(name=>name!=='newer.txt'),again=work==='same words again';
    const gone=upload && moment==='reloaded';   // A reload during an upload cannot keep a file, and says so.
    assert.equal(s.items.length,arrived?1:0);
    assert.deepEqual(files,arrived || gone?[]:['a.txt','photo'],'its attachments are in the queue or in the box');
    if(work==='newer attachment')assert.ok(h.chosen().includes('newer.txt'));
    // Words that were typed while the same words were on their way are that message.
    const own=work==='newer text'?'Newer words':!arrived || moment==='left' && again || work==='newer attachment' && moment!=='left'?'Look':'';
    assert.equal(h.box().value,own);

    // A working connection: whatever is still here goes, each once.
    for(let i=0;i<3 && (h.box().value || h.chosen().length);i++){const retry=h.named('Retry the earlier message');if(retry)retry.click();else h.send();await settle();}
    const first=s.items.filter(item=>s.names(item).includes('a.txt'));
    if(!gone){assert.equal(first.length,1);assert.deepEqual(s.names(first[0]).filter(name=>name!=='newer.txt'),['a.txt','photo']);}
    const queued=s.items.map(item=>item.input);
    if(work==='newer text')assert.equal(queued.filter(text=>text==='Newer words').length,1);
    if(work==='newer attachment')assert.equal(s.items.filter(item=>s.names(item).includes('newer.txt')).length,1);
    for(const item of s.uploads.values())assert.ok(s.attached(item.id)<=1);
    assert.deepEqual([...s.uploads.values()].filter(item=>item.state==='pending').map(item=>item.name),[],'nothing waits for nobody');
    if(['nothing','same words again'].includes(work) && !(arrived && moment==='left' && again))assert.deepEqual(queued,['Look'],'once');
    assert.equal(h.rows().length,s.items.length);
    assert.equal(h.box().value,'');assert.deepEqual(h.chosen(),[]);assert.deepEqual(h.stored(),[]);assert.equal(h.status(),'');
    h.type('One more');assert.deepEqual(h.stuck(),[],'no control stays disabled');
    assert.equal(h.urls.size,0,'no preview is left in memory');
    await h.leave();await h.enter();assert.equal(h.box().value,'One more');assert.deepEqual(h.chosen(),[]);
  }finally{for(const view of views)view.end();}
});

using('Clear local drafts also forgets the attachments of an unconfirmed request',{},async(h,s)=>{
  h.pick([h.file('private name.txt')]);h.type('Private words');s.hold(/POST .*\/queue$/);h.send();await settle();
  await h.leave();h.click('Settings');await settle();h.click('Clear local drafts');await settle();
  assert.equal(Object.values(h.storage()).some(value=>/private/i.test(value)),false);
  await s.held[0].fail(failure(409,'The queue is full.'));h.click('Sessions');await settle();await h.enter();
  assert.deepEqual(h.chosen(),[]);assert.equal(h.box().value,'');assert.equal(h.status(),'');
});

// -- the editor ----------------------------------------------------------------------

async function queued(h,s){h.pick([h.file('a.txt'),h.picture(),h.file('b.txt')]);h.type('Two');h.send();await settle();s.posts.length=0;h.click('Edit queued message 1');}
const note=h=>h.editor().querySelector('.caption[role=status]').textContent;
const attached=h=>[...h.editor().querySelectorAll('.file-chip .file-name')].map(node=>node.title).concat([...h.editor().querySelectorAll('.photo-preview')].map(()=>'photo'));
const add=(h,...files)=>h.pick(files,h.editor().querySelector('input[type=file]'));

using('the editor removes and adds attachments and saves the complete list',{},async(h,s)=>{
  await queued(h,s);assert.deepEqual(attached(h),['a.txt','b.txt','photo']);
  assert.equal(h.editor().querySelector('.photo-preview img').getAttribute('src'),`/hermes/app-api/sessions/s1/attachments/${'2'.padStart(32,'0')}`);
  h.click('Remove a.txt',h.editor());assert.deepEqual(attached(h),['b.txt','photo']);assert.equal(s.calls.some(call=>call.startsWith('DELETE')),false,'it goes only when the list is saved');
  add(h,h.file('c.txt'),h.file('d.txt'));assert.deepEqual(attached(h),['b.txt','c.txt','d.txt','photo']);
  add(h,h.file('e.txt'));assert.match(note(h),/no more than four/);assert.equal(attached(h).length,4);
  add(h,h.file('empty.txt',''));assert.match(note(h),/empty\.txt was not added\. It is empty/);
  s.hold(/POST .*\/files$/);h.click('Save',h.editor());await tick();assert.match(note(h),/^Uploading attachment 3 of 4…$/);
  for(const control of h.editor().querySelectorAll('.photo-tray button,.icon-button'))assert.equal(control.disabled,true);assert.equal(h.editor().querySelector('textarea').readOnly,true);
  await s.held[0].accept();
  assert.equal(h.editor(),null);assert.deepEqual(s.posts,[['PATCH q1',{input:'Two',revision:1,attachments:[2,3,4,5].map(number=>String(number).padStart(32,'0'))}]]);
  assert.deepEqual(s.states(),{'a.txt':'released',photo:'queued','b.txt':'queued','c.txt':'queued','d.txt':'queued'});
  assert.deepEqual(h.rows(),[{text:'Two',files:['b.txt','c.txt','d.txt'],photos:1}]);assert.equal(h.urls.size,0);
});

using('a message needs text or an attachment, and without text it gets the usual words',{},async(h,s)=>{
  await queued(h,s);h.type('',h.editor().querySelector('textarea'));h.click('Remove a.txt',h.editor());h.click('Remove b.txt',h.editor());h.click('Save',h.editor());await settle();
  assert.equal(s.posts.at(-1)[1].input,photoWords);assert.deepEqual(h.rows(),[{text:'',files:[],photos:1}]);
  h.click('Edit queued message 1');h.click('Remove photo 1',h.editor());h.click('Save',h.editor());await settle();
  assert.match(note(h),/needs text or an attachment/);assert.equal(s.posts.length,1);
  h.type('Words now',h.editor().querySelector('textarea'));h.click('Save',h.editor());await settle();
  assert.deepEqual(s.posts.at(-1)[1],{input:'Words now',revision:2,attachments:[]});assert.deepEqual(h.rows(),[{text:'Words now',files:[],photos:0}]);
  h.click('Edit queued message 1');h.type('Again',h.editor().querySelector('textarea'));h.click('Save',h.editor());await settle();
  assert.deepEqual(s.posts.at(-1)[1],{input:'Again',revision:3},'a message without attachments is saved as before');
});

for(const way of ['Cancel','Escape'])using(`${way} releases only what was newly uploaded there`,{},async(h,s)=>{
  await queued(h,s);add(h,h.file('new.txt'));s.hold(/PATCH/);h.click('Save',h.editor());await settle();await s.held[0].fail(failure(409,'The queue could not be saved.'));
  assert.match(note(h),/could not be saved/);assert.deepEqual(attached(h),['a.txt','b.txt','new.txt','photo']);
  for(const control of h.editor().querySelectorAll('button'))assert.equal(control.disabled,false);
  if(way==='Cancel')h.click('Cancel',h.editor());else h.editor().querySelector('textarea').dispatchEvent(new h.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  await settle();assert.equal(h.editor(),null);
  assert.deepEqual(s.states(),{'a.txt':'queued',photo:'queued','b.txt':'queued','new.txt':'released'});assert.deepEqual(h.rows(),[{text:'Two',files:['a.txt','b.txt'],photos:1}]);assert.equal(h.urls.size,0);
});

using('an upload that fails in the editor saves nothing and can be tried again',{},async(h,s)=>{
  await queued(h,s);add(h,h.file('new.txt'));h.type('Changed',h.editor().querySelector('textarea'));
  s.hold(/POST .*\/files$/);h.click('Save',h.editor());await tick();await s.held[0].fail(failure(507,'The server is full.'));
  assert.match(note(h),/Not saved.*The server is full/);assert.equal(s.posts.length,0);assert.equal(h.editor().querySelector('textarea').value,'Changed');assert.equal(h.editor().querySelector('textarea').readOnly,false);
  h.click('Save',h.editor());await settle();assert.equal(h.editor(),null);assert.deepEqual(h.rows(),[{text:'Changed',files:['a.txt','b.txt','new.txt'],photos:1}]);
});

using('closing the editor during an upload saves nothing and releases the new file',{},async(h,s)=>{
  await queued(h,s);add(h,h.file('new.txt'));s.hold(/POST .*\/files$/);h.click('Save',h.editor());await tick();h.click('Cancel',h.editor());await s.held[0].accept();
  assert.equal(s.posts.length,0);assert.equal(s.states()['new.txt'],'released');assert.deepEqual(h.rows(),[{text:'Two',files:['a.txt','b.txt'],photos:1}]);
});

for(const reached of [true,false])using(`a lost reply to Save keeps the editor, and a second Save is enough (${reached?'it had arrived':'it had not'})`,{},async(h,s)=>{
  await queued(h,s);add(h,h.file('new.txt'));h.type('Changed',h.editor().querySelector('textarea'));s.hold(/PATCH/);h.click('Save',h.editor());await settle();
  await s.held[0][reached?'lose':'fail']();assert.match(note(h),/Not confirmed/);assert.deepEqual(attached(h),['a.txt','b.txt','new.txt','photo']);
  h.click('Save',h.editor());await settle();assert.equal(h.editor(),null);assert.equal(s.uploads.size,4,'the file is not uploaded again');
  assert.deepEqual(h.rows(),[{text:'Changed',files:['a.txt','b.txt','new.txt'],photos:1}]);assert.equal(s.states()['new.txt'],'queued');assert.equal(s.items[0].revision,2);
});

using('an attachment changed on another device is neither lost nor brought back',{},async(h,s)=>{
  await queued(h,s);h.type('From here',h.editor().querySelector('textarea'));h.click('Remove b.txt',h.editor());
  // The other device removed a.txt and added late.txt.
  s.uploads.set('other',{key:'other',id:'e'.repeat(32),kind:'file',state:'queued',size:4,name:'late.txt'});
  s.items[0].attachments=[...s.items[0].attachments.slice(1),'e'.repeat(32)];s.items[0].revision=2;s.revision++;
  h.click('Save',h.editor());await settle();assert.match(note(h),/another device.*attachments changed/);
  assert.deepEqual(attached(h),['late.txt','photo']);assert.equal(h.editor().querySelector('textarea').value,'From here');
  h.click('Save',h.editor());await settle();assert.deepEqual(h.rows(),[{text:'From here',files:['late.txt'],photos:1}]);
});

using('the keyboard stays inside the editor, and focus goes to a neighbour of a removed attachment',{},async(h,s)=>{
  await queued(h,s);const label=()=>h.doc.activeElement.getAttribute('aria-label') || h.doc.activeElement.textContent;
  const tab=shiftKey=>h.doc.activeElement.dispatchEvent(new h.win.KeyboardEvent('keydown',{key:'Tab',shiftKey,bubbles:true,cancelable:true}));
  tab(true);assert.equal(label(),'Save');tab(false);assert.equal(label(),'Queued message');
  const remove=h.named('Remove a.txt',h.editor());remove.focus();remove.click();assert.match(label(),/^Remove /);
  for(const name of ['Remove photo 1','Remove b.txt']){const node=h.named(name,h.editor());node.focus();node.click();}
  assert.equal(label(),'Add photos or files');
});

// -- the start -----------------------------------------------------------------------

using('a message that starts is in the chat once with its attachments, live and reopened',{},async(h,s)=>{
  h.pick([h.file('a.txt'),h.picture()]);h.type('Two');h.send();await settle();
  const item=s.items.shift(),attachments=s.view().items;assert.deepEqual(attachments,[]);
  const bound=[...s.uploads.values()].map(({state,key,...entry})=>({...entry,status:'bound'}));
  s.history=[{id:1,role:'user',content:'First',run_id:'r1',timestamp:100},{id:2,role:'assistant',content:'Answer',timestamp:149}];
  s.last=s.run;s.run={id:'run-q1',session_id:'s1',status:'running',input:'Two',created_at:200,idempotency_key:'queue-q1',attachments:bound,attachment_ids:bound.map(entry=>entry.id)};s.sent={id:item.id,run_id:'run-q1',idempotency_key:item.idempotency_key};s.revision++;
  await h.done();await tick(400);
  const shown=()=>[...h.doc.querySelectorAll('.messages .user-message')].filter(node=>node.textContent.includes('Two')).map(node=>[node.querySelectorAll('.message-photos img').length,[...node.querySelectorAll('a.file-chip')].map(link=>link.getAttribute('href'))]);
  const expected=[[1,[`/hermes/app-api/sessions/s1/files/${bound[0].id}`]]];
  assert.deepEqual(shown(),expected);assert.deepEqual(h.rows(),[]);await h.focus();await h.focus();assert.deepEqual(shown(),expected);
  await h.leave();await h.enter();assert.deepEqual(shown(),expected);
});
