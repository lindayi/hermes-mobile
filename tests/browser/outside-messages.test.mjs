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
    h.doc.querySelector('[data-view=inbox]').click();await tick();h.server.hold=null;release();await tick();await tick();assert.doesNotMatch(h.doc.body.textContent,/Too late/);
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
