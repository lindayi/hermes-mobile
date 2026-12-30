// The jump button counts what arrived below a reader who left the bottom. Real UI, synthetic server and scroll sizes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,25));
const saved=Array.from({length:4},(_,i)=>({id:i+10,role:i%2?'assistant':'user',content:`Saved ${i}`,timestamp:100+i}));

async function open(snapshot) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[];
  win.EventSource=class {constructor(){this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){}};
  let background=[];
  const app=await mountApp(doc,{clear(){},async request(path){
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'}],total:1};
    if(path.startsWith('/sessions/s/messages'))return path.includes('latest=true')?snapshot:snapshot.older;
    if(path.endsWith('/background'))return {items:background};
    return {items:[]};
  }},win);
  doc.querySelector('.session-row').click();await tick();await tick();
  const messages=doc.querySelector('.messages'),size={height:2000,top:1500,view:500};let id=100;
  Object.defineProperty(messages,'scrollHeight',{configurable:true,get:()=>size.height});
  Object.defineProperty(messages,'clientHeight',{configurable:true,get:()=>size.view});
  Object.defineProperty(messages,'scrollTop',{configurable:true,get:()=>size.top,set(value){size.top=Math.max(0,Math.min(value,size.height-size.view));}});
  const h={doc,win,messages,size,jump:()=>doc.querySelector('.jump-latest'),shown:()=>!!h.jump() && !h.jump().hidden,label:()=>h.jump().getAttribute('aria-label'),
    async to(top){size.top=top;messages.dispatchEvent(new win.Event('scroll'));await tick();},
    async emit(name,data){streams.at(-1).on[name]({data:JSON.stringify(data),lastEventId:String(++id)});await tick();},
    async background(items){background=items;win.dispatchEvent(new win.Event('focus'));await tick();await tick();},
    end(){app.destroy();win.close();}};
  await h.to(1500);return h;
}
const running=()=>({items:saved,offset:0,total:4,run:{id:'r',session_id:'s',status:'running',input:'Ask',created_at:200}});

test('the button shows only away from the bottom and counts only new messages',async()=>{
  const h=await open(running());try{
    assert.ok(h.jump(),'a real button exists');assert.equal(h.jump().tagName,'BUTTON');assert.equal(h.shown(),false);
    await h.emit('commentary',{id:'a',text:'Seen at the bottom',observed_at:201});assert.equal(h.shown(),false);
    await h.to(300);assert.equal(h.shown(),true);assert.equal(h.label(),'Jump to latest','nothing new yet');
    await h.emit('tool',{tool:'terminal',tool_call_id:'1',status:'completed',observed_at:202});assert.equal(h.label(),'Jump to latest','a tool step is not a message');
    await h.emit('commentary',{id:'b',text:'First new',observed_at:203});assert.equal(h.label(),'Jump to latest, 1 new message');
    await h.emit('delta',{text:'The ans',observed_at:204});await h.emit('delta',{text:'wer',observed_at:205});assert.equal(h.label(),'Jump to latest, 2 new messages','streaming counts once');
    assert.equal(h.size.top,300,'the reader was never moved');
    h.jump().click();await tick();assert.equal(h.size.top,1500);assert.equal(h.shown(),false);
    await h.to(200);assert.equal(h.label(),'Jump to latest','the count starts again');
  }finally{h.end();}
});

test('older messages and split progress are not new',async()=>{
  const h=await open({...running(),offset:1,total:5,older:{items:[{id:1,role:'user',content:'Oldest',timestamp:50}],offset:0,total:5}});try{
    await h.emit('delta',{text:'Early ',observed_at:210});await h.emit('delta',{text:'late',observed_at:220});await h.emit('tool',{tool:'terminal',tool_call_id:'1',status:'running',observed_at:221});
    await h.to(300);[...h.doc.querySelectorAll('button')].find(node=>node.textContent==='Load older messages').click();await tick();await tick();
    assert.match(h.messages.textContent,/Oldest/);assert.equal(h.label(),'Jump to latest');
    await h.background([{id:'b',kind:'background_result',session_id:'s',agent_context_state:'not_injected',source_event_id:'b',title:'Job',body:'Report',created_at:215,event_at:215,origin_session_id:'s',origin_run_id:'r',origin_message_id:null}]);
    assert.equal(h.doc.querySelectorAll('.live-message .activity-summary').length,2,'the progress was split');
    assert.equal(h.label(),'Jump to latest, 1 new message','only the report is new');
  }finally{h.end();}
});

test('a keyboard press leaves focus in the chat, a pointer press leaves it in the message box',async()=>{
  const h=await open(running());try{
    await h.to(300);h.jump().focus();h.jump().click();await tick();assert.equal(h.doc.activeElement,h.messages);
    await h.to(300);const box=h.doc.querySelector('textarea');box.focus();assert.equal(h.messages.hasAttribute('tabindex'),false);
    const press=new h.win.MouseEvent('mousedown',{bubbles:true,cancelable:true});h.jump().dispatchEvent(press);assert.equal(press.defaultPrevented,true,'the on-screen keyboard stays open');
    h.jump().click();await tick();assert.equal(h.doc.activeElement,box);
  }finally{h.end();}
});
