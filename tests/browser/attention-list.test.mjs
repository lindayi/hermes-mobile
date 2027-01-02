// The session list says what needs the owner first, in words. Real UI, synthetic server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const waitFor=async(check,message)=>{for(let i=0;i<60 && !check();i++)await tick();assert.ok(check(),message);};
const now=Date.now()/1000,session=(id,status,extra={})=>({id,title:`Title ${id}`,source:'api_server',updated_at:now-60,run_status:status,run:{id:`run-${id}`,status},attention:{unread:false,step:null,started_at:now-120},...extra});

async function open(items) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,calls=[];
  win.EventSource=class {addEventListener(){}close(){}};
  const app=await mountApp(doc,{clear(){},async request(path,options={}){
    calls.push([options.method || 'GET',path]);
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items,total:items.length};
    if(path.includes('/messages'))return {items:[{id:1,role:'user',content:'Ask'}],offset:0,total:1,run:null,last_run:null};
    if(path==='/inbox')return {items:[{id:'n1',title:'Synthetic result',body:'Body',created_at:now-60,read:false}]};
    if(path==='/jobs')return {items:[{id:'j1',name:'Synthetic job',prompt:'Do it',schedule:'0 * * * *',enabled:true}]};
    return {items:[]};
  }},win);
  await waitFor(()=>doc.querySelector('.session-row') || !items.length,'list opens');
  const named=name=>[...doc.querySelectorAll('button')].find(node=>(node.getAttribute('aria-label') || node.textContent)===name);
  return {doc,win,calls,named,row:id=>doc.querySelector(`.session-row[aria-label="Title ${id}"]`),
    groups:()=>[...doc.querySelectorAll('.session-group')].map(node=>[node.querySelector('h2').textContent,[...node.querySelectorAll('.session-row')].map(row=>row.getAttribute('aria-label').slice(6))]),
    end(){app.destroy();win.close();}};
}

test('sessions that need the owner come first, then running work, then the rest by day',async()=>{
  // The server sends newest first.
  const h=await open([session('today','completed',{updated_at:now-1}),session('run','running'),session('ask','waiting_for_clarification'),session('approve','waiting_for_approval'),session('old','completed',{updated_at:now-3*86400})]);
  try{assert.deepEqual(h.groups(),[['Needs you',['ask','approve']],['Working',['run']],['Today',['today']],['Last 7 days',['old']]]);}finally{h.end();}
});

test('the second line uses words, and the source shows only when it is not this app',async()=>{
  const h=await open([session('approve','waiting_for_approval'),session('run','running',{attention:{unread:false,step:'read_file: notes.txt',started_at:now-125}}),
    session('new','completed',{attention:{unread:true,step:null,started_at:now-120}}),session('bad','failed'),session('wa','completed',{source:'whatsapp'})]);
  try{
    const line=id=>h.row(id).querySelector('.session-meta').textContent;
    assert.match(line('approve'),/^Waiting for you/);assert.match(line('run'),/notes\.txt.*2m/);
    assert.match(line('new'),/^New answer/);assert.match(line('bad'),/^Failed/);assert.match(line('wa'),/WhatsApp/);
    for(const id of ['approve','run','new','bad'])assert.doesNotMatch(line(id),/api_server|\?|!/);
    assert.equal(h.row('new').dataset.unread,'true');assert.equal(h.row('bad').dataset.unread,undefined);
  }finally{h.end();}
});

test('two tabs and New chat replace four tabs, and Settings opens from the title row',async()=>{
  const h=await open([session('one','completed')]);
  try{
    assert.deepEqual([...h.doc.querySelectorAll('nav[aria-label="Main navigation"] button')].map(node=>node.getAttribute('aria-label') || node.textContent),['Sessions','Scheduled','New chat']);
    h.named('Scheduled').click();await waitFor(()=>/Synthetic job/.test(h.doc.body.textContent),'scheduled opens');
    const text=h.doc.querySelector('#main').textContent;
    assert.ok(text.indexOf('Synthetic result')<text.indexOf('Synthetic job'),'results come before jobs');assert.match(text,/Every hour/);assert.doesNotMatch(h.doc.querySelector('.job-summary').textContent,/0 \* \* \* \*/);
    h.named('Sessions').click();await waitFor(()=>h.doc.querySelector('.session-row'),'list returns');
    h.named('Settings').click();await waitFor(()=>h.doc.querySelector('h1')?.textContent==='Settings','settings opens');
  }finally{h.end();}
});

test('browser Back returns from a chat to the list and sends nothing',async()=>{
  const h=await open([session('one','completed')]);
  try{
    h.row('one').click();await waitFor(()=>h.doc.querySelector('.composer'),'chat opens');
    h.win.history.back();await waitFor(()=>h.doc.querySelector('.session-row') && !h.doc.querySelector('.composer'),'list returns');
    assert.deepEqual(h.calls.filter(([method])=>!['GET','PUT'].includes(method) ).filter(([,path])=>path!=='/push/presence'),[]);
  }finally{h.end();}
});

test('the rows of a group are one block, apart from its heading',async()=>{
  const h=await open([session('run','running'),session('today','completed',{updated_at:now-1}),session('also','completed',{updated_at:now-2})]);try{
    for(const group of h.doc.querySelectorAll('.session-group')){
      const [heading,rows,...rest]=group.children;assert.equal(heading.localName,'h2');assert.ok(rows.matches('.session-rows'));assert.deepEqual(rest,[]);assert.equal(rows.querySelectorAll('.session-row').length,rows.children.length);
    }
  }finally{h.end();}
});
