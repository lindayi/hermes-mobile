// The steps of a turn are plain lines, and one line above the message box says what runs now.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,15));
const words=node=>node?.textContent.replace(/\s+/g,' ').trim();

async function open(snapshot) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[],posts=[];
  win.EventSource=class {constructor(){this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){}};
  const app=await mountApp(doc,{clear(){},async request(path,options={}){
    if(options.method==='POST')posts.push(path);
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'}],total:1};
    if(path.startsWith('/sessions/s/messages'))return {offset:0,total:1,...snapshot};
    if(path==='/approvals')return {items:[],complete:true};
    return {items:[]};
  }},win);
  doc.querySelector('.session-row').click();for(let i=0;i<4;i++)await tick();
  let id=100;const hidden=node=>!!node.closest('[hidden],[data-step-folded],[data-step-earlier]');
  return {doc,win,posts,box:doc.querySelector('.composer textarea'),messages:doc.querySelector('.messages'),
    rows:()=>[...doc.querySelectorAll('.messages .tool-preview')].filter(node=>!hidden(node)).map(words),
    notes:()=>[...doc.querySelectorAll('.messages .activity-summary')].filter(node=>!hidden(node)).map(words),
    earlier:()=>doc.querySelector('.steps-earlier:not([hidden])'),line:()=>doc.querySelector('.run-line:not([hidden])'),
    press(name){const node=[...doc.querySelectorAll('button')].find(item=>words(item)===name && !hidden(item));assert.ok(node,`no button ${name}`);node.click();},
    async emit(name,data){streams.at(-1).on[name]({data:JSON.stringify(data),lastEventId:String(++id)});await tick();},
    end(){app.destroy();win.close();}};
}
const running=()=>({items:[],run:{id:'r',session_id:'s',status:'running',input:'Ask',created_at:100}});
const step=(n,summary,extra={})=>({tool:summary.split(':')[0],tool_call_id:String(n),status:'completed',summary,observed_at:100+n,...extra});
const note=(n,text)=>({id:`c${n}`,text,observed_at:100+n});
const call=(id,name,summary)=>({id,summary,function:{name,arguments:'{}'}});

test('a running turn shows its last three steps as plain lines',async()=>{
  const h=await open(running());try{
    await h.emit('tool',step(1,'read_file: guide.md'));await h.emit('tool',step(2,'terminal: ls'));
    assert.deepEqual(h.rows(),['Read guide.md','Ran ls']);assert.equal(h.earlier(),null);
    await h.emit('tool',step(3,'patch: gallery.css'));await h.emit('tool',step(4,'terminal: send mail',{status:'failed'}));
    await h.emit('tool',step(5,'terminal: git status + 3 commands',{status:'running'}));
    assert.deepEqual(h.rows(),['Edited gallery.css','Ran send mail (did not work)','Running git status + 3 commands']);
    assert.equal(words(h.earlier()),'2 earlier steps');assert.equal(h.earlier().getAttribute('aria-expanded'),'false');
    assert.equal(h.messages.querySelector('.tool-activity summary'),null,'no card around the steps');
  }finally{h.end();}
});
test('earlier steps open in place and a new step does not close them',async()=>{
  const h=await open(running());try{
    for(let n=1;n<=5;n++)await h.emit('tool',step(n,`terminal: job ${n}`));
    h.earlier().click();assert.equal(h.rows().length,5);assert.equal(h.earlier().getAttribute('aria-expanded'),'true');
    await h.emit('tool',step(6,'terminal: job 6'));assert.equal(h.rows().length,6);assert.equal(words(h.earlier()),'3 earlier steps');
    h.earlier().click();assert.deepEqual(h.rows(),['Ran job 4','Ran job 5','Ran job 6']);
  }finally{h.end();}
});
test('notes are plain text, and the newest one always shows',async()=>{
  const h=await open(running());try{
    await h.emit('commentary',note(1,'First note'));await h.emit('tool',step(2,'terminal: a'));
    await h.emit('commentary',note(3,'Second note'));for(let n=4;n<=7;n++)await h.emit('tool',step(n,`terminal: b${n}`));
    assert.deepEqual(h.notes(),['Second note']);h.earlier().click();assert.deepEqual(h.notes(),['First note','Second note']);
    assert.equal(h.messages.querySelector('.activity-summary summary,.activity-summary time'),null);
  }finally{h.end();}
});
test('one line above the message box has the current step, the time and Stop',async()=>{
  const h=await open(running());try{
    await h.emit('tool',step(1,'terminal: du -sh photos',{status:'running'}));
    const line=h.line();assert.ok(line);assert.equal(h.messages.contains(line),false,'it does not scroll away');
    assert.ok(line.compareDocumentPosition(h.doc.querySelector('.composer'))&4);
    assert.match(words(line),/Running du -sh photos/);assert.match(words(line.querySelector('.run-time')),/\d+[smh]/);
    assert.ok(line.querySelector('[aria-label="Stop run"]'));assert.equal(h.doc.querySelector('.live-activity-heading'),null);
    await h.emit('status',{status:'waiting_for_approval'});assert.match(words(h.line()),/Paused/);assert.ok(h.line().querySelector('[aria-label="Stop run"]'));
    await h.emit('status',{status:'running'});assert.doesNotMatch(words(h.line()),/Paused/);
    await h.emit('done',{status:'completed',output:'The answer',updated_at:163});assert.equal(h.line(),null);
  }finally{h.end();}
});
test('a finished turn opens to its kinds of steps, then to each step, live and reopened',async()=>{
  const items=[{id:1,role:'user',content:'Ask',timestamp:100,run_id:'r',run_status:'completed',run_created_at:100,run_updated_at:163},
    {id:2,role:'assistant',content:'A note',tool_calls:[call('1','patch','patch: a.css')],timestamp:101},{id:3,role:'tool',tool_call_id:'1',name:'patch',summary:'patch: a.css',status:'success',content:'ok',timestamp:102},
    {id:4,role:'assistant',content:'',tool_calls:[call('2','terminal','terminal: ls')],timestamp:103},{id:5,role:'tool',tool_call_id:'2',name:'terminal',summary:'terminal: ls',status:'success',content:'ok',timestamp:104},
    {id:6,role:'assistant',content:'The answer',timestamp:162}];
  for(const saved of [false,true]){
    const h=await open(saved?{items,run:null}:running());try{
      if(!saved){await h.emit('delta',{text:'A note',observed_at:101});await h.emit('tool',step(2,'patch: a.css'));await h.emit('tool',step(4,'terminal: ls'));await h.emit('done',{status:'completed',output:'The answer',updated_at:163});}
      assert.deepEqual(h.rows(),[]);h.press('Worked for 1m 3s · 2 steps');
      assert.deepEqual(h.rows(),[]);assert.match(words(h.doc.querySelector('.turn-kinds:not([hidden])')),/Ran 1 command ?Changed 1 file/);
      h.press('Show each step');assert.deepEqual(h.rows(),['Edited a.css','Ran ls']);assert.match(words(h.messages),/A note/);
      h.press('Hide the steps');assert.deepEqual(h.rows(),[]);
    }finally{h.end();}
  }
});
test('a saved note looks like a live one, without a date or Copy, and the answer keeps both',async()=>{
  const items=[{id:1,role:'user',content:'Ask',timestamp:100,run_id:'r',run_status:'completed',run_created_at:100,run_updated_at:163},
    {id:2,role:'assistant',content:'A note',tool_calls:[call('1','patch','patch: a.css')],timestamp:101},{id:3,role:'tool',tool_call_id:'1',name:'patch',summary:'patch: a.css',status:'success',content:'ok',timestamp:102},
    {id:4,role:'assistant',content:'The answer',timestamp:162}];
  const h=await open({items,run:null});try{
    h.press('Worked for 1m 3s · 1 step');h.press('Show each step');
    const [note,answer]=['A note','The answer'].map(text=>[...h.messages.children].find(node=>node.textContent.includes(text)));
    assert.equal(note.querySelector('time,button'),null);assert.equal(note.dataset.historyTime,'101','its time still places other results');
    assert.ok(answer.querySelector('time'));assert.ok(answer.querySelector('.message-copy'));
  }finally{h.end();}
});
test('a failed turn folds its steps, keeps its reason in view, and Try again only fills the box',async()=>{
  const h=await open(running());try{
    await h.emit('tool',step(1,'terminal: ls'));await h.emit('done',{status:'failed',error:'The mail server did not reply.',updated_at:163});
    assert.deepEqual(h.rows(),[]);assert.match(words(h.doc.querySelector('.turn-failed')),/This request failed\. The mail server did not reply\./);
    const before=h.posts.length;h.press('Try again');assert.equal(h.box.value,'Ask');
    h.box.value='My own text';h.box.dispatchEvent(new h.win.Event('input',{bubbles:true}));h.press('Try again');
    assert.equal(h.box.value,'My own text');assert.equal(h.posts.length,before,'nothing is sent');
  }finally{h.end();}
});
