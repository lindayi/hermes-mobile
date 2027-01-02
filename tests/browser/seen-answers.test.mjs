// An answer counts as seen only when it is finished and its page is visible. Real UI, synthetic server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const waitFor=async(check,message)=>{for(let i=0;i<60 && !check();i++)await tick();assert.ok(check(),message);};

async function open(snapshot,{visible=true,fail=false,older=null}={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[],seen=[];
  let shown=visible,id=100;
  Object.defineProperty(doc,'visibilityState',{configurable:true,get:()=>shown?'visible':'hidden'});
  Object.defineProperty(doc,'hidden',{configurable:true,get:()=>!shown});
  win.EventSource=class {constructor(){this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){}};
  const app=await mountApp(doc,{clear(){},async request(path,options){
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'}],total:1};
    if(path.startsWith('/sessions/s/messages') && path.includes('&offset=') && older)return {offset:0,total:4,items:older,answered_run_id:'r'};
    if(path.startsWith('/sessions/s/messages'))return {offset:0,total:2,items:[{id:1,role:'user',content:'Ask',run_id:'r'},{id:2,role:'assistant',content:'Answer',timestamp:140}],...snapshot};
    if(path.endsWith('/seen')){seen.push([options?.method,path]);if(fail)throw Object.assign(new Error('synthetic outage'),{status:503});return {seen:'r'};}
    return {items:[]};
  }},win);
  doc.querySelector('.session-row').click();
  await waitFor(()=>doc.querySelector('.messages') && (!snapshot.run || doc.querySelector('.live-message')),'chat opens');
  await tick();await tick();
  return {doc,seen,
    async reopen(){doc.querySelector('[aria-label="Back to chats"]').click();await waitFor(()=>doc.querySelector('.session-row'),'list opens');doc.querySelector('.session-row').click();await waitFor(()=>doc.querySelector('.messages'),'chat reopens');await tick();await tick();},
    async show(value){shown=value;doc.dispatchEvent(new win.Event('visibilitychange'));await tick();},
    async emit(name,data){streams.at(-1).on[name]({data:JSON.stringify(data),lastEventId:String(++id)});await tick();},
    end(){app.destroy();win.close();}};
}
const last=status=>({answered_run_id:status==='completed'?'r':null,run:null,last_run:{id:'r',session_id:'s',status,input:'Ask',created_at:100,updated_at:140}});
const running={items:[],total:0,run:{id:'r',session_id:'s',status:'running',input:'Ask',created_at:100}};
const MARK=[['PUT','/runs/r/seen']];

test('opening a finished answer marks it seen once',async()=>{
  const h=await open(last('completed'));try{
    assert.deepEqual(h.seen,MARK);
    await h.show(false);await h.show(true);assert.deepEqual(h.seen,MARK,'returning does not repeat it');
  }finally{h.end();}
});

test('reopening the same answer does not mark it again, but a failed mark is tried again',async()=>{
  const h=await open(last('completed'));try{await h.reopen();assert.deepEqual(h.seen,MARK);}finally{h.end();}
  const failing=await open(last('completed'),{fail:true});try{await failing.reopen();assert.deepEqual(failing.seen,[...MARK,...MARK]);}finally{failing.end();}
});

test('a hidden page waits until it is visible',async()=>{
  const h=await open(last('completed'),{visible:false});try{
    assert.deepEqual(h.seen,[]);await h.show(true);assert.deepEqual(h.seen,MARK);
  }finally{h.end();}
});

test('a finished run that the page still gives as its own turn is seen when the chat opens',async()=>{
  const h=await open({items:[],total:0,run:{id:'r',session_id:'s',status:'completed',input:'Ask',output:'Answer',created_at:100,updated_at:140}});try{
    assert.deepEqual(h.seen,MARK);
  }finally{h.end();}
});

test('a live answer is seen when it finishes, not before',async()=>{
  const h=await open(running);try{
    await h.emit('delta',{text:'Part',observed_at:110});assert.deepEqual(h.seen,[]);
    await h.emit('done',{status:'completed',output:'Answer',updated_at:140});assert.deepEqual(h.seen,MARK);
  }finally{h.end();}
});

test('a live answer that finishes out of sight stays new until the reader returns',async()=>{
  const h=await open(running);try{
    await h.show(false);await h.emit('done',{status:'completed',output:'Answer',updated_at:140});assert.deepEqual(h.seen,[]);
    await h.show(true);assert.deepEqual(h.seen,MARK);
  }finally{h.end();}
});

test('leaving before the page is visible leaves the answer new',async()=>{
  const h=await open(last('completed'),{visible:false});
  h.end();await h.show(true);assert.deepEqual(h.seen,[]);
});

// Later WhatsApp or CLI turns can push the answer off the newest page.
const LATER=[{id:3,role:'user',content:'Later question'},{id:4,role:'assistant',content:'Later answer',timestamp:200}];
test('an answer outside the loaded page stays new until its page is loaded',async()=>{
  const h=await open({...last('completed'),answered_run_id:null,offset:2,total:4,items:LATER},{older:[{id:1,role:'user',content:'Ask',run_id:'r'},{id:2,role:'assistant',content:'Answer',timestamp:140}]});try{
    assert.deepEqual(h.seen,[],'the answer was never shown');
    [...h.doc.querySelectorAll('button')].find(node=>node.textContent==='Load older messages').click();
    await waitFor(()=>/Ask/.test(h.doc.querySelector('.messages').textContent),'older page loads');await tick();
    assert.deepEqual(h.seen,MARK);
  }finally{h.end();}
});

test('an equal answer from a later turn does not mark the run',async()=>{
  // Two turns can both answer "OK". Only the server knows which row belongs to the run.
  const run={...last('completed').last_run,output:'OK'},items=[{id:3,role:'user',content:'Later question'},{id:4,role:'assistant',content:'OK',timestamp:200}];
  const h=await open({run:null,last_run:run,answered_run_id:null,items});try{assert.deepEqual(h.seen,[]);}finally{h.end();}
  const asked=await open({run:null,last_run:run,answered_run_id:null,items:[{id:1,role:'user',content:'Ask',run_id:'r'}]});try{assert.deepEqual(asked.seen,[],'the question alone is not the answer');}finally{asked.end();}
});

test('an unconfirmed or missing run is not marked',async()=>{
  for(const snapshot of [last('unknown'),{run:null,last_run:null}]){
    const h=await open(snapshot);try{assert.deepEqual(h.seen,[]);}finally{h.end();}
  }
});

test('a failed request stays quiet and leaves the chat alone',async()=>{
  const h=await open(last('completed'),{fail:true});try{
    assert.deepEqual(h.seen,MARK);assert.doesNotMatch(h.doc.body.textContent,/synthetic outage/);assert.match(h.doc.querySelector('.messages').textContent,/Answer/);
  }finally{h.end();}
});
