// Messages from WhatsApp or the CLI join the open chat. Real UI, synthetic server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,20));
const waitFor=async(check,message)=>{for(let i=0;i<60 && !check();i++)await tick();assert.ok(check(),message || String(check));};
const failure=status=>Object.assign(new Error('Synthetic failure'),{status});
const row=(id,role,content,extra={})=>({id,role,content,timestamp:1000+id,...extra});
const start=()=>[row(1,'user','Saved question'),row(2,'assistant','Saved answer')];
const HEIGHT=100,VIEW=500;

async function open({rows=start(),run=null,extra={}}={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[],checks=[];
  win.EventSource=class {constructor(){this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){}};
  const later=win.setTimeout.bind(win),cancel=win.clearTimeout.bind(win);
  win.setTimeout=(fn,delay)=>{if(delay!==30000)return later(fn,delay);const entry={fn};checks.push(entry);return entry;};
  win.clearTimeout=entry=>{if(checks.includes(entry))checks.splice(checks.indexOf(entry),1);else cancel(entry);};
  const server={rows,run,extra,background:[],asked:[],posts:[],hold:null,reply:null,other:[row(900,'assistant','In the newer session')]};
  const app=await mountApp(doc,{clear(){},async request(path,options={}){
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'}],total:1};
    if(path==='/sessions/next')return {id:'next',title:'Newer'};
    if(path.startsWith('/sessions/next/messages'))return {items:server.other,offset:0,total:1,run:null};
    if(path.startsWith('/sessions/s/messages')){
      const query=new URL(path,'https://x').searchParams;server.asked.push(path.split('?')[1]);if(server.hold)await server.hold;
      const total=server.rows.length,limit=Number(query.get('limit') || 100),offset=query.get('latest')==='true'?Math.max(0,total-limit):Number(query.get('offset'));
      return {items:structuredClone(server.rows.slice(offset,offset+limit)),offset,total,run:server.run,...server.extra};
    }
    if(path.endsWith('/background'))return {items:server.background};
    if(path==='/runs' && options.method==='POST'){server.posts.push(options.body);return server.reply(options.body);}
    return {items:[]};
  }},win);
  doc.querySelector('.session-row').click();await waitFor(()=>doc.querySelector('.messages'));await tick();
  const messages=()=>doc.querySelector('.messages');let id=100;
  const h={doc,win,server,app,messages,checks,
    texts:()=>[...messages().querySelectorAll('.message,.background-result,.context-compression')].map(node=>(node.querySelector('.markdown,.message-body')?.textContent || '').trim()),
    async check(){assert.equal(checks.length,1,'one ordinary 30 second check waits');checks.shift().fn();await tick();await tick();},
    async focus(){win.dispatchEvent(new win.Event('focus'));await tick();await tick();},
    async emit(name,data){streams.at(-1).on[name]({data:JSON.stringify(data),lastEventId:String(++id)});await tick();},
    say(text){const box=doc.querySelector('textarea[name=message]');box.value=text;box.dispatchEvent(new win.Event('input'));doc.querySelector('.send').click();},
    size(top){const size={top};const node=messages(),height=()=>node.querySelectorAll('.message').length*HEIGHT;
      Object.defineProperty(node,'scrollHeight',{configurable:true,get:()=>Math.max(VIEW,height())});Object.defineProperty(node,'clientHeight',{configurable:true,get:()=>VIEW});
      Object.defineProperty(node,'scrollTop',{configurable:true,get:()=>size.top,set(value){size.top=Math.max(0,Math.min(value,height()-VIEW));}});return size;},
    end(){app.destroy();win.close();}};
  return h;
}

test('new messages appear at the 30 second, focus and visibility checks, once each',async()=>{
  const h=await open();try{
    h.server.rows.push(row(3,'user','From WhatsApp'),row(4,'assistant','Reply on WhatsApp'));await h.check();
    assert.deepEqual(h.texts(),['Saved question','Saved answer','From WhatsApp','Reply on WhatsApp']);
    await h.check();await h.focus();assert.equal(h.texts().length,4,'later checks add nothing');
    h.server.rows.push(row(5,'user','From the CLI'));await h.focus();assert.equal(h.texts().at(-1),'From the CLI');
    h.server.rows.push(row(6,'assistant','CLI reply'));h.doc.dispatchEvent(new h.win.Event('visibilitychange'));await tick();await tick();assert.deepEqual(h.texts().slice(-2),['From the CLI','CLI reply']);
    const before=h.server.asked.length;await h.check();assert.deepEqual(h.server.asked.slice(before),['latest=true&limit=1'],'a quiet check stays small');assert.equal(h.checks.length,1);
    assert.equal(h.doc.querySelectorAll('.messages [aria-label="Copy message"]').length,3);
  }finally{h.end();}
});

test('an empty chat fills in',async()=>{
  const h=await open({rows:[]});try{
    assert.ok(h.doc.querySelector('.messages .empty'));h.server.rows=start();await h.check();assert.deepEqual(h.texts(),['Saved question','Saved answer']);assert.equal(h.doc.querySelector('.messages .empty'),null);
  }finally{h.end();}
});

test('a reader who is elsewhere stays there and the jump button counts the new messages',async()=>{
  const h=await open({rows:Array.from({length:30},(_,i)=>row(i+1,i%2?'assistant':'user',`Saved ${i+1}`))});try{
    const size=h.size(2500);h.messages().dispatchEvent(new h.win.Event('scroll'));await tick();size.top=700;h.messages().dispatchEvent(new h.win.Event('scroll'));await tick();
    h.server.rows.push(row(31,'user','From WhatsApp'),row(32,'assistant','Reply'));await h.check();
    assert.equal(size.top,700);assert.equal(h.doc.querySelector('.jump-latest').getAttribute('aria-label'),'Jump to latest, 2 new messages');
    h.doc.querySelector('.jump-latest').click();await tick();assert.equal(size.top,32*HEIGHT-VIEW);
    h.server.rows.push(row(33,'user','One more'));await h.check();assert.equal(size.top,33*HEIGHT-VIEW,'a reader at the bottom follows');
  }finally{h.end();}
});

test('a live turn is never doubled, and messages around it take their real place',async()=>{
  const h=await open({run:{id:'r',session_id:'s',status:'running',input:'Ask here',created_at:1010}});try{
    h.server.rows.push(row(3,'user','Before it, on WhatsApp'),row(4,'assistant','Reply before'));await h.focus();
    assert.doesNotMatch(h.messages().textContent,/WhatsApp/,'a running turn is left alone');
    await h.emit('tool',{tool:'terminal',tool_call_id:'c',status:'completed',observed_at:1011});await h.emit('done',{status:'completed',output:'Answer here',updated_at:1015});h.server.run=null;
    h.server.rows.push(row(10,'user','Ask here',{run_id:'r'}),row(11,'assistant','',{tool_calls:[{id:'c',function:{name:'terminal',arguments:'{}'}}]}),row(12,'tool','ok',{tool_call_id:'c',name:'terminal'}),row(13,'assistant','Answer here'),
      row(20,'user','After it, on WhatsApp'),row(21,'assistant','Reply after'));
    await h.check();await h.check();
    assert.deepEqual(h.texts(),['Saved question','Saved answer','Before it, on WhatsApp','Reply before','Ask here','Answer here','After it, on WhatsApp','Reply after']);
    assert.equal(h.doc.querySelectorAll('.messages .tool-preview').length,1);
  }finally{h.end();}
});

test('a live turn that the server cannot name is still recognised by its words and time',async()=>{
  const h=await open({run:{id:'r',session_id:'s',status:'running',input:'Yes',created_at:1010}});try{
    await h.emit('done',{status:'completed',output:'Done',updated_at:1015});h.server.run=null;
    h.server.rows.push(row(10,'user','Yes'),row(12,'assistant','Done'),row(30,'user','Yes'),row(31,'assistant','Done again'));await h.check();
    assert.deepEqual(h.texts(),['Saved question','Saved answer','Yes','Done','Yes','Done again'],'the same word later is another message');
  }finally{h.end();}
});

test('a sent message is not doubled while its result is open or uncertain',async()=>{
  const h=await open();try{
    let answer;h.server.reply=()=>new Promise((resolve,reject)=>{answer={resolve,reject};});h.say('Sent from here');await tick();const key=h.server.posts[0].idempotency_key;
    h.server.rows.push(row(3,'user','Sent from here',{run_id:'r',idempotency_key:key}),row(4,'assistant','Its answer'));await h.focus();
    assert.equal(h.texts().filter(text=>text==='Sent from here').length,1);
    answer.reject(failure(502));await tick();await h.focus();await h.focus();
    assert.deepEqual(h.texts(),['Saved question','Saved answer','Sent from here','Its answer']);assert.equal(h.doc.querySelector('[data-send-state]'),null);assert.equal(h.doc.querySelector('textarea[name=message]').value,'');assert.equal(h.server.posts.length,1,'never sent again');
  }finally{h.end();}
});

test('a saved turn that the server later describes from its run record is not doubled',async()=>{
  const turn=[row(3,'user','Asked here before',{run_id:'p'}),row(4,'assistant','Answered before')],h=await open({rows:[...start(),...turn]});try{
    h.server.rows=[...start(),row('journal:p:user','user','Asked here before',{run_id:'p',source:'journal',timestamp:1002.4}),row('journal:p:text:7','assistant','On it',{run_id:'p',source:'journal',channel:'commentary',timestamp:1003}),row('journal:p:assistant','assistant','Answered before',{run_id:'p',source:'journal',timestamp:1004.6}),
      row(20,'user','From WhatsApp'),row(21,'assistant','Reply')];await h.check();
    assert.deepEqual(h.texts(),['Saved question','Saved answer','Asked here before','Answered before','From WhatsApp','Reply']);
  }finally{h.end();}
});

test('a background result keeps its place and is not doubled',async()=>{
  const h=await open();try{
    h.server.background=[{id:'b',kind:'background_result',session_id:'s',agent_context_state:'not_injected',source_event_id:'b',title:'Job',body:'Report',created_at:1002.5,event_at:1002.5,origin_session_id:'s',origin_run_id:null,origin_message_id:1}];await h.focus();
    h.server.rows.push(row(3,'user','From WhatsApp'),row(4,'assistant','Reply'));await h.check();await h.check();
    assert.deepEqual(h.texts(),['Saved question','Saved answer','Report','From WhatsApp','Reply']);
  }finally{h.end();}
});

test('a turn that is saved bit by bit grows in place',async()=>{
  const h=await open();try{
    h.server.rows.push(row(3,'user','Work on it'),row(4,'assistant','',{tool_calls:[{id:'a',function:{name:'terminal',arguments:'{}'}},{id:'b',function:{name:'terminal',arguments:'{}'}}]}));await h.check();
    assert.equal(h.doc.querySelectorAll('.messages .tool-preview').length,2);
    h.server.rows.push(row(5,'tool','one',{tool_call_id:'a',name:'terminal'}));await h.check();assert.equal(h.doc.querySelectorAll('.messages .tool-preview').length,2,'a result replaces its open call');
    h.server.rows.push(row(6,'tool','two',{tool_call_id:'b',name:'terminal'}),row(7,'assistant','Finished'));await h.check();
    assert.equal(h.doc.querySelectorAll('.messages .tool-preview').length,2);assert.equal(h.doc.querySelectorAll('.messages .tool-activity').length,1);
    assert.deepEqual(h.texts(),['Saved question','Saved answer','Work on it','Finished']);assert.equal(h.doc.querySelectorAll('.turn-fold').length,1);
  }finally{h.end();}
});

test('more messages than one page holds arrive complete and in order',async()=>{
  const h=await open();try{
    for(let i=3;i<=290;i++)h.server.rows.push(row(i,i%2?'user':'assistant',`New ${i}`));await h.check();
    assert.deepEqual(h.texts(),['Saved question','Saved answer',...Array.from({length:288},(_,i)=>`New ${i+3}`)]);
  }finally{h.end();}
});

test('far too many new messages say so instead of leaving a silent gap',async()=>{
  const h=await open();try{
    for(let i=3;i<=900;i++)h.server.rows.push(row(i,i%2?'user':'assistant',`New ${i}`));await h.check();
    const note=h.doc.querySelector('.history-gap');assert.match(note.textContent,/More new messages/);assert.equal(h.texts().length,2,'none are shown out of context');
    const asked=h.server.asked.length;await h.check();assert.equal(h.server.asked.length,asked+1);assert.equal(h.doc.querySelectorAll('.history-gap').length,1);
    note.querySelector('button').click();await waitFor(()=>!h.doc.querySelector('.saved-view') && h.texts().at(-1)==='New 900');assert.equal(h.doc.querySelector('.history-gap'),null);
  }finally{h.end();}
});

test('compression that copies messages under new IDs adds only what is new',async()=>{
  const h=await open();try{
    h.server.rows=[row(1,'user','Saved question'),{...row(10,'tool','Summary of earlier work'),kind:'context_compression',name:'Context compression',status:'completed'},{...row(11,'assistant','Saved answer'),timestamp:1002},row(12,'user','After compression'),row(13,'assistant','Reply')];
    await h.check();await h.check();assert.deepEqual(h.texts().filter(text=>text==='Saved answer').length,1);
    assert.deepEqual([...h.texts()].sort(),['After compression','Reply','Saved answer','Saved question','Summary of earlier work']);assert.deepEqual(h.texts().slice(-2),['After compression','Reply']);
  }finally{h.end();}
});

test('a chat that continues in a newer session says so and never switches by itself',async()=>{
  const h=await open();try{
    h.server.extra={continued_in:'next'};await h.check();await h.check();const note=h.doc.querySelectorAll('.continued-view');assert.equal(note.length,1);
    assert.match(note[0].textContent,/continues in a newer session/);assert.match(h.messages().textContent,/Saved answer/,'the open chat stays');
    note[0].querySelector('button').click();await waitFor(()=>/In the newer session/.test(h.messages()?.textContent || ''));assert.equal(h.doc.querySelector('.continued-view'),null);
  }finally{h.end();}
  const at=await open({extra:{continued_in:'next'}});try{assert.equal(at.doc.querySelectorAll('.continued-view').length,1,'also when it is opened');}finally{at.end();}
});

test('a reply that arrives after leaving, or an expired session, changes nothing else',async()=>{
  const h=await open();try{
    let release;h.server.hold=new Promise(resolve=>{release=resolve;});h.server.rows.push(row(3,'user','Too late'));h.checks.shift().fn();await tick();
    h.doc.querySelector('[data-view=scheduled]').click();await tick();h.server.hold=null;release();await tick();await tick();assert.doesNotMatch(h.doc.body.textContent,/Too late/);
  }finally{h.end();}
});

test('two different messages that share a time and a checksum are both shown',async()=>{
  const h=await open();try{
    h.server.rows=[...start(),row(3,'assistant','Aa',{timestamp:2000}),row(4,'assistant','BB',{timestamp:2000})];await h.check();
    assert.deepEqual(h.texts(),['Saved question','Saved answer','Aa','BB']);
    h.server.rows.push(row(5,'assistant','C#',{timestamp:2000}));await h.check();assert.deepEqual(h.texts().slice(-3),['Aa','BB','C#']);
  }finally{h.end();}
});
test('the same words typed again while a send is open are not taken for the sent draft',async()=>{
  const h=await open();try{
    let answer;h.server.reply=()=>new Promise((resolve,reject)=>{answer={resolve,reject};});h.say('Yes');await tick();const key=h.server.posts[0].idempotency_key;
    const box=h.doc.querySelector('textarea[name=message]');box.value='Yes';box.dispatchEvent(new h.win.Event('input'));
    answer.reject(failure(502));await tick();h.server.rows.push(row(3,'user','Yes',{run_id:'r',idempotency_key:key}),row(4,'assistant','Its answer'));await h.focus();
    assert.deepEqual(h.texts().slice(2),['Yes','Its answer']);assert.equal(h.doc.querySelector('[data-send-state]'),null);
    assert.equal(box.value,'Yes','the newer draft stays');assert.equal(h.win.sessionStorage.getItem('hermes:owner:draft:s'),'Yes');
  }finally{h.end();}
});
test('every uncertain message that history holds loses its copy, not only the newest',async()=>{
  const h=await open();try{
    h.server.reply=()=>Promise.reject(failure(502));h.say('First');await tick();h.say('Second');await tick();
    const [one,two]=h.server.posts.map(post=>post.idempotency_key);assert.equal(h.doc.querySelectorAll('[data-send-state]').length,2);
    h.server.rows.push(row(3,'user','First',{run_id:'r1',idempotency_key:one}),row(4,'assistant','Answer one'));await h.focus();
    assert.deepEqual(h.texts().filter(text=>text==='First').length,1);assert.equal(h.doc.querySelectorAll('[data-send-state]').length,1,'the second is still open');
    assert.equal(JSON.parse(h.win.sessionStorage.getItem('hermes:owner:attempt:s')).idempotency_key,two,'and can still be retried');
    h.server.rows.push(row(5,'user','Second',{run_id:'r2',idempotency_key:two}),row(6,'assistant','Answer two'));await h.focus();
    assert.deepEqual(h.texts().slice(2),['First','Answer one','Second','Answer two']);assert.equal(h.doc.querySelector('[data-send-state]'),null);assert.equal(h.server.posts.length,2);
  }finally{h.end();}
});
const call=(id,name='terminal')=>({id,function:{name,arguments:'{}'}});
test('steps that share a time and their words but not their calls are different steps',async()=>{
  const h=await open(),same={timestamp:2000},previews=()=>h.doc.querySelectorAll('.messages .tool-preview').length;try{
    for(const content of ['',null]){
      const before=previews(),id=h.server.rows.length+1;
      h.server.rows.push(row(id,'assistant',content,{...same,tool_calls:[call(`a${id}`)]}));await h.check();assert.equal(previews(),before+1);
      h.server.rows.push(row(id+1,'assistant',content,{...same,tool_calls:[call(`b${id}`)]}));await h.check();assert.equal(previews(),before+2,'the second call is not a copy of the first');
    }
    const id=h.server.rows.length+1;h.server.rows.push(row(id,'tool','ok',{...same,tool_call_id:'x',name:'terminal',tool_name:'terminal'}));await h.check();const before=previews();
    h.server.rows.push(row(id+1,'tool','ok',{...same,tool_call_id:'y',name:'terminal',tool_name:'terminal'}));await h.check();assert.equal(previews(),before+1,'nor is the result of another call');
  }finally{h.end();}
});
test('the same word sent twice in one second is two messages, also after compression copied both',async()=>{
  const h=await open(),same={timestamp:2000};try{
    h.server.rows.push(row(3,'user','ok',same));await h.check();h.server.rows.push(row(4,'user','ok',same));await h.check();await h.check();
    assert.deepEqual(h.texts().slice(2),['ok','ok']);
    h.server.rows=[...start(),row(13,'user','ok',same),row(14,'user','ok',same),row(15,'assistant','Hello',{timestamp:2001})];await h.check();await h.check();
    assert.deepEqual(h.texts().slice(2),['ok','ok','Hello']);
  }finally{h.end();}
});
test('a compression copy of a step is still recognised by all that the server returns',async()=>{
  const step=[row(3,'user','Work'),row(4,'assistant',null,{tool_calls:[{...call('a'),summary:'Terminal'}]}),row(5,'tool','ok',{tool_call_id:'a',name:'terminal',tool_name:'terminal'}),row(6,'assistant','Done')];
  const h=await open({rows:[...start(),...step]});try{
    const steps=h.doc.querySelectorAll('.messages .tool-preview').length;
    h.server.rows=[...start(),...step.map(item=>({...structuredClone(item),id:item.id+100})),row(200,'user','Next',{timestamp:2000})];await h.check();
    assert.deepEqual(h.texts(),['Saved question','Saved answer','Work','Done','Next']);assert.equal(h.doc.querySelectorAll('.messages .tool-preview').length,steps);assert.equal(h.doc.querySelector('.history-gap'),null);
  }finally{h.end();}
});
test('a turn that ran here is not shown again when its saved answer gets another ID',async()=>{
  const h=await open({run:{id:'r',session_id:'s',status:'running',input:'Ask here',created_at:1010}});try{
    await h.emit('done',{status:'completed',output:'Answer here',updated_at:1015});h.server.run=null;
    h.server.rows.push(row(10,'user','Ask here',{run_id:'r'}),row('journal:r:assistant','assistant','Answer here',{run_id:'r',source:'journal',timestamp:1015}));await h.check();
    h.server.rows.splice(3,1,row(11,'assistant','Answer here',{timestamp:1014.5}));await h.check();
    assert.deepEqual(h.texts(),['Saved question','Saved answer','Ask here','Answer here']);
    h.server.rows.push(row(40,'assistant','A later notice'));await h.check();
    assert.deepEqual(h.texts().slice(2),['Ask here','Answer here','A later notice'],'what came after the turn is still shown');
  }finally{h.end();}
});
for(const when of ['at the same check as the turn','at a later check'])for(const gap of [1,40])test(`a message that arrives ${gap} s after an answer is shown, ${when}`,async()=>{
  const h=await open({run:{id:'r',session_id:'s',status:'running',input:'Ask here',created_at:1010}});try{
    await h.emit('done',{status:'completed',output:'Answer here',updated_at:1015});h.server.run=null;
    h.server.rows.push(row(10,'user','Ask here'),row(11,'assistant','Answer here',{timestamp:1014.9}));if(when==='at a later check')await h.check();
    h.server.rows.push(row(12,'assistant','From a schedule',{timestamp:1015+gap}));await h.check();await h.check();
    assert.deepEqual(h.texts().slice(2),['Ask here','Answer here','From a schedule']);
  }finally{h.end();}
});
for(const answer of ['Answer **here**','Here: MEDIA:/tmp/chart.png'])test(`an answer saved just after its run ended is not doubled: ${answer}`,async()=>{
  const h=await open({run:{id:'r',session_id:'s',status:'running',input:'Ask here',created_at:1010}});try{
    await h.emit('done',{status:'completed',output:answer,updated_at:1015});h.server.run=null;const before=h.texts();
    h.server.rows.push(row(10,'user','Ask here'),row(11,'assistant',answer,{timestamp:1017}));await h.check();await h.check();
    assert.deepEqual(h.texts(),before);
    h.server.rows.push(row(12,'assistant','Something else',{timestamp:1018}));await h.check();assert.deepEqual(h.texts(),[...before,'Something else']);
  }finally{h.end();}
});
for(const status of ['completed','running'])test(`an earlier message that is accepted as ${status} after a newer one was sent still gets its whole turn`,async()=>{
  const h=await open(),answers=[];try{
    h.server.reply=body=>new Promise(resolve=>answers.push(extra=>resolve({session_id:'s',input:body.input,idempotency_key:body.idempotency_key,...extra})));
    h.say('First');await tick();[...h.doc.querySelectorAll('button')].find(node=>node.getAttribute('aria-label')==='Sessions' || node.textContent.trim()==='Sessions').click();await tick();
    h.doc.querySelector('.session-row').click();await waitFor(()=>h.doc.querySelector('.messages:not(.saved-view)'));await tick();
    h.say('Second');await tick();assert.equal(answers.length,2);
    answers[0]({id:'r1',status,...(status==='completed'?{output:'Answer one'}:{}),created_at:1010,updated_at:1012});await tick();
    assert.deepEqual(h.texts().slice(2),status==='completed'?['First','Answer one','Second']:['First','Second'],'a finished answer shows at once, before the newer message');
    answers[1]({id:'r2',status:'running',created_at:1020});await tick();
    await h.emit('done',{status:'completed',output:'Answer two',updated_at:1025});
    const turn=[row(10,'user','First',{run_id:'r1'}),row(11,'assistant','',{tool_calls:[{id:'c',function:{name:'terminal',arguments:'{}'}}]}),row(12,'tool','ok',{tool_call_id:'c',name:'terminal'}),row(13,'assistant','Answer one')];
    h.server.rows.push(...turn,row(20,'user','Second',{run_id:'r2'}),row(24,'assistant','Answer two'));await h.focus();await h.focus();
    assert.deepEqual(h.texts(),['Saved question','Saved answer','First','Answer one','Second','Answer two']);
    assert.equal(h.doc.querySelectorAll('.messages .tool-preview').length,1,'with its steps');assert.equal(h.server.posts.length,2);
  }finally{h.end();}
});
test('an earlier message that is accepted after a newer one has finished gets its answer beside its question',async()=>{
  const h=await open(),answers=[];try{
    h.server.reply=body=>new Promise(resolve=>answers.push(extra=>resolve({session_id:'s',input:body.input,idempotency_key:body.idempotency_key,...extra})));
    h.say('First');await tick();[...h.doc.querySelectorAll('button')].find(node=>node.getAttribute('aria-label')==='Sessions' || node.textContent.trim()==='Sessions').click();await tick();
    h.doc.querySelector('.session-row').click();await waitFor(()=>h.doc.querySelector('.messages:not(.saved-view)'));await tick();
    h.say('Second');await tick();assert.equal(answers.length,2);
    answers[1]({id:'r2',status:'running',created_at:1020});await tick();await h.emit('done',{status:'completed',output:'Answer two',updated_at:1025});
    answers[0]({id:'r1',status:'completed',output:'Answer one',created_at:1010,updated_at:1012});await tick();await tick();
    const order=['First','Answer one','Second','Answer two'];assert.deepEqual(h.texts().slice(2),order);
    h.server.rows.push(row(10,'user','First',{run_id:'r1'}),row(12,'assistant','Answer one'),row(20,'user','Second',{run_id:'r2'}),row(24,'assistant','Answer two'));await h.focus();await h.focus();
    assert.deepEqual(h.texts().slice(2),order,'and history changes nothing');assert.equal(h.server.posts.length,2);
  }finally{h.end();}
});
test('a reader below an uncertain message stays in place when history settles it',async()=>{
  const now=Date.now()/1000,h=await open();try{
    h.server.reply=()=>Promise.reject(failure(502));h.say('Uncertain');await tick();
    for(let i=0;i<20;i++)h.server.rows.push(row(3+i,i%2?'assistant':'user',`Outside ${i}`,{timestamp:now+60+i}));await h.check();
    const size=h.size(800),own=h.win.Element.prototype.getBoundingClientRect,box=(top,height)=>({top,height,bottom:top+height});
    h.win.Element.prototype.getBoundingClientRect=function(){
      if(this===h.messages())return box(0,VIEW);
      return this.matches('.messages > .message')?box([...h.messages().querySelectorAll('.message')].indexOf(this)*HEIGHT-size.top,HEIGHT):own.call(this);
    };
    h.win.Element.prototype.getClientRects=()=>[{}];
    const first=[...h.messages().querySelectorAll('.message')].find(node=>node.getBoundingClientRect().bottom>0),top=first.getBoundingClientRect().top;assert.match(first.textContent,/Outside/);
    h.server.rows.push(row(40,'user','Uncertain',{timestamp:now+100,run_id:'r',idempotency_key:h.server.posts[0].idempotency_key}));await h.check();
    assert.equal(h.doc.querySelector('[data-send-state]'),null);assert.equal(h.texts().at(-1),'Uncertain');
    assert.equal(first.getBoundingClientRect().top,top,'the line being read does not move');
  }finally{h.end();}
});
for(const outcome of ['fails again','starts now','had already run'])test(`a retry that ${outcome} keeps the chat in order`,async()=>{
  const now=Date.now()/1000,h=await open();try{
    h.server.reply=()=>Promise.reject(failure(502));h.say('Uncertain');await tick();
    const later=[row(5,'user','After',{timestamp:now+60}),row(6,'assistant','Reply after',{timestamp:now+61})];h.server.rows.push(...later);await h.check();
    assert.deepEqual(h.texts().slice(2),['Uncertain','After','Reply after']);
    if(outcome!=='fails again')h.server.reply=async body=>({session_id:'s',input:body.input,idempotency_key:body.idempotency_key,id:'r',
      ...(outcome==='starts now'?{status:'running',created_at:now+100}:{status:'completed',output:'Its answer',created_at:now,updated_at:now+5})});
    h.doc.querySelector('[aria-label="Retry this message"]').click();await tick();await tick();
    const [one,two]=h.server.posts;assert.equal(h.server.posts.length,2);assert.equal(one.idempotency_key,two.idempotency_key);
    if(outcome==='fails again'){assert.deepEqual(h.texts().slice(2),['Uncertain','After','Reply after']);assert.ok(h.doc.querySelector('[data-send-state=uncertain]'));return;}
    const turn=time=>[row(7,'user','Uncertain',{timestamp:time,run_id:'r',idempotency_key:one.idempotency_key}),row(8,'assistant','Its answer',{timestamp:time+5})];
    if(outcome==='starts now'){await h.emit('done',{status:'completed',output:'Its answer',updated_at:now+105});h.server.rows.push(...turn(now+100));}
    else h.server.rows.splice(2,0,...turn(now));
    const order=outcome==='starts now'?['After','Reply after','Uncertain','Its answer']:['Uncertain','Its answer','After','Reply after'];
    assert.deepEqual(h.texts().slice(2),order,'the answer is next to its question');await h.focus();await h.focus();assert.deepEqual(h.texts().slice(2),order);
    assert.equal(h.doc.querySelector('[data-send-state]'),null);assert.equal(h.doc.querySelector('.send').disabled,false);
  }finally{h.end();}
});
test('an answer that is shown before history has it shows its pictures too',async()=>{
  const h=await open(),answers=[];try{
    h.server.reply=body=>new Promise(resolve=>answers.push(extra=>resolve({session_id:'s',input:body.input,idempotency_key:body.idempotency_key,...extra})));
    h.say('First');await tick();[...h.doc.querySelectorAll('button')].find(node=>node.getAttribute('aria-label')==='Sessions' || node.textContent.trim()==='Sessions').click();await tick();
    h.doc.querySelector('.session-row').click();await waitFor(()=>h.doc.querySelector('.messages:not(.saved-view)'));await tick();h.say('Second');await tick();
    answers[0]({id:'r1',status:'completed',output:'Here: MEDIA:/tmp/chart.png',created_at:1010,updated_at:1012});await tick();
    assert.match(decodeURIComponent(h.doc.querySelector('.messages .model-image img')?.getAttribute('src') || ''),/\/sessions\/s\/messages\/journal:r1:assistant\/images\/0$/);
  }finally{h.end();}
});
test('messages join an empty chat around one whose sending is uncertain',async()=>{
  const now=Date.now()/1000,h=await open({rows:[]});try{
    h.server.reply=()=>Promise.reject(failure(502));h.say('Uncertain');await tick();assert.ok(h.doc.querySelector('[data-send-state=uncertain]'));
    h.server.rows=[row(1,'user','Earlier, on WhatsApp',{timestamp:now-60}),row(2,'assistant','Earlier reply',{timestamp:now+30}),row(3,'user','Later, on WhatsApp',{timestamp:now+60}),row(4,'assistant','Later reply',{timestamp:now+70})];await h.check();
    assert.deepEqual(h.texts(),['Earlier, on WhatsApp','Earlier reply','Uncertain','Later, on WhatsApp','Later reply'],'a turn stays together');
    h.server.rows.push(row(5,'user','Last',{timestamp:now+80}));await h.check();await h.check();assert.equal(h.texts().at(-1),'Last');assert.equal(h.texts().length,6);
    assert.ok(h.doc.querySelector('[data-send-state=uncertain]'),'still marked');assert.equal(h.server.posts.length,1);
    h.server.rows.push(row(6,'user','Uncertain',{timestamp:now,run_id:'r',idempotency_key:h.server.posts[0].idempotency_key}));await h.check();
    assert.deepEqual(h.texts(),['Earlier, on WhatsApp','Earlier reply','Later, on WhatsApp','Later reply','Last','Uncertain'],'history decides once it holds the message');
  }finally{h.end();}
});
test('a later message in a chat with history also goes after an uncertain one',async()=>{
  const now=Date.now()/1000,h=await open();try{
    h.server.reply=()=>Promise.reject(failure(502));h.say('Uncertain');await tick();
    h.server.rows.push(row(3,'user','Before',{timestamp:now-60}),row(4,'assistant','Reply before',{timestamp:now+30}));await h.check();
    h.server.rows.push(row(5,'user','After',{timestamp:now+60}),row(6,'assistant','Reply after',{timestamp:now+61}));await h.check();
    assert.deepEqual(h.texts().slice(2),['Before','Reply before','Uncertain','After','Reply after']);
  }finally{h.end();}
});
test('a message that history puts before the first turn of an empty chat is shown there',async()=>{
  const h=await open({rows:[],run:{id:'r',session_id:'s',status:'running',input:'Ask here',created_at:1010}});try{
    await h.emit('done',{status:'completed',output:'Answer here',updated_at:1015});h.server.run=null;
    h.server.rows=[row(3,'user','On WhatsApp'),row(4,'assistant','Reply there'),row(10,'user','Ask here',{run_id:'r'}),row(11,'assistant','Answer here')];await h.check();await h.check();
    assert.deepEqual(h.texts(),['On WhatsApp','Reply there','Ask here','Answer here']);
  }finally{h.end();}
});
test('a message that history puts before a saved turn goes before its question, not into it',async()=>{
  const h=await open({rows:[row(3,'user','Asked here before',{run_id:'p'}),row(4,'assistant','Answered before')]});try{
    h.server.rows=[row(1,'user','On WhatsApp'),row(2,'assistant','Reply there'),row('journal:p:user','user','Asked here before',{run_id:'p',source:'journal',timestamp:1002.4}),row('journal:p:assistant','assistant','Answered before',{run_id:'p',source:'journal',timestamp:1004.6})];await h.check();
    assert.deepEqual(h.texts(),['On WhatsApp','Reply there','Asked here before','Answered before']);
  }finally{h.end();}
});
test('messages that cannot be linked to the chat on screen are announced, not dropped',async()=>{
  const h=await open();try{
    h.server.rows=[row(50,'user','Rewritten question'),row(51,'assistant','Rewritten answer')];await h.check();
    assert.match(h.doc.querySelector('.history-gap')?.textContent || '',/More new messages/);assert.deepEqual(h.texts(),['Saved question','Saved answer']);
  }finally{h.end();}
});
test('no check counts as done while a message was neither shown nor announced',async()=>{
  // Every mix of saved, copied, new and own messages, whole or partly loaded. This is the rule itself.
  const {trackSaved}=await import('../../frontend/outside-messages.mjs'),doc=new JSDOM('').window.document;
  let seed=7;const random=count=>{seed=seed*1103515245+12345&0x7fffffff;return (seed>>8)%count;};
  for(let round=0;round<600;round++){
    const messages=doc.createElement('div'),saved=trackSaved(messages),own=new Map(),sent=new Map(),oldest=random(3)?0:random(4),items=[],shown=new Set(),covered=new Set(),added=[];
    const element=(data,name)=>{const node=doc.createElement('article');node.className='message';node.textContent=name;Object.assign(node.dataset,data);messages.append(node);return node;};
    element({},'hint');let mine=null;
    for(let i=0,count=random(9);i<count;i++){
      const item=row(i+1,random(2)?'user':'assistant',['Yes','No',''][random(3)],{timestamp:1000+(i>>1)}),kind=random(4);
      if(item.role==='user')mine=null;
      if(i<oldest){items.push(item);covered.add(item);continue;}// the reader can load it from the top
      if(kind===0 && item.role==='user'){item.content=`Own ${i}`;mine=element({historyRun:`r${i}`},`own ${i}`);own.set(item.id,mine);covered.add(item);}
      else if(mine && item.role!=='user'){item.content=`Own answer ${i}`;covered.add(item);}
      else if(kind===1){saved.note(item);element({historyId:String(item.id)},`saved ${i}`);covered.add(item);if(random(2))item.id+=100;}
      else added.push(item);
      items.push(item);
    }
    for(let i=random(3);i>0;i--)sent.set(element({},'sent'),1000+random(6));
    const find=item=>own.get(item.id) || null,linked=saved.meets(items,find) || saved.size()===0;
    if(!linked)continue;// the chat says so instead, as the test above shows
    for(const {after,items:group} of saved.place(items,find,{oldest,sent}))for(const item of group){assert.ok(!shown.has(item),'once');assert.ok(after===null || after.parentElement===messages);shown.add(item);}
    // Rows that are equal in everything stand for each other, so they are counted.
    const counted=list=>[...list].map(item=>`${item.role}:${item.timestamp}:${item.content}`).sort();
    assert.deepEqual(counted(shown),counted(added),`round ${round}: ${JSON.stringify(items)}`);
  }
});
test('messages that cannot be drawn leave the notice, never a silent gap',async()=>{
  const h=await open();try{
    h.server.rows.push(row(3,'user','Fine'),row(4,'assistant','Reply'));
    const real=h.win.Element.prototype.after;h.win.Element.prototype.after=function(...nodes){if(nodes.some(node=>/Fine/.test(node.textContent)))throw new Error('Synthetic drawing failure');return real.apply(this,nodes);};
    await h.check();h.win.Element.prototype.after=real;await h.check();
    assert.ok(/Fine/.test(h.messages().textContent) || h.doc.querySelector('.history-gap'));
  }finally{h.end();}
});
