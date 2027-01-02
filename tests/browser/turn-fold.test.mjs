// A finished turn reads as one line and an answer, live and after reopening. Real UI, synthetic server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,15));

async function open(snapshot,older) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[];
  win.EventSource=class {constructor(){this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){}};
  let background=[],approvals=[];
  const app=await mountApp(doc,{clear(){},async request(path){
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'}],total:1};
    if(path.startsWith('/sessions/s/messages'))return path.includes('latest=true')?{offset:0,total:1,...snapshot}:older;
    if(path.endsWith('/background'))return {items:background};
    if(path==='/approvals')return {items:approvals,complete:true};
    if(path.startsWith('/approvals/'))return approvals[0];
    return {items:[]};
  }},win);
  doc.querySelector('.session-row').click();for(let i=0;i<4;i++)await tick();
  let id=100;const h={doc,win,messages:doc.querySelector('.messages'),live:()=>doc.querySelector('.live-message'),
    lines:()=>[...doc.querySelectorAll('.turn-fold button')],each:(at=0)=>doc.querySelectorAll('.turn-kinds>button')[at].click(),labels:()=>h.lines().map(line=>line.textContent.trim()),expanded:()=>h.lines().map(line=>line.getAttribute('aria-expanded')),
    steps:()=>[...doc.querySelectorAll('.tool-activity:not([hidden]),.activity-summary')],folded:node=>!!node.closest('[data-step-folded]'),
    // What a reader sees, in order.
    seen:()=>[...doc.querySelectorAll('.turn-fold,.tool-activity:not([hidden]),.activity-summary,.background-result,.approval-card,.clarification-card,.message .markdown,.message-body')]
      .filter((node,i,all)=>!h.folded(node) && node.textContent.trim() && !all.some(other=>other!==node && other.contains(node))).map(node=>node.matches('.turn-fold')?`[${node.textContent.trim()}]`:node.matches('.markdown,.message-body')?node.textContent.trim():node.className.split(' ').find(name=>/tool-activity|activity-summary|background-result|approval-card|clarification-card/.test(name))),
    async emit(name,data){streams.at(-1).on[name]({data:JSON.stringify(data),lastEventId:String(++id)});await tick();},
    async background(items){background=items;win.dispatchEvent(new win.Event('focus'));await tick();await tick();},
    async approve(item){approvals=[item];await h.emit('approval',item);await tick();},
    async older(){[...doc.querySelectorAll('button')].find(node=>node.textContent==='Load older messages').click();await tick();await tick();},
    end(){app.destroy();win.close();}};
  return h;
}
const running=extra=>({items:[],run:{id:'r',session_id:'s',status:'running',input:'Ask',created_at:100},...extra});
const tool=(id,extra={})=>({tool:'terminal',tool_call_id:id,status:'completed',observed_at:110,...extra});
async function work(h){await h.emit('delta',{text:'Looking.',observed_at:105});await h.emit('tool',tool('1'));await h.emit('commentary',{id:'c',text:'Nearly there',observed_at:120});await h.emit('tool',tool('2',{observed_at:130}));await h.emit('delta',{text:'The answer',observed_at:150});}
const done={status:'completed',output:'The answer',updated_at:163};
const call=id=>({id,function:{name:'terminal',arguments:'{}'}}),row=(id,extra)=>({id,timestamp:100+id,...extra});
const savedTurn=(user={},answer={})=>[row(1,{role:'user',content:'Ask',timestamp:100,run_id:'r',...user}),
  row(2,{role:'assistant',content:'Looking.',tool_calls:[call('1')],timestamp:105}),row(3,{role:'tool',tool_call_id:'1',name:'terminal',status:'success',content:'ok',timestamp:110}),
  row(4,{role:'assistant',content:'',tool_calls:[call('2')],timestamp:120}),row(5,{role:'tool',tool_call_id:'2',name:'terminal',status:'success',content:'ok',timestamp:130}),
  row(6,{role:'assistant',content:'The answer',timestamp:162.4,...answer})];
const recorded={run_status:'completed',run_created_at:100,run_updated_at:163};

test('steps fold into one line when the turn finishes, and open on a tap',async()=>{
  const h=await open(running());try{
    await work(h);assert.deepEqual(h.labels(),[],'a running turn is never folded');assert.ok(h.steps().every(step=>!h.folded(step)));
    await h.emit('done',done);
    assert.deepEqual(h.seen(),['Ask','[Worked for 1m 3s · 2 steps]','The answer']);assert.deepEqual(h.expanded(),['false']);
    h.lines()[0].click();assert.deepEqual(h.expanded(),['true']);assert.ok(h.steps().every(h.folded),'the count comes first');h.each();assert.equal(h.steps().length,4);assert.ok(h.steps().every(step=>!h.folded(step)));
    assert.deepEqual(h.seen(),['Ask','[Worked for 1m 3s · 2 steps]','activity-summary','tool-activity','activity-summary','tool-activity','The answer']);
    h.lines()[0].click();assert.deepEqual(h.expanded(),['false']);assert.ok(h.steps().every(h.folded));
  }finally{h.end();}
});

test('the same turn looks the same after reopening, from replay and from saved history',async()=>{
  const events=[['delta',{text:'Looking.'},105],['tool',tool('1'),110],['tool',tool('2'),130]].map(([name,data,observed_at],i)=>({id:i+1,name,data,observed_at}));
  for(const snapshot of [
    {items:[],run:{id:'r',session_id:'s',status:'completed',input:'Ask',created_at:100,updated_at:163,output:'The answer'},tool_replay:{run_id:'r',cursor:3,events}},
    {items:savedTurn(recorded),run:null},
  ]){const h=await open(snapshot);try{assert.deepEqual(h.seen(),['Ask','[Worked for 1m 3s · 2 steps]','The answer']);assert.deepEqual(h.expanded(),['false']);
    h.lines()[0].click();h.each();assert.equal(h.seen().at(-1),'The answer');assert.ok(h.seen().length>4);}finally{h.end();}}
});

test('a duration uses recorded times only',async()=>{
  for(const [user,answer,label] of [
    [{},{},'Worked for 1m 2s · 2 steps'],[{},{timestamp:undefined},'Finished 2 steps'],[{timestamp:undefined},{},'Finished 2 steps'],
    [{timestamp:162.4},{},'Finished 2 steps'],[{},{timestamp:90},'Finished 2 steps'],
    [{run_status:'completed',run_created_at:100,run_updated_at:3825},{},'Worked for 1h 2m · 2 steps'],[{run_status:'completed',run_created_at:100,run_updated_at:100.2},{},'Worked for less than 1s · 2 steps'],
  ]){const h=await open({items:savedTurn(user,answer),run:null});try{assert.deepEqual(h.labels(),[label],JSON.stringify([user,answer]));}finally{h.end();}}
  const h=await open(running());try{await work(h);await h.emit('done',{status:'completed',output:'The answer'});assert.deepEqual(h.labels(),['Finished 2 steps']);}finally{h.end();}
});

for(const end of [{status:'cancelled'},{status:'stopped'},{status:'unknown'},{status:'completed',output:'  '}])test(`a turn that ended ${end.status}${end.output?' without an answer':''} keeps its steps in view`,async()=>{
  const h=await open(running());try{await h.emit('tool',tool('1'));await h.emit('done',{output:'Partial',updated_at:163,...end});assert.deepEqual(h.labels(),[]);assert.ok(h.steps().length && h.steps().every(step=>!h.folded(step)));}finally{h.end();}
  const saved=await open({items:savedTurn({...recorded,run_status:end.status},end.output?{content:end.output}:{}),run:null});
  try{assert.deepEqual(saved.labels(),[]);assert.ok(saved.steps().every(step=>!saved.folded(step)));}finally{saved.end();}
});
test('a saved turn without a final answer is not folded',async()=>{
  const h=await open({items:savedTurn().slice(0,5),run:null});try{assert.deepEqual(h.labels(),[]);assert.ok(h.steps().every(step=>!h.folded(step)));}finally{h.end();}
});
test('a failed step is counted inside the line, not on it',async()=>{
  const h=await open(running());try{await h.emit('tool',tool('1',{status:'failed'}));await h.emit('done',done);assert.deepEqual(h.labels(),['Worked for 1m 3s · 1 step']);
    const kinds=h.doc.querySelector('.turn-kinds');assert.equal(kinds.hidden,true);h.lines()[0].click();assert.equal(kinds.hidden,false);assert.match(kinds.textContent,/1 step did not work/);
  }finally{h.end();}
});

const readers={
  'opened the earlier steps':async h=>{for(const id of ['3','4'])await h.emit('tool',tool(id,{observed_at:150}));h.doc.querySelector('.steps-earlier').click();},
  'is selecting step text':h=>{const node=h.doc.querySelector('.activity-summary .markdown');h.win.getSelection().selectAllChildren(node);},
  'has focus in a step':h=>{const node=h.doc.querySelector('.activity-summary');node.tabIndex=-1;node.focus();},
};
for(const [name,act] of Object.entries(readers))test(`the steps stay open when the reader ${name}`,async()=>{
  const h=await open(running());try{await work(h);await act(h);await tick();await h.emit('done',done);
    assert.match(h.labels()[0],/^Worked for 1m 3s · [24] steps$/);assert.deepEqual(h.expanded(),['true']);assert.ok(h.steps().every(step=>!h.folded(step)));
  }finally{h.end();}
});

const report=(id,at)=>({id,kind:'background_result',session_id:'s',agent_context_state:'not_injected',source_event_id:id,title:'Job',body:'Report',created_at:at,event_at:at,origin_session_id:'s',origin_run_id:'r',origin_message_id:null});
test('decisions, questions and background results stay in view and in place',async()=>{
  const h=await open(running());try{
    await h.emit('tool',tool('1'));
    await h.approve({id:'a',run_id:'r',request_id:'n',session_id:'s',run_session_id:'s',status:'pending',title:'Run',command:'x',target:'y',expires_at:4000000000,executable:true,choices:['once','deny']});
    await h.emit('clarification',{run_id:'r',session_id:'s',question_id:'a'.repeat(32),question:'Which one?',status:'answered',answer:'This',updated_at:125,created_at:124});
    await h.emit('delta',{text:'Before ',observed_at:130});await h.emit('delta',{text:'after',observed_at:140});await h.emit('tool',tool('2',{observed_at:145}));await h.emit('done',done);
    assert.deepEqual(h.seen(),['Ask','[Worked for 1m 3s · 2 steps]','approval-card','clarification-card','The answer']);
    await h.background([report('b',135)]);
    assert.deepEqual(h.seen(),['Ask','[Worked for 1m 3s · 2 steps]','approval-card','clarification-card','background-result','The answer'],'a late split joins the fold');
    h.lines()[0].click();const parts=[...h.live().children].map(node=>node.querySelector?.('.markdown')?.textContent || '');
    assert.ok(parts.findIndex(text=>text==='Before ')<parts.findIndex(text=>text.includes('Report')) && parts.findIndex(text=>text.includes('Report'))<parts.findIndex(text=>text==='after'));
  }finally{h.end();}
});
test('a background result in a saved turn keeps its place and its exact label',async()=>{
  const h=await open({items:savedTurn(recorded),run:null});try{await h.background([report('b',115)]);
    assert.deepEqual(h.seen(),['Ask','[Worked for 1m 3s · 2 steps]','background-result','The answer']);
    assert.equal(h.doc.querySelector('.background-placement').hidden,true,'the line is not a turn segment');
    h.lines()[0].click();const order=[...h.messages.children],card=h.doc.querySelector('.background-result');
    assert.ok(order.indexOf(card)>order.indexOf(h.steps()[0]) && order.indexOf(card)<order.indexOf(h.steps().at(-1)));
  }finally{h.end();}
});

test('work started by a subagent result has its own line and time',async()=>{
  const more=savedTurn().slice(1).map(item=>({...item,id:item.id+20,timestamp:item.timestamp+7200,...(item.id===6?{content:'Follow-up'}:{})}));
  const h=await open({items:[...savedTurn(recorded),row(8,{role:'tool',kind:'delegation',name:'delegate_task',status:'success',content:'Report',timestamp:7300}),...more],run:null});try{
    assert.deepEqual(h.labels(),['Worked for 1m 3s · 2 steps','Worked for 1m 2s · 2 steps'],'waiting for the subagent is not work');
    assert.ok(!h.folded(h.doc.querySelector('.delegation-result')));assert.ok(h.steps().every(h.folded));
  }finally{h.end();}
});

test('loading older messages folds whole older turns but not steps already on screen',async()=>{
  const older=savedTurn(recorded).map(item=>({...item,id:item.id-20,run_id:item.run_id && 'old'}));
  const seam=savedTurn(recorded);
  const h=await open({items:seam.slice(2),run:null,offset:8,total:12},{items:[...older,...seam.slice(0,2)],offset:0,total:12});try{
    assert.deepEqual(h.labels(),[],'the start of this turn is not loaded');await h.older();
    assert.deepEqual(h.expanded(),['false','true']);assert.deepEqual(h.labels(),['Worked for 1m 3s · 2 steps','Worked for 1m 3s · 2 steps']);
  }finally{h.end();}
});

test('loading the start of a stopped turn keeps its earlier steps behind one line',async()=>{
  const jobs=Array.from({length:8},(_,i)=>row(i+2,{role:'tool',tool_call_id:`j${i}`,name:'terminal',summary:`terminal: job ${i}`,status:'success',content:'ok'})),start=row(1,{role:'user',content:'Ask',run_id:'r',run_status:'cancelled'});
  for(const opened of [false,true]){
    const h=await open({items:jobs.slice(3),run:null,offset:4,total:9},{items:[start,...jobs.slice(0,3)],offset:0,total:9});try{
      const shown=()=>[...h.doc.querySelectorAll('.tool-preview')].filter(node=>!node.closest('[data-step-earlier]')).length,line=()=>h.doc.querySelector('.steps-earlier');
      assert.equal(shown(),3);assert.equal(line().textContent,'2 earlier steps');if(opened)line().click();
      await h.older();assert.equal(h.doc.querySelectorAll('.steps-earlier').length,1);assert.equal(line().textContent,'5 earlier steps');
      assert.equal(shown(),opened?8:3);assert.equal(line().getAttribute('aria-expanded'),String(opened));
    }finally{h.end();}
  }
});

test('keyboard focus on the earlier steps moves to the line that replaces them',async()=>{
  const live=await open(running());try{
    for(let i=0;i<5;i++)await live.emit('tool',tool(String(i)));
    live.doc.querySelector('.steps-earlier').focus();await live.emit('done',done);
    assert.equal(live.doc.querySelector('.steps-earlier'),null);assert.equal(live.doc.activeElement,live.lines()[0]);
  }finally{live.end();}
  const jobs=Array.from({length:8},(_,i)=>row(i+2,{role:'tool',tool_call_id:`j${i}`,name:'terminal',summary:`terminal: job ${i}`,status:'success',content:'ok'}));
  const saved=await open({items:jobs.slice(3),run:null,offset:4,total:9},{items:[row(1,{role:'user',content:'Ask',run_id:'r',run_status:'cancelled'}),...jobs.slice(0,3)],offset:0,total:9});try{
    saved.doc.querySelector('.steps-earlier').focus();await saved.older();
    assert.equal(saved.doc.activeElement,saved.doc.querySelector('.steps-earlier'));
  }finally{saved.end();}
});

test('a failed run says so in the chat, live and after reopening, and its steps fold',async()=>{
  const lines=h=>[...h.doc.querySelectorAll('.turn-failed>p')].map(node=>node.textContent);
  const live=await open(running());try{
    await live.emit('tool',tool('1'));assert.deepEqual(lines(live),[]);
    await live.emit('done',{status:'failed',error:'The model did not answer.',updated_at:163});
    assert.deepEqual(lines(live),['This request failed. The model did not answer.']);assert.deepEqual(live.labels(),['Worked for 1m 3s · 1 step']);assert.ok(live.steps().every(live.folded));
  }finally{live.end();}
  const saved=await open({items:[...savedTurn({run_status:'failed',run_created_at:100,run_updated_at:163}).slice(0,3),row(7,{role:'user',content:'Next',timestamp:200})],run:null});try{
    assert.deepEqual(lines(saved),['This request failed.']);
    const line=saved.doc.querySelector('.turn-failed'),next=[...saved.doc.querySelectorAll('.user-message')].at(-1);
    assert.ok(line.compareDocumentPosition(next)&4,'it belongs to its own turn, before the next question');
  }finally{saved.end();}
});

test('a completed or stopped run has no failure line, also when one of its steps failed',async()=>{
  for(const status of ['completed','cancelled','unknown']){
    const h=await open(running());try{await h.emit('tool',tool('1',{status:'failed'}));await h.emit('done',{...done,status});assert.equal(h.doc.querySelector('.turn-failed'),null,status);}finally{h.end();}
  }
});
