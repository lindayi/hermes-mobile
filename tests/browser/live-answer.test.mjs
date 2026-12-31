// A finished live answer reads the same as the reopened one. Real UI, synthetic server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const waitFor=async(check,message)=>{for(let i=0;i<60 && !check();i++)await tick();assert.ok(check(),message);};
const ANSWER='## Result\n\n**Bold** answer\nwrapped here.\n\n1. one\n2. two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nSee https://example.com/x.';

async function open(snapshot) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[],copied=[];
  win.EventSource=class {constructor(){this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){}};
  Object.defineProperty(win.navigator,'clipboard',{configurable:true,value:{writeText:async text=>{copied.push(text);}}});
  let background=[];
  const app=await mountApp(doc,{clear(){},async request(path){
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'}],total:1};
    if(path.startsWith('/sessions/s/messages'))return {offset:0,total:1,...snapshot};
    if(path.endsWith('/background'))return {items:background};
    return {items:[]};
  }},win);
  doc.querySelector('.session-row').click();await waitFor(()=>doc.querySelector('.messages') && (!snapshot.run || doc.querySelector('.live-message')),'chat opens');await tick();
  let id=100;
  return {doc,win,copied,live:()=>doc.querySelector('.live-message'),output:()=>doc.querySelector('.live-message .message-body'),
    progress:()=>[...doc.querySelectorAll('.activity-summary')].map(node=>node.querySelector('.markdown').textContent),
    async emit(name,data){streams.at(-1).on[name]({data:JSON.stringify(data),lastEventId:String(++id)});await tick();},
    async background(items){background=items;win.dispatchEvent(new win.Event('focus'));await waitFor(()=>doc.querySelectorAll('[data-background-id]').length===items.length,'background result');},
    end(){app.destroy();win.close();}};
}
const running=extra=>({items:[],run:{id:'r',session_id:'s',status:'running',input:'Ask',created_at:100},...extra});

test('a very long answer is moved into place without one argument per block',async()=>{
  const h=await open(running());try{
    const most={replaceChildren:0,append:0};
    for(const name of Object.keys(most)){const original=h.win.Element.prototype[name];h.win.Element.prototype[name]=function(...nodes){most[name]=Math.max(most[name],nodes.length);return original.apply(this,nodes);};}
    const paragraphs=Array.from({length:600},(_,i)=>`Paragraph ${i}`);
    await h.emit('done',{status:'completed',output:paragraphs.join('\n\n'),updated_at:140});
    assert.deepEqual([...h.output().children].map(node=>node.textContent),paragraphs);
    assert.ok(Math.max(...Object.values(most))<100,JSON.stringify(most));
  }finally{h.end();}
});

test('a finished live answer has the Markdown and Copy button of the reopened answer',async()=>{
  const reopened=await open({items:[{id:1,role:'user',content:'Ask'},{id:2,role:'assistant',content:ANSWER,timestamp:140}],run:null});
  const saved=reopened.doc.querySelector('.assistant-message'),expected=saved.querySelector('.markdown').innerHTML;
  assert.ok(saved.querySelector('.markdown table') && saved.querySelector('[aria-label="Copy message"]'));reopened.end();
  const h=await open(running());try{
    await h.emit('delta',{text:'**Bo',observed_at:110});assert.equal(h.live().querySelector('.message-copy'),null,'an unfinished answer has no Copy');
    await h.emit('delta',{text:'ld** ans',observed_at:111});assert.equal(h.output().textContent,'**Bold** ans');
    await h.emit('done',{status:'completed',output:ANSWER,updated_at:140});
    assert.equal(h.output().innerHTML,expected);assert.ok(h.output().classList.contains('markdown'));
    const copy=h.live().querySelectorAll('.message-author [aria-label="Copy message"]');assert.equal(copy.length,1);
    copy[0].click();await waitFor(()=>h.copied.length,'copied');assert.deepEqual(h.copied,[ANSWER]);
    assert.equal(h.output().dataset.historyTime,'140');
  }finally{h.end();}
});

test('a run opened after it finished renders its overlay answer the same way',async()=>{
  const h=await open({items:[],run:{id:'r',session_id:'s',status:'completed',input:'Ask',created_at:100,updated_at:140,output:'\n\n**Done** <img src=x>\n\n'},
    tool_replay:{run_id:'r',cursor:1,events:[{id:1,name:'delta',observed_at:110,data:{text:'**Draft**'}}]}});
  try{
    assert.equal(h.output().querySelector('strong').textContent,'Done');assert.equal(h.output().textContent,'Done <img src=x>');
    assert.equal(h.output().querySelector('img'),null);assert.equal(h.live().querySelectorAll('.message-copy').length,1);
  }finally{h.end();}
});

test('a run that stops without an answer keeps its readable draft and no empty Copy',async()=>{
  const h=await open(running());try{
    await h.emit('delta',{text:'\n\n**Partial** draft\n\n',observed_at:110});await h.emit('done',{status:'cancelled',updated_at:120});
    assert.equal(h.output().querySelector('strong').textContent,'Partial');assert.equal(h.output().dataset.historyTime,'110');
    assert.equal(h.live().querySelectorAll('.message-copy').length,1);
  }finally{h.end();}
  const empty=await open(running());try{
    await empty.emit('done',{status:'failed',updated_at:120});
    assert.equal(empty.output().textContent,'');assert.equal(empty.live().querySelector('.message-copy'),null);
  }finally{empty.end();}
});

test('streamed text never shows leading or trailing blank lines and keeps the ones between paragraphs',async()=>{
  const h=await open(running());try{
    const shown=[];
    for(const [text,observed_at] of [['\n\n',110],[' \nFirst',120],['\n',130],['\nSecond  ',140],['\n\n',150]]){await h.emit('delta',{text,observed_at});shown.push(h.output().textContent);}
    assert.deepEqual(shown,['','First','First','First\n\nSecond  ','First\n\nSecond  ']);
    assert.equal(h.output().dataset.historyTime,'120','the first visible text sets the time');
    await h.emit('tool',{tool:'read_file',tool_call_id:'1',status:'completed',observed_at:160});
    assert.deepEqual(h.progress(),['First\n\nSecond  ']);assert.equal(h.output().textContent,'');
    assert.doesNotMatch(h.doc.querySelector('.activity-preview').textContent,/^\s/);
    await h.emit('delta',{text:'\n\nNext',observed_at:170});await h.emit('tool',{tool:'terminal',tool_call_id:'2',status:'completed',observed_at:180});
    assert.deepEqual(h.progress(),['First\n\nSecond  ','Next']);
    assert.deepEqual([...h.doc.querySelectorAll('.activity-summary')].map(node=>node.dataset.historyTime),['120','170']);
  }finally{h.end();}
});

test('streaming that resumes after a running snapshot keeps the paragraph break between them',async()=>{
  for(const [output,delta,before,after] of [['First\n\n','Second','First','First\n\nSecond'],['\n\n','\nSecond','','Second'],['First','\n\nSecond','First','First\n\nSecond']]){
    const h=await open(running({run:{id:'r',session_id:'s',status:'running',input:'Ask',created_at:100,output}}));try{
      assert.equal(h.output().textContent,before);
      await h.emit('delta',{text:delta,observed_at:120});assert.equal(h.output().textContent,after);
      await h.emit('tool',{tool:'read_file',tool_call_id:'1',status:'completed',observed_at:130});
      // This card is rendered Markdown, so a kept break shows as separate paragraphs.
      const card=h.doc.querySelector('.activity-summary .markdown'),blocks=[...card.children].map(node=>node.textContent);
      assert.deepEqual(blocks.length?blocks:[card.textContent],after.split('\n\n'));
    }finally{h.end();}
  }
});

test('a split at a receipt keeps the exact boundary without blank edges on either side',async()=>{
  const h=await open(running());try{
    for(const [text,observed_at] of [['\n\nEARLIER',110],['\n\n',118],['\n',121],['LATER\n',130],['\n',140]])await h.emit('delta',{text,observed_at});
    await h.emit('tool',{tool:'read_file',tool_call_id:'1',status:'completed',observed_at:150});
    assert.deepEqual(h.progress(),['EARLIER\n\n\nLATER']);
    await h.background([{id:'b',kind:'background_result',source_event_id:'e',agent_context_state:'not_injected',title:'Background result',body:'x',created_at:120,event_at:120,session_id:'s',origin_session_id:'s',origin_run_id:'r'}]);
    assert.deepEqual(h.progress(),['EARLIER','LATER']);
    const card=h.doc.querySelector('[data-background-id="b"]');
    assert.equal(card.previousElementSibling.dataset.historyTime,'110');assert.equal(card.nextElementSibling.dataset.historyTime,'130');
  }finally{h.end();}
});

test('a result received during trailing blank lines follows the text instead of adding an empty card',async()=>{
  const h=await open(running());try{
    for(const [text,observed_at] of [['Only text',110],['\n\n',130]])await h.emit('delta',{text,observed_at});
    await h.emit('tool',{tool:'read_file',tool_call_id:'1',status:'completed',observed_at:150});
    await h.background([{id:'b',kind:'background_result',source_event_id:'e',agent_context_state:'not_injected',title:'Background result',body:'x',created_at:120,event_at:120,session_id:'s',origin_session_id:'s',origin_run_id:'r'}]);
    assert.deepEqual(h.progress(),['Only text']);
    assert.ok(h.doc.querySelector('.activity-summary').compareDocumentPosition(h.doc.querySelector('[data-background-id]')) & 4);
  }finally{h.end();}
});

test('saved Progress has no blank edges either',async()=>{
  const h=await open({items:[{id:1,role:'user',content:'Ask'},{id:2,role:'assistant',channel:'commentary',content:'\n\nSaved\n\nstep\n\n',observed_at:110,
    timed_chunks:[{text:'\n\n',observed_at:110},{text:'Saved\n\nstep',observed_at:120},{text:'\n\n',observed_at:130}]}],run:null});
  try{assert.deepEqual(h.progress(),['Saved\n\nstep']);}finally{h.end();}
});
