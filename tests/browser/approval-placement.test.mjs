// An approval sits at the step that asked for it. Real UI over a synthetic browser and server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const waitFor=async(check,message)=>{for(let i=0;i<60 && !check();i++)await tick();assert.ok(check(),message);};
const approval=(id,extra={})=>({id,run_id:'r',request_id:`native-${id}`,session_id:'s',run_session_id:'s',status:'pending',
  title:`Run ${id}`,command:`echo ${id}`,target:'fixture',expires_at:4000000000,executable:true,choices:['once','deny'],...extra});

async function open({run,replay,approvals=[],stored=false,layout=false}={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/'}),win=dom.window,doc=win.document,streams=[];
  const server={approvals,detail:{},run:run || {id:'r',session_id:'s',status:'running',input:'Do it',created_at:1}};
  win.EventSource=class {constructor(){this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){}};
  if(stored)win.localStorage.setItem('hermes:owner:run:s','r');
  if(layout){
    // One message is 40px. A decision card is taller than the 100px follow margin.
    Object.defineProperty(win.HTMLElement.prototype,'scrollHeight',{get(){return this.classList.contains('messages')?400+this.querySelectorAll('.message,.tool-row,.tool-activity').length*40+this.querySelectorAll('.approval-card').length*300:0;}});
    Object.defineProperty(win.HTMLElement.prototype,'clientHeight',{get(){return 200;}});
  }
  const app=await mountApp(doc,{clear(){},async request(path,options={}){
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'}],total:1};
    if(path.startsWith('/sessions/s/messages'))return {items:[],total:0,offset:0,...(run && !stored?{run,tool_replay:replay}:{})};
    if(path==='/approvals')return {items:server.approvals,complete:true};
    if(path.startsWith('/approvals/'))return server.detail[path.split('/')[2]] || approval(path.split('/')[2]);
    if(path==='/runs' || path==='/runs/r')return server.run;
    return {items:[]};
  }},win);
  doc.querySelector('.session-row').click();await waitFor(()=>doc.querySelector('.messages'),'chat opens');
  let id=100;
  const emit=async(name,data,eventId=++id)=>{streams.at(-1).on[name]({data:JSON.stringify(data),lastEventId:String(eventId)});await tick();};
  // The visible order of steps in the live answer.
  const steps=()=>[...doc.querySelector('.live-message').children].flatMap(node=>
    node.matches('.approval-card')?[`approval ${node.dataset.approvalId}`]
      :node.matches('.tool-activity')?[...node.querySelector('.tool-rows').children].map(row=>`tool ${row.textContent.match(/read_file|terminal|web_search/)?.[0]}`)
      :node.matches('.activity-summary')?[`progress ${node.querySelector('.markdown').textContent}`]
      :node.matches('.message-body') && node.textContent?[`answer ${node.textContent}`]:[]);
  const card=name=>doc.querySelector(`[data-approval-id="${name}"]`);
  const send=async()=>{
    doc.querySelector('textarea').value='Do it';doc.querySelector('.composer').dispatchEvent(new win.Event('submit',{bubbles:true,cancelable:true}));
    await waitFor(()=>streams.length && doc.querySelector('.live-message'),'the run is tracked');
  };
  return {app,win,doc,server,streams,emit,steps,card,send,messages:()=>doc.querySelector('.messages'),
    end(){app.destroy();win.close();}};
}
const tool=(name,id,status='completed')=>({tool:name,tool_call_id:id,status});

test('a new send shows the approval after earlier work and before later work, and it stays there',async()=>{
  const h=await open();try{
    await h.send();
    await h.emit('tool',tool('read_file','1'));await h.emit('delta',{text:'Checking first.'});
    await h.emit('tool',tool('terminal','2','running'));
    h.server.approvals=[approval('a')];await h.emit('approval',approval('a'));
    assert.deepEqual(h.steps(),['tool read_file','progress Checking first.','tool terminal','approval a']);
    assert.equal(h.card('a').querySelectorAll('button:enabled').length,2);
    h.server.approvals=[];h.server.detail.a=approval('a',{status:'resolved',executable:false,choices:[]});
    await h.emit('status',{status:'running'});await waitFor(()=>h.card('a').querySelector('h3').textContent==='Resolved','decision recorded');
    await h.emit('tool',tool('terminal','2'));await h.emit('tool',tool('web_search','3'));
    await h.emit('delta',{text:'Now finishing.'});await h.emit('tool',tool('read_file','4'));
    await h.emit('done',{status:'completed',output:'All done',updated_at:9});
    assert.deepEqual(h.steps(),['tool read_file','progress Checking first.','tool terminal','approval a',
      'tool web_search','progress Now finishing.','tool read_file','answer All done']);
    assert.equal(h.doc.querySelectorAll('.approval-card').length,1);
  }finally{h.end();}
});

test('two approvals keep their request order around the work between them',async()=>{
  const h=await open();try{
    await h.send();h.server.approvals=[approval('a')];await h.emit('approval',approval('a'));
    await h.emit('tool',tool('terminal','1'));
    h.server.approvals=[approval('b'),approval('a')];await h.emit('approval',approval('b'));
    assert.deepEqual(h.steps(),['approval a','tool terminal','approval b']);
    h.win.dispatchEvent(new h.win.Event('focus'));await tick();await tick();
    assert.deepEqual(h.steps(),['approval a','tool terminal','approval b'],'a status refresh moves nothing');
  }finally{h.end();}
});

test('a status read that finds the approval before its event does not misplace it',async()=>{
  const h=await open();try{
    await h.send();await h.emit('tool',tool('read_file','1'));
    h.server.approvals=[approval('a')];await h.emit('status',{status:'waiting_for_approval'});
    await waitFor(()=>h.card('a'),'found by the status read');
    const button=h.card('a').querySelector('button.primary');button.focus();
    await h.emit('approval',approval('a'));
    assert.deepEqual(h.steps(),['tool read_file','approval a']);
    assert.equal(h.doc.activeElement,button,'the decision keeps focus');
    await h.emit('tool',tool('web_search','2'));
    assert.deepEqual(h.steps(),['tool read_file','approval a','tool web_search']);
  }finally{h.end();}
});

test('reopening mid-run restores each approval to its recorded step',async()=>{
  const at=(id,name,data)=>({id,name,data,observed_at:id});
  const replay={run_id:'r',cursor:9,approval_steps:[{id:3,approval_id:'a'},{id:7,approval_id:'b'}],events:[
    at(1,'tool',tool('read_file','1')),at(2,'delta',{text:'Before the first.'}),
    at(4,'tool',tool('terminal','2')),at(6,'commentary',{id:'c',text:'Between.'})]};
  const h=await open({run:{id:'r',session_id:'s',status:'waiting_for_approval',input:'Do it',created_at:1},replay,
    approvals:[approval('a'),approval('b')]});
  try{
    await waitFor(()=>h.card('b') && h.streams.length,'approvals load');
    const expected=['tool read_file','progress Before the first.','approval a','tool terminal','progress Between.','approval b'];
    assert.deepEqual(h.steps(),expected);
    await h.emit('approval',approval('a'),3);assert.deepEqual(h.steps(),expected,'a replayed event moves nothing');
    await h.emit('tool',tool('web_search','3'));assert.deepEqual(h.steps(),[...expected,'tool web_search']);
  }finally{h.end();}
});

test('replaying the whole run moves an early status result back to its real step',async()=>{
  const h=await open({stored:true,run:{id:'r',session_id:'s',status:'waiting_for_approval',created_at:1},approvals:[approval('a')]});
  try{
    await waitFor(()=>h.card('a') && h.streams.length,'the approval loads before the replay');
    await h.emit('tool',tool('read_file','1'));await h.emit('approval',approval('a'));await h.emit('tool',tool('terminal','2'));
    assert.deepEqual(h.steps(),['tool read_file','approval a','tool terminal']);
    assert.equal(h.doc.querySelectorAll('.approval-card').length,1);
  }finally{h.end();}
});

for(const early of [['b'],['b','a']])test(`a status read that finds ${early.join(' then ')} first still ends in request order after replay`,async()=>{
  const h=await open();try{
    await h.send();await h.emit('tool',tool('read_file','1'));
    h.server.approvals=early.map(id=>approval(id));await h.emit('status',{status:'waiting_for_approval'});
    await waitFor(()=>early.every(id=>h.card(id)),'found by the status read');
    h.server.approvals=[approval('a'),approval('b')];
    await h.emit('approval',approval('a'));await h.emit('approval',approval('b'));
    await waitFor(()=>h.card('a') && h.card('b'),'both cards load');
    assert.deepEqual(h.steps(),['tool read_file','approval a','approval b']);
    await h.emit('tool',tool('web_search','2'));
    assert.deepEqual(h.steps(),['tool read_file','approval a','approval b','tool web_search']);
  }finally{h.end();}
});

test('a reader at the bottom sees the decision and a reader who scrolled away is not moved',async()=>{
  const h=await open({layout:true});try{
    await h.send();const messages=h.messages();
    messages.scrollTop=messages.scrollHeight-messages.clientHeight;
    h.server.approvals=[approval('a')];await h.emit('approval',approval('a'));
    assert.ok(messages.scrollTop>=messages.scrollHeight-messages.clientHeight,'the buttons are in view');
    messages.scrollTop=5;h.server.approvals.push(approval('b'));await h.emit('approval',approval('b'));
    assert.ok(h.card('b'));assert.equal(messages.scrollTop,5);
  }finally{h.end();}
});

test('a status read keeps the bottom in view when it adds the decision',async()=>{
  const h=await open({layout:true});try{
    await h.send();const messages=h.messages();messages.scrollTop=messages.scrollHeight-messages.clientHeight;
    h.server.approvals=[approval('a')];await h.emit('status',{status:'waiting_for_approval'});await waitFor(()=>h.card('a'),'found');
    assert.ok(messages.scrollTop>=messages.scrollHeight-messages.clientHeight);
  }finally{h.end();}
});
