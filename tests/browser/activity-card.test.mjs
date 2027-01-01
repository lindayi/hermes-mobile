import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';
const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(r=>setTimeout(r,10));
async function fixture(items=[],run=null){
 const dom=new JSDOM('<div id="app"></div>',{url:'https://example.com/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[];
 class Events{constructor(){this.listeners={};streams.push(this);}addEventListener(n,f){this.listeners[n]=f;}emit(n,d,id=''){this.listeners[n]?.({data:JSON.stringify(d),lastEventId:id});}close(){}}
 win.EventSource=Events;
 const app=await mountApp(doc,{clear(){},async request(p){if(p==='/auth/me')return {user:{id:'fixture',status:'ready'}};if(p.startsWith('/sessions?'))return {items:[{id:'s',title:'Fixture'}],total:1};if(p.includes('/messages'))return {items,run};return {items:[]};}},win);
 [...doc.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='Fixture').click();await tick();
 return {doc,win,streams,app,close(){app.destroy();win.close();}};
}
const row=(name,status)=>({role:'tool',name,status,summary:`${name} detail`});
const rows=doc=>[...doc.querySelectorAll('.tool-preview')];
const outcomes={success:'',completed:'',failed:' (did not work)',cancelled:' (stopped)',unknown:' (result not known)'};
test('each saved step says its own outcome in words, in the recorded order',async()=>{
 const states=Object.keys(outcomes),h=await fixture(states.map((status,i)=>row(`tool${i}`,status)));
 try{
  assert.deepEqual(rows(h.doc).map(node=>node.dataset.status),states);
  assert.deepEqual(rows(h.doc).map(node=>node.textContent),states.map((status,i)=>`tool${i} tool${i} detail${outcomes[status]}`));
  for(const node of rows(h.doc))assert.ok(node.querySelector('.tool-status-symbol[aria-hidden=true] svg'));
 }finally{h.close();}
});
test('live steps keep their order, and a repeated event adds nothing',async()=>{
 const h=await fixture([{role:'user',content:'Latest turn'}],{id:'r',session_id:'s',status:'running',input:'Latest turn'});
 try{const e=h.streams[0],line=()=>h.doc.querySelector('.run-step').textContent;
  e.emit('tool',{name:'first',tool_call_id:'a',status:'failed',summary:'first detail'},'1');e.emit('tool',{name:'second',tool_call_id:'b',status:'running',summary:'second detail'},'2');e.emit('tool',{name:'third',tool_call_id:'c',status:'success',summary:'third detail'},'3');
  assert.equal(line(),'second second detail','the line says what still runs');
  e.emit('tool',{name:'second',tool_call_id:'b',status:'success'},'4');e.emit('tool',{name:'second',tool_call_id:'b',status:'success'},'4');
  assert.deepEqual(rows(h.doc).map(node=>node.dataset.tool),['first','second','third']);assert.equal(line(),'Working');assert.equal(h.doc.querySelector('.conversation-status').dataset.state,'running');
  e.emit('tool',{name:'fourth',tool_call_id:'d',status:'running',summary:'fourth detail'},'5');e.emit('done',{output:'Interrupted fixture'},'6');
  assert.deepEqual(rows(h.doc).map(node=>node.dataset.status),['failed','success','success','unknown'],'a step that never ended is not a success');
 }finally{h.close();}
});
test('saved and live steps use the canonical tool identity and the same words',async()=>{
 const h=await fixture([{role:'tool',name:'functions.read_file',summary:'read_file: docs/guide.md',status:'completed',duration:1.25}],{id:'r',session_id:'s',status:'running',input:'Fixture'});
 try{
  const e=h.streams[0];e.emit('tool',{name:'functions.web_search',tool_call_id:'web',status:'running',summary:'web_search: Toronto weather'},'1');
  assert.equal(h.doc.querySelector('.run-step').textContent,'Searching the web for Toronto weather');
  e.emit('tool',{name:'functions.web_search',tool_call_id:'web',status:'completed',duration:0.5},'2');
  assert.deepEqual(rows(h.doc).map(node=>[node.dataset.tool,node.textContent]),[['read_file','Read docs/guide.md'],['web_search','Searched the web for Toronto weather']]);
 }finally{h.close();}
});
