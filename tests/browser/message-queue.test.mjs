// Queued messages in the real UI, with a small synthetic queue server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=(ms=10)=>new Promise(resolve=>setTimeout(resolve,ms));
const failure=(status,message='Synthetic refusal')=>Object.assign(new Error(message),{status});
const running={id:'r1',session_id:'s1',status:'running',input:'First',created_at:100};

const catalog=name=>({available:true,models:['fast','slow'].map(id=>({id,provider:'maker',label:id,reasoning_efforts:[]})),default:name && {model:name,provider:'maker'}});

// One server for any number of open devices.
function server({run=running,steering=true}={}) {
  const s={items:[],paused:null,waiting:null,sent:null,revision:0,run,last:null,history:[],steering,calls:[],posts:[],fail:null,lose:false,number:0,receipts:{},models:null};
  s.view=extra=>({items:s.items.map(item=>({...item})),paused:s.paused,waiting:s.waiting,sent:s.sent,revision:s.revision,limit:20,...extra});
  s.request=async(path,options={})=>{
    const method=options.method || 'GET',body=options.body;s.calls.push(`${method} ${path}`);
    if(path==='/auth/me')return {user:{id:'u',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s1',title:'Chat one'}],total:1,deletion_available:true};
    if(path.includes('/messages'))return {items:s.history,offset:0,total:s.history.length,run:s.run,last_run:s.run?null:s.last};
    if(path.endsWith('/controls'))return {steering:s.steering,attempts:[]};
    if(path.includes('/steer')){s.posts.push(['steer',body]);return {status:'accepted_unconfirmed',...body,id:'g'};}
    if(path==='/runs'){s.posts.push(['run',body]);return {...running,id:'direct',input:body.input,idempotency_key:body.idempotency_key};}
    if(path.startsWith('/runs/'))return s.run || s.last;
    if(path.endsWith('/model-options') && s.models)return s.models;
    const [route,query]=path.split('?'),match=route.match(/^\/sessions\/s1\/queue(?:\/([^/]+))?(?:\/(next))?$/);if(!match)return {items:[]};
    // The real server keeps the key of every message it accepted, also after it started or was removed.
    if(method==='GET'){const key=new URLSearchParams(query).get('key');return s.view(key?{receipt:{idempotency_key:key,state:s.receipts[key] || null}}:{});}
    if(s.fail){const error=s.fail;s.fail=null;throw error;}
    s.posts.push([`${method} ${match[1] || ''}${match[2] || ''}`,body]);
    if(match[1]==='resume'){s.paused=null;s.revision++;return s.view();}
    if(!match[1]){
      if(!s.items.some(item=>item.idempotency_key===body.idempotency_key)){s.items.push({id:`q${++s.number}`,input:body.input,selection:body.selection || null,default_model:body.default_model || null,idempotency_key:body.idempotency_key,revision:1,state:'queued',created_at:1});s.receipts[body.idempotency_key]='queued';s.revision++;}
      if(s.lose){s.lose=false;throw new Error('Response lost');}
      return s.view();
    }
    const item=s.items.find(item=>item.id===match[1]);if(!item)throw failure(409,'This message has already started, so it cannot be changed.');
    if(item.revision!==body.revision)throw failure(409,'This message was changed on another device. Check it and try again.');
    s.revision++;
    if(method==='DELETE')s.items.splice(s.items.indexOf(item),1);
    else if(match[2]){s.items.splice(s.items.indexOf(item),1);s.items.unshift(item);return s.view({notice:'This message is now first. It starts when the current run finishes.'});}
    else{item.input=body.input;item.revision++;if('selection' in body)item.selection=body.selection;}
    return s.view();
  };
  // What the real server does when a run completes.
  s.next=()=>{const item=s.items.shift();s.last=s.run;s.run={id:`run-${item.id}`,session_id:'s1',status:'running',input:item.input,created_at:200,idempotency_key:`queue-${item.id}`};s.sent={id:item.id,run_id:s.run.id,idempotency_key:item.idempotency_key};s.revision++;};
  return s;
}

async function open(s,{storage={}}={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[];
  win.EventSource=class {constructor(url){this.url=url;this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){this.closed=true;}};
  win.URL.createObjectURL=file=>`blob:${file.name}`;win.URL.revokeObjectURL=()=>{};
  for(const [key,value] of Object.entries(storage))win.sessionStorage.setItem(key,value);
  const app=await mountApp(doc,{clear(){},request:(...args)=>s.request(...args)},win);
  const h={doc,win,streams,
    named:name=>[...doc.querySelectorAll('button')].find(el=>(el.getAttribute('aria-label') || el.textContent.trim())===name && !el.closest('[hidden]') && !el.hidden) || null,
    click(name){const el=h.named(name);assert.ok(el,name);assert.equal(el.disabled,false,`${name} is enabled`);el.click();},
    box:()=>doc.querySelector('textarea[name=message]'),
    type(text,box=h.box()){box.value=text;box.dispatchEvent(new win.Event('input',{bubbles:true}));},
    panel:()=>doc.querySelector('.message-queue'),
    rows:()=>h.panel().hidden?[]:[...h.panel().querySelectorAll('li .queue-text p:first-child')].map(node=>node.textContent),
    texts:()=>[...doc.querySelectorAll('.messages .user-message .markdown')].map(node=>node.textContent.trim()),
    status:()=>doc.querySelector('.photo-status').hidden?'':doc.querySelector('.photo-status').textContent,
    stream:()=>streams.findLast(stream=>stream.url.includes('/runs/')),
    // During a run Send asks how. Between two queued messages it can only mean Queue.
    send(choice){if(choice==='Queue' && h.named('Queue message'))return h.click('Queue message');h.click('Choose how to send');h.click(choice);},
    async queue(text){h.type(text);h.send('Queue');await tick();},
    focus:async()=>{win.dispatchEvent(new win.Event('focus'));await tick();},
    async done(status='completed',output='Answer'){h.stream().on.done({data:JSON.stringify({status,output,updated_at:150}),lastEventId:'9'});await tick();},
    end(){app.destroy();win.close();}};
  doc.querySelector('.session-row').click();await tick();await tick();return h;
}
const using=(name,options,run)=>test(name,async()=>{const s=server(options),h=await open(s);try{await run(h,s);}finally{h.end();}});

using('during a run Send asks to queue or to guide, and each choice does only that',{},async(h,s)=>{
  const choices=()=>h.doc.querySelector('.send-choices'),send=h.doc.querySelector('.send');
  assert.equal(h.named('Queue'),null);assert.ok(h.named('Add photos or files'));assert.ok(h.named('Stop run'));assert.equal(h.named('Send message'),null);
  h.click('Choose how to send');assert.equal(choices().hidden,true,'nothing to send yet');assert.equal(h.doc.activeElement,h.box());
  h.type('A later thought');assert.ok(h.named('Add photos or files'),'nothing takes the place of the photo button');
  h.click('Choose how to send');assert.equal(send.getAttribute('aria-expanded'),'true');assert.equal(s.posts.length,0,'nothing is sent before a choice');
  assert.deepEqual([...choices().querySelectorAll('button')].map(node=>node.textContent),['QueueSend after this run ends','GuideSend to this run now']);
  h.click('Queue');await tick();assert.equal(choices().hidden,true);assert.equal(send.getAttribute('aria-expanded'),'false');
  assert.deepEqual(h.rows(),['A later thought']);assert.equal(h.box().value,'');
  assert.deepEqual(s.posts.map(([kind])=>kind),['POST ']);assert.ok(s.posts[0][1].idempotency_key);
  h.type('Guide it');h.send('Guide');await tick();assert.equal(s.posts.at(-1)[0],'steer');assert.equal(s.posts.length,2);assert.deepEqual(h.rows(),['A later thought']);
});

using('the choice closes without sending: outside, Escape, Send again, typing, and when the run ends',{},async(h,s)=>{
  const open=()=>!h.doc.querySelector('.send-choices').hidden,show=()=>{h.click('Choose how to send');assert.equal(open(),true);};
  const escape=()=>h.doc.activeElement.dispatchEvent(new h.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  h.type('Keep me');show();h.doc.querySelector('.messages').click();assert.equal(open(),false);
  show();escape();assert.equal(open(),false);show();h.click('Choose how to send');assert.equal(open(),false);
  show();h.type('Keep me too');assert.equal(open(),false);
  show();h.named('Guide').focus();escape();assert.equal(h.doc.activeElement,h.doc.querySelector('.send'),'focus goes back to Send');
  show();s.run=null;s.last={...running,status:'completed'};await h.done();assert.equal(open(),false);assert.ok(h.named('Send message'));
  assert.equal(h.box().value,'Keep me too');assert.equal(s.posts.length,0);
});

// The server reports no steering for every run that is not running, so the status explains more.
for(const [status,reason] of [['queued',/has not started yet/],['waiting_for_approval',/Answer the approval first/],['waiting_for_clarification',/Answer the question first/],['stopping',/is stopping/],['running',/Not available for this run/]])using(`only Queue can be chosen while a run is ${status} and cannot be guided`,{run:{...running,status},steering:false},async(h,s)=>{
  h.type('Afterwards');h.click('Choose how to send');assert.equal(h.named('Guide').disabled,true);assert.match(h.named('Guide').textContent,reason);
  h.click('Queue');await tick();assert.deepEqual(h.rows(),['Afterwards']);assert.deepEqual(s.posts.map(([kind])=>kind),['POST ']);
});

using('a choice made with the keyboard leaves the focus in the message box',{},async(h,s)=>{
  for(const choice of ['Queue','Guide']){
    h.type(`With a key: ${choice}`);h.named('Choose how to send').focus();h.click('Choose how to send');assert.equal(h.doc.activeElement,h.named('Queue'));
    h.named(choice).focus();h.click(choice);assert.equal(h.doc.activeElement,h.box(),choice);await tick();assert.equal(h.doc.activeElement,h.box(),choice);
  }
  h.type('Not sent');h.named('Choose how to send').focus();h.click('Choose how to send');s.run=null;s.last={...running,status:'completed'};await h.done();
  assert.equal(h.doc.activeElement,h.doc.querySelector('.send'),'the run ended while the choice had the focus');
});

using('the focus goes to the message box when the choice closes and Send cannot be used',{},async(h,s)=>{
  h.type('Keep me');h.named('Choose how to send').focus();h.click('Choose how to send');assert.equal(h.doc.activeElement,h.named('Queue'));
  s.run={...running,status:'unknown'};h.stream().on.status({data:JSON.stringify({status:'unknown'}),lastEventId:'5'});await tick();
  assert.equal(h.doc.querySelector('.send').disabled,true);assert.equal(h.doc.querySelector('.send-choices').hidden,true);
  assert.equal(h.doc.activeElement,h.box());assert.equal(h.box().value,'Keep me');assert.equal(s.posts.length,0);
});

using('the second message can still go to the top while the first one is starting',{},async(h,s)=>{
  await h.queue('Two');await h.queue('Three');s.items[0].state='sending';s.revision++;await h.focus();
  assert.equal(h.named('Move to top, queued message 1'),null);assert.equal(h.named('Edit queued message 1').disabled,true);
  h.click('Move to top, queued message 2');await tick();assert.deepEqual(h.rows(),['Three','Two']);
});

using('Send is an ordinary button again when a run ends while the choice is open',{},async(h,s)=>{
  const send=h.doc.querySelector('.send');h.type('Keep me');h.click('Choose how to send');assert.equal(send.getAttribute('aria-expanded'),'true');
  s.run=null;s.last={...running,status:'completed'};await h.done();
  assert.ok(h.named('Send message'));assert.equal(send.hasAttribute('aria-expanded'),false);assert.equal(send.hasAttribute('aria-controls'),false);
});

using('the focus moves from Guide to Queue when an approval arrives',{},async(h,s)=>{
  h.type('Keep me');h.click('Choose how to send');h.named('Guide').focus();
  h.stream().on.approval({data:JSON.stringify({id:'a'}),lastEventId:'3'});assert.equal(h.named('Guide').disabled,true);assert.equal(h.doc.activeElement,h.named('Queue'));
});

using('the choice opens on Guide while another message is still being queued',{},async(h,s)=>{
  const held=holdPost(s);await h.queue('Two');h.type('Three');h.click('Choose how to send');
  assert.equal(h.named('Queue').disabled,true);assert.equal(h.doc.activeElement,h.named('Guide'));held.stop();await held[0].accept();await tick();
});

using('a press on Send keeps the on-screen keyboard open, also between two queued messages',{},async(h,s)=>{
  const kept=()=>{const event=new h.win.MouseEvent('mousedown',{bubbles:true,cancelable:true});h.doc.querySelector('.send').dispatchEvent(event);return event.defaultPrevented;};
  await h.queue('Two');h.type('Three');assert.equal(kept(),true);
  s.run=null;s.last={...running,status:'completed'};await h.done();assert.ok(h.named('Queue message'));assert.equal(kept(),true);
});

for(const waits of ['waiting_for_approval','waiting_for_clarification','queued'])using(`Guide can be chosen once a run that was ${waits} goes on`,{run:{...running,status:waits},steering:false},async(h,s)=>{
  h.type('Which way');h.click('Choose how to send');assert.equal(h.named('Guide').disabled,true);h.click('Choose how to send');
  s.steering=true;s.run={...running};h.stream().on.status({data:JSON.stringify({status:'running'}),lastEventId:'4'});await tick();await tick();
  h.click('Choose how to send');assert.equal(h.named('Guide').disabled,false);assert.match(h.named('Guide').textContent,/Send to this run now/);
});

using('an approval that arrives while the choice is open takes Guide away',{},async(h,s)=>{
  h.type('Which way');h.click('Choose how to send');assert.equal(h.named('Guide').disabled,false);
  h.stream().on.approval({data:JSON.stringify({id:'a'}),lastEventId:'3'});assert.equal(h.named('Guide').disabled,true);assert.equal(h.named('Queue').disabled,false);
});

using('an idle chat sends as before',{run:null},async(h,s)=>{
  h.type('Hello');assert.equal(h.named('Queue message'),null);h.click('Send message');await tick();
  assert.equal(s.posts[0][0],'run');assert.equal(h.panel().hidden,true);
});

using('the message box folds back to one row after its text was queued',{},async(h,s)=>{
  const box=h.doc.querySelector('.composer');h.type('Two');assert.equal(box.hasAttribute('data-ready'),true);assert.equal(box.hasAttribute('data-row'),false);
  h.send('Queue');await tick();assert.equal(h.box().value,'');assert.equal(box.hasAttribute('data-ready'),false,'Send does not look ready without text');
  h.doc.body.click();assert.equal(box.hasAttribute('data-row'),true);
});

using('a photo whose upload fails stays with its text and is not queued',{run:{...running,status:'waiting_for_approval'},steering:false},async(h,s)=>{
  const input=h.doc.querySelector('input[type=file]');
  Object.defineProperty(input,'files',{configurable:true,value:[new h.win.File(['synthetic'],'a.png',{type:'image/png'})]});input.dispatchEvent(new h.win.Event('change'));
  h.type('Look at this');h.send('Queue');await tick();
  assert.match(h.status(),/^Message was not queued\. Your text and attachments are kept/);assert.equal(h.box().value,'Look at this');assert.equal(h.doc.querySelectorAll('.photo-preview').length,1);assert.equal(s.posts.length,0);
});

using('a refused message keeps its text, and a lost reply is retried with the same key',{},async(h,s)=>{
  s.fail=failure(409,'The queue is full. A chat can hold 20 queued messages.');await h.queue('Keep me');
  assert.equal(h.box().value,'Keep me');assert.match(h.status(),/was not queued.*queue is full/);
  s.fail=new Error('Network');await h.queue('Keep me');assert.match(h.status(),/Not confirmed/);assert.equal(h.box().value,'Keep me');
  const key=newest(h).idempotency_key;
  h.send('Queue');await tick();assert.equal(s.posts.at(-1)[1].idempotency_key,key);assert.deepEqual(h.rows(),['Keep me']);assert.equal(h.box().value,'');assert.equal(h.status(),'');
  s.lose=true;await h.queue('Arrived anyway');assert.equal(h.box().value,'Arrived anyway');await h.focus();
  assert.equal(h.box().value,'','the list shows that it arrived');assert.deepEqual(h.rows(),['Keep me','Arrived anyway']);assert.equal(h.status(),'');
});

test('after a reload the list is back and a lost reply does not leave a second copy to send',async()=>{
  const s=server();s.items=[{id:'q1',input:'Waiting',idempotency_key:'k',revision:1,state:'queued'}];s.revision=5;
  const h=await open(s,{storage:{'hermes:u:queue:s1':JSON.stringify([{input:'Waiting',idempotency_key:'k'}]),'hermes:u:draft:s1':'Waiting'}});
  try{assert.deepEqual(h.rows(),['Waiting']);assert.equal(h.box().value,'');assert.equal(h.win.sessionStorage.getItem('hermes:u:queue:s1'),null);assert.equal(h.win.sessionStorage.getItem('hermes:u:draft:s1'),null);}finally{h.end();}
});

using('Move to top puts a message first and says that the run goes on; Remove takes one away',{},async(h,s)=>{
  await h.queue('Two');await h.queue('Three');assert.equal(h.named('Move to top, queued message 1'),null,'it is at the top already');assert.equal(h.named('Move to top, queued message 2').textContent,'Move to top');
  h.click('Move to top, queued message 2');await tick();
  assert.deepEqual(h.rows(),['Three','Two']);assert.match(h.panel().querySelector('.queue-head').textContent,/^2 queued · .*now first.*current run finishes/);
  assert.equal(s.calls.some(call=>call.includes('/stop')),false);
  h.click('Remove queued message 1');await tick();assert.deepEqual(h.rows(),['Two']);assert.deepEqual(s.posts.at(-1),['DELETE q2',{revision:1}]);
  h.click('Remove queued message 1');await tick();assert.equal(h.panel().hidden,true);
});

using('a change that lost says so and shows the list as it is now',{},async(h,s)=>{
  await h.queue('Two');await h.queue('Three');s.items.shift();s.revision++;
  h.click('Remove queued message 1');await tick();assert.deepEqual(h.rows(),['Three']);assert.match(h.panel().querySelector('.queue-head').textContent,/^1 queued · .*already started/);
  s.paused={code:'unresolved',reason:'Paused because the last run has no confirmed result yet.'};await h.focus();assert.match(h.panel().querySelector('.queue-head').textContent,/^1 queued · Paused because/);
  s.fail=failure(409,'The last run has no confirmed result yet, so nothing new can start.');h.click('Resume queued messages');await tick();
  assert.match(h.panel().querySelector('.queue-head').textContent,/nothing new can start/);assert.ok(h.named('Resume queued messages'));
});

using('the reason still shows when the item that started was the only one',{},async(h,s)=>{
  await h.queue('Two');s.items=[];s.revision++;h.click('Remove queued message 1');await tick();
  assert.equal(h.panel().hidden,true);assert.match(h.doc.querySelector('.notice').textContent,/already started/);assert.equal(h.doc.querySelector('.notice').hidden,false);
});

using('Edit changes the text in a dialog, and a conflict keeps the words and shows the other version',{},async(h,s)=>{
  await h.queue('Two');h.click('Edit queued message 1');
  const box=()=>h.doc.querySelector('.queue-editor textarea');assert.equal(box().value,'Two');assert.equal(h.doc.activeElement,box());assert.equal(h.doc.querySelector('.app-shell').hasAttribute('inert'),true);
  s.items[0].input='From the laptop';s.items[0].revision=2;s.revision++;
  h.type('From the phone',box());h.click('Save');await tick();
  assert.equal(box().value,'From the phone');assert.match(h.doc.querySelector('.queue-editor .caption').textContent,/another device.*It now says: From the laptop/);assert.deepEqual(h.rows(),['From the laptop']);
  h.click('Save');await tick();assert.equal(box(),null);assert.deepEqual(h.rows(),['From the phone']);assert.equal(h.doc.querySelector('.app-shell').hasAttribute('inert'),false);
  h.click('Edit queued message 1');s.next();h.type('Too late',box());h.click('Save');await tick();
  assert.match(h.doc.querySelector('.queue-editor .caption').textContent,/already started/);assert.equal(box().value,'Too late');assert.equal(box().readOnly,true);h.click('Close');assert.equal(box(),null);
});

using('a pause says why and Resume continues',{run:null},async(h,s)=>{
  s.items=[{id:'q1',input:'Two',idempotency_key:'k',revision:1,state:'queued'}];s.paused={code:'failed',reason:'Paused because the last run failed.'};s.revision=3;await h.focus();
  assert.match(h.panel().textContent,/1 queued · Paused because the last run failed\./);
  h.type('A direct message');assert.ok(h.named('Send message'),'a paused queue does not block sending');assert.equal(h.named('Queue message'),null);
  h.click('Resume queued messages');await tick();assert.equal(h.named('Resume queued messages'),null);
  assert.ok(h.named('Queue message'),'the next item is about to start, so this one goes behind it');assert.equal(h.named('Send message'),null);
});

using('a message whose model is gone is saved with the model selected now, and only after saying so',{},async(h,s)=>{
  s.models=catalog('slow');
  s.items=[{id:'q1',input:'Two',idempotency_key:'k',revision:1,state:'queued',selection:{model:'old',provider:'maker'}}];s.paused={code:'model',reason:'Paused because the model is not available.',item_id:'q1'};s.revision=3;await h.focus();
  assert.match(h.panel().querySelector('li').textContent,/old/);h.click('Edit queued message 1');
  assert.match(h.doc.querySelector('.queue-editor .caption').textContent,/old is not available.*model selected now/);await tick();h.click('Save');await tick();
  assert.deepEqual(s.posts.at(-1),['PATCH q1',{input:'Two',revision:1,selection:null,default_model:{model:'slow',provider:'maker'}}]);
});

for(const [name,models,saved] of [['cannot be loaded',null,null],['names no default',{...catalog(null)},null],['does not have the saved choice either',catalog('slow'),{model:'old',provider:'maker'}]])
test(`a message whose model is gone cannot be saved while the model list ${name}`,async()=>{
  const s=server();s.models=models;s.items=[{id:'q1',input:'Two',idempotency_key:'k',revision:1,state:'queued',selection:{model:'old',provider:'maker'}}];
  s.paused={code:'model',reason:'Paused because the model is not available.',item_id:'q1'};s.revision=3;
  const h=await open(s,{storage:saved?{[`hermes:u:model-controls:${JSON.stringify(['u','s1'])}`]:JSON.stringify(saved)}:{}});
  try{
    h.click('Edit queued message 1');await tick();
    assert.equal(h.named('Save').disabled,true);assert.match(h.doc.querySelector('.queue-editor .caption').textContent,/no model to replace it.*choose a model/i);
    h.click('Cancel');assert.equal(s.posts.length,0);
    // Once a model is named the same message can be saved.
    s.models=catalog('slow');h.win.localStorage.clear();h.click('Edit queued message 1');await tick();
    if(!saved){assert.equal(h.named('Save').disabled,false);h.click('Save');await tick();assert.deepEqual(s.posts.at(-1)[1].default_model,{model:'slow',provider:'maker'});}
  }finally{h.end();}
});

test('a list that loaded earlier does not count when it cannot be loaded now',async()=>{
  const s=server();s.models=catalog('fast');s.items=[{id:'q1',input:'Two',idempotency_key:'k',revision:1,state:'queued',default_model:{model:'fast',provider:'maker'}}];
  s.paused={code:'default',reason:'Paused because the default model has changed.',item_id:'q1'};s.revision=3;const h=await open(s);
  try{s.models=null;h.click('Edit queued message 1');await tick();assert.equal(h.named('Save').disabled,true);}finally{h.end();}
});

test('the default model on screen goes with a message, and a changed default is accepted only by saving',async()=>{
  const s=server(),real=s.request,options=name=>({available:true,models:['fast','slow'].map(id=>({id,provider:'maker',label:id,reasoning_efforts:[]})),default:{model:name,provider:'maker'}});
  let name='fast';s.request=(path,request)=>path.endsWith('/model-options')?Promise.resolve(options(name)):real(path,request);
  const h=await open(s);
  try{
    await h.queue('Two');assert.deepEqual(s.posts[0][1].default_model,{model:'fast',provider:'maker'});assert.equal('selection' in s.posts[0][1],false);
    name='slow';s.items[0].default_model={model:'fast',provider:'maker'};s.paused={code:'default',reason:'Paused because the default model has changed.',item_id:'q1'};s.revision++;await h.focus();
    h.click('Edit queued message 1');assert.equal(h.named('Save').disabled,true);await tick();assert.match(h.doc.querySelector('.queue-editor .caption').textContent,/default model was fast.*model selected now: Default — slow/);
    h.click('Save');await tick();assert.deepEqual(s.posts.at(-1),['PATCH q1',{input:'Two',revision:1,selection:null,default_model:{model:'slow',provider:'maker'}}]);
  }finally{h.end();}
});

test('a message with only another effort still counts as one for the default model',async()=>{
  const s=server();s.models={...catalog('fast'),models:['fast','slow'].map(id=>({id,provider:'maker',label:id,reasoning_efforts:['low','high']}))};const h=await open(s);
  const pick=(name,value)=>{const field=h.doc.querySelector(name);assert.ok(field);field.value=value;field.dispatchEvent(new h.win.Event('change',{bubbles:true}));};
  const effort='.reasoning-control',model='.model-control-button:not(.reasoning-control)',fast={model:'fast',provider:'maker'};
  try{
    pick(effort,'low');await h.queue('Two');
    assert.deepEqual(s.posts.at(-1)[1],{input:'Two',idempotency_key:s.posts.at(-1)[1].idempotency_key,selection:{...fast,reasoning_effort:'low'},default_model:fast});
    assert.match(h.panel().querySelector('li').textContent,/Default — fast · low/);
    // The default changes. Accepting the new one keeps the chosen effort.
    s.models.default={model:'slow',provider:'maker'};s.paused={code:'default',reason:'Paused because the default model has changed.',item_id:'q1'};s.revision++;await h.focus();
    h.click('Edit queued message 1');await tick();assert.match(h.doc.querySelector('.queue-editor .caption').textContent,/default model was fast.*Default — slow · low/);
    h.click('Save');await tick();const slow={model:'slow',provider:'maker'};
    assert.deepEqual(s.posts.at(-1),['PATCH q1',{input:'Two',revision:1,selection:{...slow,reasoning_effort:'low'},default_model:slow}]);
    // A model that was chosen by name is not the default, even if it is the same one.
    const option=[...h.doc.querySelector(model).options].find(node=>node.textContent==='slow (maker)');pick(model,option.value);pick(effort,'low');await h.queue('Three');
    assert.deepEqual(s.posts.at(-1)[1].selection,{...slow,reasoning_effort:'low'});assert.equal('default_model' in s.posts.at(-1)[1],false);
  }finally{h.end();}
});

using('an item that starts becomes one message in the chat and is followed',{},async(h,s)=>{
  await h.queue('Two');await h.queue('Three');assert.deepEqual(h.texts(),['First']);
  s.history=[{id:1,role:'user',content:'First',run_id:'r1',timestamp:100},{id:2,role:'assistant',content:'Answer',timestamp:149}];s.next();
  await h.done();await tick(400);
  assert.deepEqual(h.texts(),['First','Two']);assert.deepEqual(h.rows(),['Three']);assert.equal(h.stream().url.endsWith('/runs/run-q1/events'),true);
  assert.equal(h.doc.querySelectorAll('.live-message').length,2);await h.focus();await h.focus();assert.deepEqual(h.texts(),['First','Two']);
  // Both finish while the reader is away: every turn is there once.
  s.history.push({id:3,role:'user',content:'Two',run_id:'run-q1',timestamp:200},{id:4,role:'assistant',content:'Second answer',timestamp:210});s.next();
  await h.done('completed','Second answer');await tick(400);
  assert.deepEqual(h.texts(),['First','Two','Three']);assert.equal(h.panel().hidden,true);
});

using('turns missed while away are added once, in order',{},async(h,s)=>{
  await h.queue('Two');await h.queue('Three');s.next();s.next();
  s.history=[{id:1,role:'user',content:'First',run_id:'r1',timestamp:100},{id:2,role:'assistant',content:'Answer',timestamp:149},{id:3,role:'user',content:'Two',timestamp:200},{id:4,role:'assistant',content:'Second answer',timestamp:210}];
  await h.done();await tick(400);assert.deepEqual(h.texts(),['First','Two','Three']);
  assert.equal([...h.doc.querySelectorAll('.messages .assistant-message')].filter(node=>node.textContent.includes('Second answer')).length,1);
});

test('two open devices agree, and an older reply cannot bring a removed item back',async()=>{
  const s=server(),a=await open(s),b=await open(s);
  try{
    await a.queue('Two');await b.focus();assert.deepEqual(b.rows(),['Two']);
    const real=s.request;let release;const old=s.view();s.request=async(path,options)=>path.endsWith('/queue') && !options?.method?new Promise(resolve=>{release=()=>resolve(old);}):real(path,options);
    await a.focus();assert.ok(release,'device A asked before the change');s.request=real;
    a.click('Remove queued message 1');await tick();assert.equal(a.panel().hidden,true);
    await b.focus();assert.equal(b.panel().hidden,true);release();await tick();assert.equal(a.panel().hidden,true);
  }finally{a.end();b.end();}
});

test('the remembered view of a chat holds no queue to act on',async()=>{
  const s=server(),h=await open(s);
  try{
    await h.queue('Two');h.click('Sessions');await tick();const real=s.request;s.request=(path,options)=>path.includes('/s1/')?new Promise(()=>{}):real(path,options);
    // Opening again shows the remembered view until the server answers.
    h.doc.querySelector('.session-row').click();await tick();assert.ok(h.doc.querySelector('.saved-view'));assert.equal(h.doc.querySelector('.message-queue'),null);assert.equal(h.named('Queue message'),null);
  }finally{h.end();}
});

const queueKey='hermes:u:queue:s1',draftKey='hermes:u:draft:s1';
const stored=(h,name=queueKey)=>h.win.sessionStorage.getItem(name);
const newest=h=>JSON.parse(stored(h)).at(-1);  // Every unconfirmed request is kept, oldest first.
const lost=(input,idempotency_key='k')=>({[queueKey]:JSON.stringify([{input,idempotency_key}]),[draftKey]:input});
async function reopen(h){h.click('Sessions');await tick();h.doc.querySelector('.session-row').click();await tick();await tick();}
// Holds the next Queue request until the test answers it.
function holdPost(s){
  const real=s.request,held=[];
  s.request=(path,options)=>options?.method==='POST' && path==='/sessions/s1/queue'?new Promise((resolve,reject)=>held.push({body:options.body,accept:async()=>resolve(await real(path,options)),fail:reject})):real(path,options);
  held.stop=()=>{s.request=real;};return held;
}

for(const state of ['sent','removed'])test(`a lost reply is settled by its key when the message was ${state} and other runs came after`,async()=>{
  const s=server({run:null});s.last={...running,id:'later',status:'completed',input:'Something later'};s.receipts.k=state;
  const h=await open(s,{storage:lost('Already accepted')});
  try{
    assert.ok(s.calls.includes('GET /sessions/s1/queue?key=k'));
    assert.equal(h.box().value,'');assert.equal(stored(h),null);assert.equal(stored(h,draftKey),null);
    h.type('Something new');assert.ok(h.named('Send message'));
  }finally{h.end();}
});

test('an unconfirmed message cannot go out again by ordinary Send, only by Queue with its own key',async()=>{
  const s=server({run:null}),h=await open(s,{storage:lost('Maybe accepted')});
  try{
    assert.equal(h.box().value,'Maybe accepted');assert.equal(h.named('Send message'),null);assert.ok(h.named('Queue message'));assert.match(h.status(),/Not confirmed/);assert.match(h.status(),/Send it again/,'there is no separate Queue button');
    h.doc.querySelector('.composer').dispatchEvent(new h.win.Event('submit',{bubbles:true,cancelable:true}));await tick();assert.equal(s.posts.length,0);
    h.type('Another message');assert.ok(h.named('Send message'),'other text is a message of its own');
    h.type('Maybe accepted');h.send('Queue');await tick();
    assert.equal(s.posts.length,1);assert.equal(s.posts[0][1].idempotency_key,'k');assert.equal(h.box().value,'');assert.equal(stored(h),null);assert.equal(h.status(),'');
  }finally{h.end();}
});

using('Send stays blocked while the outcome is open, and an expired sign-in does not settle it',{},async(h,s)=>{
  s.fail=new Error('Network');await h.queue('Keep me');const key=newest(h).idempotency_key;
  s.run=null;s.last={...running,status:'completed'};await h.done();
  assert.equal(h.named('Send message'),null);assert.ok(h.named('Queue message'));
  s.fail=failure(403,'Request origin could not be checked');h.send('Queue');await tick();
  assert.equal(newest(h).idempotency_key,key,'this answer says nothing about the first try');assert.equal(h.named('Send message'),null);
  s.fail=failure(409,'The queue is full. A chat can hold 20 queued messages.');h.send('Queue');await tick();
  assert.equal(stored(h),null);assert.match(h.status(),/was not queued/);assert.ok(h.named('Send message'),'refused for certain, so it is an ordinary draft again');
});

using('Clear local drafts removes the unconfirmed copy, and its late reply changes nothing',{},async(h,s)=>{
  const held=holdPost(s);await h.queue('Private words');assert.match(stored(h),/Private words/);
  h.click('Sessions');await tick();h.click('Settings');await tick();h.click('Clear local drafts');assert.equal(stored(h),null);
  assert.equal(Object.values({...h.win.sessionStorage}).some(value=>value.includes('Private words')),false);
  held.stop();h.click('Sessions');await tick();h.doc.querySelector('.session-row').click();await tick();await tick();
  h.type('Private words');await held[0].accept();await tick();
  assert.equal(h.box().value,'Private words','typed again after clearing, so it is a new draft');assert.equal(stored(h,draftKey),'Private words');
});

test('deleting a chat removes its unconfirmed copy',async()=>{
  const s=server({run:null}),real=s.request;s.request=async(path,options)=>options?.method==='DELETE' && path==='/sessions/s1'?{id:'s1',deleted:true}:real(path,options);
  const h=await open(s,{storage:{[queueKey]:JSON.stringify([{input:'Private words',idempotency_key:'k'},{input:'More private words',idempotency_key:'l'}])}});
  try{
    h.click('Sessions');await tick(50);h.click('Session actions: Chat one');h.click('Delete session: Chat one');await tick();
    h.click('Delete session');await tick(50);
    assert.equal(stored(h),null);
  }finally{h.end();}
});

using('nothing is sent when the browser cannot keep the request',{},async(h,s)=>{
  const set=h.win.Storage.prototype.setItem;h.win.Storage.prototype.setItem=function(name,value){if(name===queueKey)throw new Error('Quota');return set.call(this,name,value);};
  await h.queue('Keep me');assert.equal(s.posts.length,0);assert.equal(h.box().value,'Keep me');assert.match(h.status(),/was not queued.*text is kept/i);
  h.win.Storage.prototype.setItem=set;h.send('Queue');await tick();assert.equal(s.posts.length,1);assert.deepEqual(h.rows(),['Keep me']);assert.equal(h.status(),'');
});

for(const outcome of ['accept','refuse'])using(`a reply to an earlier request (${outcome}) leaves a newer one alone`,{},async(h,s)=>{
  const held=holdPost(s);await h.queue('Older');await reopen(h);await h.queue('Newer');
  assert.equal(held.length,2);const newer=held[1].body.idempotency_key;assert.notEqual(newer,held[0].body.idempotency_key);
  if(outcome==='accept')await held[0].accept();else held[0].fail(failure(409,'The queue is full.'));await tick();
  assert.equal(newest(h).idempotency_key,newer);assert.equal(h.box().value,'Newer');assert.equal(stored(h,draftKey),'Newer');
  held[1].fail(new Error('Response lost'));await tick();held.stop();h.send('Queue');await tick();
  assert.equal(s.posts.at(-1)[1].idempotency_key,newer,'the retry has the key of the request it repeats');
});

using('a reply that comes after the chat was opened again empties the box there',{},async(h,s)=>{
  const held=holdPost(s);await h.queue('Two');await reopen(h);assert.equal(h.box().value,'Two');
  held.stop();await held[0].accept();await tick();
  assert.equal(h.box().value,'');assert.equal(stored(h),null);assert.equal(stored(h,draftKey),null);
});

// The list cannot be read, so only an answer to the request itself can settle it.
function noLists(s){const real=s.request;s.request=(path,options)=>!options?.method && path.includes('/queue')?Promise.reject(new Error('Network')):real(path,options);return()=>{s.request=real;};}

using('an unconfirmed message keeps its key while another one is queued',{},async(h,s)=>{
  const lists=noLists(s);s.lose=true;await h.queue('Lost');const key=newest(h).idempotency_key;
  await h.queue('Another');assert.equal(h.box().value,'');
  assert.equal(newest(h).idempotency_key,key,'the settled one is gone and the open one is not');
  await h.queue('Lost');assert.equal(s.posts.at(-1)[1].idempotency_key,key);
  assert.deepEqual(s.items.map(item=>item.input),['Lost','Another']);assert.equal(stored(h),null);assert.equal(h.box().value,'');lists();
});

using('at most five messages stay unconfirmed, and none is dropped for a sixth',{},async(h,s)=>{
  const lists=noLists(s),texts=['One','Two','Three','Four','Five'];
  for(const text of texts){s.fail=new Error('Network');await h.queue(text);}
  assert.deepEqual(JSON.parse(stored(h)).map(item=>item.input),texts);const before=stored(h);
  await h.queue('Six');assert.equal(s.posts.length,0);assert.equal(h.box().value,'Six');assert.equal(stored(h),before);
  assert.match(h.status(),/was not queued.*text is kept.*5 earlier messages/i);
  await h.queue('Three');assert.deepEqual(s.items.map(item=>item.input),['Three'],'one of the five can still be tried again');
  await h.queue('Six');assert.deepEqual(s.items.map(item=>item.input),['Three','Six']);lists();
});

test('the outcome of every unconfirmed message is asked for',async()=>{
  const s=server({run:null});s.last={...running,status:'completed'};Object.assign(s.receipts,{a:'sent',b:'removed',d:'sent'});
  const h=await open(s,{storage:{[queueKey]:JSON.stringify(['a','b','c','d'].map(key=>({input:`Text ${key}`,idempotency_key:key}))),[draftKey]:'Text c'}});
  try{
    for(let n=0;n<4;n++)await h.focus();
    assert.deepEqual(JSON.parse(stored(h)).map(item=>item.idempotency_key),['c']);
    assert.equal(h.box().value,'Text c');assert.match(h.status(),/Not confirmed/);assert.equal(h.named('Send message'),null);
  }finally{h.end();}
});

test('an idle chat that is opened again asks for every open outcome by itself, first for the text in the box',async()=>{
  const s=server({run:null});s.last={...running,status:'completed'};Object.assign(s.receipts,{a:'sent',b:'removed',c:'sent'});
  const h=await open(s,{storage:{[queueKey]:JSON.stringify(['a','b','c'].map(key=>({input:`Text ${key}`,idempotency_key:key}))),[draftKey]:'Text a'}});
  try{
    assert.equal(h.box().value,'','settled by the first question');
    for(let i=0;i<150 && stored(h);i++)await tick();
    assert.equal(stored(h),null);h.type('Text b');assert.ok(h.named('Send message'));
  }finally{h.end();}
});

test('a late success removes the stored text of a chat that was closed',async()=>{
  const s=server(),held=holdPost(s),h=await open(s,{storage:lost('Private words')});
  try{
    h.send('Queue');h.click('Sessions');await tick();await held[0].accept();await tick();
    assert.equal(stored(h),null);assert.equal(stored(h,draftKey),null);
  }finally{h.end();}
});

using('a late success leaves a draft alone that has photos now',{},async(h,s)=>{
  const held=holdPost(s);await h.queue('Look at this');await reopen(h);
  const input=h.doc.querySelector('input[type=file]');Object.defineProperty(input,'files',{configurable:true,value:[new h.win.File(['synthetic'],'a.png',{type:'image/png'})]});input.dispatchEvent(new h.win.Event('change'));
  await held[0].accept();await tick();
  assert.equal(h.box().value,'Look at this');assert.equal(h.doc.querySelectorAll('.photo-preview').length,1);assert.equal(stored(h),null);held.stop();
});

using('Clear local drafts removes every unconfirmed copy, and no late reply brings one back',{},async(h,s)=>{
  const held=holdPost(s);await h.queue('First private words');await reopen(h);await h.queue('Second private words');assert.equal(JSON.parse(stored(h)).length,2);
  h.click('Sessions');await tick();h.click('Settings');await tick();h.click('Clear local drafts');
  assert.equal(Object.values({...h.win.sessionStorage}).some(value=>value.includes('private words')),false);
  h.click('Sessions');await tick();h.doc.querySelector('.session-row').click();await tick();await tick();h.type('Second private words');
  await held[0].accept();held[1].fail(failure(409,'The queue is full.'));await tick();
  assert.equal(stored(h),null);assert.equal(h.box().value,'Second private words');assert.equal(h.status(),'');held.stop();
});

using('the editor takes no more words while it saves',{},async(h,s)=>{
  await h.queue('Two');const real=s.request;let answer;
  s.request=(path,options)=>options?.method==='PATCH'?new Promise((resolve,reject)=>{answer={accept:async()=>resolve(await real(path,options)),fail:reject};}):real(path,options);
  h.click('Edit queued message 1');const text=h.doc.querySelector('.queue-editor textarea');h.type('Two and more',text);assert.equal(text.readOnly,false);
  h.click('Save');assert.equal(text.readOnly,true);answer.fail(new Error('Network'));await tick();
  assert.equal(text.readOnly,false,'it can be tried again');h.type('Two and even more',text);
  h.click('Save');assert.equal(text.readOnly,true);await answer.accept();await tick();
  assert.equal(h.doc.querySelector('.queue-editor'),null);assert.deepEqual(h.rows(),['Two and even more']);
});

using('a newer list wins, also when it was asked for first',{},async(h,s)=>{
  await h.queue('Two');await h.queue('Three');const real=s.request;let release;
  s.request=(path,options)=>options?.method==='DELETE'?new Promise(resolve=>{release=async()=>resolve(await real(path,options));}):real(path,options);
  h.click('Remove queued message 1');await h.focus();assert.deepEqual(h.rows(),['Two','Three'],'this list was read before the change');
  await release();await tick();assert.deepEqual(h.rows(),['Three']);
});

using('a list from before the queue was deleted cannot bring it back',{},async(h,s)=>{
  await h.queue('Two');const real=s.request;let release;
  s.items.push({...s.items[0],id:'q8',input:'Three',idempotency_key:'x'});s.revision+=5;const late=s.view();
  s.request=(path,options)=>!options?.method && path.includes('/queue')?new Promise(resolve=>{release=()=>resolve(late);}):real(path,options);
  await h.focus();const old=release;s.request=(path,options)=>!options?.method && path.includes('/queue')?Promise.reject(failure(409,'Session deletion is pending')):real(path,options);
  await h.focus();assert.deepEqual(h.rows(),[]);old();await tick();assert.deepEqual(h.rows(),[]);
});

for(const steering of [true,false])using(`a message can be queued while the run is stopping (steering ${steering})`,{steering},async(h,s)=>{
  s.run={...running,status:'stopping'};h.stream().on.status({data:JSON.stringify({status:'stopping'}),lastEventId:'3'});await tick();
  await h.queue('After the stop');assert.deepEqual(h.rows(),['After the stop']);assert.equal(s.posts.length,1);assert.equal(s.posts[0][0],'POST ');
  h.type('More');h.click('Choose how to send');assert.equal(h.named('Guide').disabled,true);
});

using('a queued message that Hermes refused is only in the queue again',{},async(h,s)=>{
  await h.queue('Two');const item=s.items[0];
  s.history=[{id:1,role:'user',content:'First',run_id:'r1',timestamp:100},{id:2,role:'assistant',content:'Answer',timestamp:149}];s.next();
  await h.done();await tick(400);assert.deepEqual(h.texts(),['First','Two']);
  // The server took the run away and put the message back.
  const real=s.request,gone=s.run.id;s.request=(path,options)=>path.startsWith(`/runs/${gone}`)?Promise.reject(failure(404,'Not found')):real(path,options);
  s.run=null;s.sent=null;s.items=[item];s.paused={code:'refused',reason:'Paused because Hermes did not accept the next message.',item_id:item.id};s.revision++;
  h.stream().onerror();await tick(1100);
  assert.deepEqual(h.texts(),['First']);assert.equal([...h.doc.querySelectorAll('.live-message')].some(node=>node.dataset.historyRun===gone),false);
  assert.deepEqual(h.rows(),['Two']);assert.match(h.doc.querySelector('.notice').textContent,/did not start.*back in the queue/);
});

using('keyboard focus stays on the action, or goes to one beside it',{},async(h,s)=>{
  for(const text of ['One','Two','Three'])await h.queue(text);
  const press=async name=>{const node=h.named(name);node.focus();assert.equal(h.doc.activeElement,node);node.click();assert.equal(h.doc.activeElement,h.doc.body,'the busy list has nothing to focus');await tick();return h.doc.activeElement.getAttribute('aria-label');};
  assert.equal(await press('Move to top, queued message 3'),'Edit queued message 1','the same message at its new place');assert.deepEqual(h.rows(),['Three','One','Two']);
  assert.equal(await press('Remove queued message 2'),'Remove queued message 2','the next message');
  assert.equal(await press('Remove queued message 2'),'Remove queued message 1','the last one that is left');
  s.paused={code:'failed',reason:'Paused because the last run failed.'};s.revision++;await h.focus();
  assert.equal(await press('Resume queued messages'),'Edit queued message 1');
  h.named('Edit queued message 1').focus();h.click('Edit queued message 1');h.type('Changed',h.doc.querySelector('.queue-editor textarea'));h.click('Save');await tick();
  assert.equal(h.doc.activeElement.getAttribute('aria-label'),'Edit queued message 1');
  assert.equal(await press('Remove queued message 1'),h.box().getAttribute('aria-label'),'nothing is left in the list');
});

using('focus that moved elsewhere while a queue action ran is left there',{},async(h,s)=>{
  await h.queue('One');await h.queue('Two');const real=s.request;let release;s.request=(path,options)=>options?.method==='POST'?new Promise(resolve=>{release=()=>resolve(real(path,options));}):real(path,options);
  const node=h.named('Move to top, queued message 2');node.focus();node.click();h.box().focus();release();await tick();assert.equal(h.doc.activeElement,h.box());
});

using('a message queued elsewhere appears when a run starts and when it ends, also after an empty list',{run:null},async(h,s)=>{
  const asked=()=>s.calls.filter(call=>call.startsWith('GET /sessions/s1/queue')).length;
  await tick(50);const before=asked();h.type('Direct');h.click('Send message');await tick(50);assert.ok(asked()>before,'asked when the run started');assert.equal(h.panel().hidden,true);
  s.run={...running,id:'direct',input:'Direct'};s.items=[{id:'q9',input:'From another device',idempotency_key:'x',revision:1,state:'queued'}];s.revision=9;
  await h.done();await tick(400);assert.deepEqual(h.rows(),['From another device']);
});
