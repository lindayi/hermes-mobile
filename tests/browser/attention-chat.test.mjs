// Approvals, header and finished steps in the attention-first design. Real UI, synthetic server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const waitFor=async(check,message)=>{for(let i=0;i<80 && !check();i++)await tick();assert.ok(check(),message);};
const LONG=Array.from({length:14},(_,i)=>`echo line ${i}`).join('\n');
const approval=extra=>({id:'a',run_id:'r',request_id:'native-a',session_id:'s',run_session_id:'s',status:'pending',command:'rm -r ./fixture',
  description:'recursive delete',pattern_keys:['recursive delete'],expires_at:Date.now()/1000+1800,executable:true,choices:['once','deny'],...extra});
const waiting={items:[],offset:0,total:0,run:{id:'r',session_id:'s',status:'waiting_for_approval',input:'Clean up',created_at:100}};

async function open({approvals=[],snapshot={items:[],run:null,last_run:null},enter=true,send=null}={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,calls=[];
  win.EventSource=class {addEventListener(){}close(){}};
  // Which commands are still being measured.
  const observers=[];win.ResizeObserver=class {constructor(){this.nodes=new Set();observers.push(this);}observe(node){this.nodes.add(node);}unobserve(node){this.nodes.delete(node);}disconnect(){this.nodes.clear();}};
  const measured=()=>observers.flatMap(item=>[...item.nodes]).filter(node=>node.matches('.review-payload'));
  const app=await mountApp(doc,{clear(){},async request(path,options={}){
    calls.push([options.method || 'GET',path]);
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(send && options.method==='POST' && /\/(runs|messages)$/.test(path))return send();
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat',source:'api_server',updated_at:Date.now()/1000,run_status:snapshot.run?.status || 'completed',run:{id:'r'}}],total:1};
    if(path.startsWith('/sessions/s/messages'))return {offset:0,total:snapshot.items.length,...snapshot};
    if(path.endsWith('/telemetry'))return {model:'test-model',provider:'test-provider',context:{used_tokens:100,limit_tokens:1000,source:'last_request'}};
    if(path.startsWith('/approvals/'))return approvals[0];
    if(path.startsWith('/approvals'))return {items:approvals,complete:true};
    return {items:[]};
  }},win);
  await waitFor(()=>doc.querySelector('.session-row'),'list opens');
  if(enter){doc.querySelector('.session-row').click();await waitFor(()=>doc.querySelector('.composer'),'chat opens');await tick();await tick();}
  const named=(name,from=doc)=>[...from.querySelectorAll('button')].find(node=>(node.getAttribute('aria-label') || node.textContent)===name && !node.closest('[hidden]'));
  return {doc,win,calls,named,measured,card:()=>doc.querySelector('[data-approval-id="a"]'),posts:()=>calls.filter(([method,path])=>method==='POST' && path!=='/push/presence'),end(){app.destroy();win.close();}};
}

test('a short approval says what it does, why, and how long is left',async()=>{
  const h=await open({approvals:[approval()],snapshot:waiting});try{
    await waitFor(h.card,'card shows');const text=h.card().textContent;
    assert.match(text,/Delete files/);assert.match(text,/deletes a folder and everything in it/);assert.match(text,/rm -r \.\/fixture/);assert.match(text,/(30:00|29:\d\d) left/);
    assert.ok(h.named('Approve once',h.card()) && h.named('Deny',h.card()));
  }finally{h.end();}
});

test('a long command can be approved only from the reader',async()=>{
  const h=await open({approvals:[approval({command:LONG})],snapshot:waiting});try{
    await waitFor(h.card,'card shows');
    assert.equal(h.named('Approve once',h.card()),undefined);assert.ok(h.named('Deny',h.card()));
    h.named('Review command',h.card()).click();await tick();
    const reader=h.doc.querySelector('[role=dialog]');assert.equal(reader.querySelector('pre').textContent,LONG);
    assert.ok(h.named('Approve once',reader) && h.named('Deny',reader));assert.deepEqual(h.posts(),[],'reading decides nothing');
  }finally{h.end();}
});

test('an expired request cannot be decided, and Ask again only fills the message box',async()=>{
  const h=await open({approvals:[approval({expires_at:Date.now()/1000+1.5})],snapshot:waiting});try{
    await waitFor(h.card,'card shows');await new Promise(resolve=>setTimeout(resolve,1550));await waitFor(()=>/expired/i.test(h.card().textContent),'card expires');
    assert.match(h.card().textContent,/time limit has passed/);assert.equal(h.named('Approve once',h.card()),undefined);assert.equal(h.named('Deny',h.card()),undefined);
    h.named('Ask again',h.card()).click();await tick();
    assert.ok(h.doc.querySelector('.composer textarea').value.trim());assert.deepEqual(h.posts(),[]);
  }finally{h.end();}
});

test('the session list shows the same card above the sessions',async()=>{
  const h=await open({approvals:[approval()],snapshot:waiting,enter:false});try{
    await waitFor(h.card,'card shows at home');
    assert.match(h.card().textContent,/Synthetic chat/);assert.match(h.card().textContent,/Delete files/);
    assert.ok(h.card().compareDocumentPosition(h.doc.querySelector('.session-row')) & h.win.Node.DOCUMENT_POSITION_FOLLOWING);
  }finally{h.end();}
});

test('model and context are in details, not in a strip above the message box',async()=>{
  const h=await open();try{
    assert.equal(h.doc.querySelector('.technical-strip'),null);
    const head=h.doc.querySelector('.conversation-head');assert.ok(h.named('New chat',head));
    h.named('Session details',head).click();await tick();
    const sheet=h.doc.querySelector('[role=dialog]');assert.match(sheet.textContent,/test-model/);assert.match(sheet.textContent,/100 of 1,000 tokens/);assert.ok(h.named('Rename session',sheet));
  }finally{h.end();}
});

test('a finished turn gives its time and step count, and failures only inside',async()=>{
  const step=(id,name,status)=>({id,role:'tool',name,summary:`${name}: fixture ${id}`,status,content:'result',timestamp:100+id});
  const h=await open({snapshot:{run:null,last_run:null,items:[{id:1,role:'user',content:'Ask',timestamp:100},step(2,'terminal','success'),step(3,'terminal','failed'),step(4,'read_file','success'),{id:5,role:'assistant',content:'Answer',timestamp:472}]}});try{
    await waitFor(()=>h.doc.querySelector('.turn-fold button'),'fold shows');const line=h.doc.querySelector('.turn-fold button');
    assert.equal(line.textContent.trim(),'Worked for 6m 12s · 3 steps');line.click();await tick();
    const inside=h.doc.querySelector('.turn-kinds').textContent;
    assert.match(inside,/Ran 2 commands/);assert.match(inside,/Read 1 file/);assert.match(inside,/1 step did not work/);
  }finally{h.end();}
});

test('the empty message box is one row, and text that the app puts back opens it',async()=>{
  const h=await open({approvals:[approval({expires_at:Date.now()/1000-5,status:'expired',executable:false,choices:[]})],snapshot:waiting});try{
    const composer=h.doc.querySelector('.composer'),box=composer.querySelector('textarea'),row=()=>composer.hasAttribute('data-row');
    assert.equal(row(),true,'empty box is one row');
    box.dispatchEvent(new h.win.Event('focusin',{bubbles:true}));assert.equal(row(),false,'focus opens it');
    h.doc.body.click();assert.equal(row(),true,'a click outside closes the empty box');
    box.value='Draft';box.dispatchEvent(new h.win.Event('input',{bubbles:true}));h.doc.body.click();assert.equal(row(),false,'a draft keeps it open');
  }finally{h.end();}
});

test('a rejected message comes back in an open box',async()=>{
  let fail;const h=await open({send:()=>new Promise((_,reject)=>{fail=()=>reject(Object.assign(new Error('Rejected'),{status:422}));})});try{
    const composer=h.doc.querySelector('.composer'),box=composer.querySelector('textarea');
    box.value='Keep this text';box.dispatchEvent(new h.win.Event('input',{bubbles:true}));h.named('Send message',composer).click();
    await waitFor(()=>fail && box.value==='','the message leaves the box');h.doc.body.click();assert.equal(composer.hasAttribute('data-row'),true,'the empty box closes');
    fail();await waitFor(()=>box.value==='Keep this text','the text comes back');
    assert.equal(composer.hasAttribute('data-row'),false,'the box opens for the text');
  }finally{h.end();}
});

test('no later rule drops the iPhone safe area from the chat header or the bottom tabs',async()=>{
  const {readFile}=await import('node:fs/promises'),css=(await readFile(new URL('../../frontend/styles.css',import.meta.url),'utf8')).replace(/\/\*[\s\S]*?\*\//g,'')
    // Phone rules only. On a wide screen the tabs are a side column.
    .replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g,'');
  const last=(selector,property)=>[...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([,names])=>names.split(',').some(name=>name.trim()===selector))
    .flatMap(([,,body])=>body.split(';')).map(rule=>rule.trim()).filter(rule=>property.test(rule)).at(-1);
  assert.match(last('.conversation-head',/^padding(-top|-block)?:/),/safe-area-inset-top/);
  assert.match(last('.conversation-head',/^(min-)?height:(?!auto)/),/safe-area-inset-top/);
  assert.match(last('.bottom-nav',/^padding(-bottom|-block)?:/),/safe-area-inset-bottom/);
});

test('the time left comes back when the passkey check is cancelled',async()=>{
  const h=await open({approvals:[approval()],snapshot:waiting});try{
    await waitFor(h.card,'card shows');assert.match(h.card().textContent,/\d:\d\d left/);
    h.named('Approve once',h.card()).click();await waitFor(()=>h.named('Approve once',h.card())?.disabled===false && h.card().querySelector('[role=alert]').textContent,'the check ends');
    assert.match(h.card().textContent,/\d:\d\d left/);assert.deepEqual(h.posts().filter(([,path])=>path.endsWith('/decision')),[]);
  }finally{h.end();}
});

test('a request that changes in the chat leaves one command to measure, and leaving the chat leaves none',async()=>{
  const approvals=[approval()],h=await open({approvals,snapshot:waiting});try{
    await waitFor(h.card,'card shows');approvals[0]=approval({command:'rm -r ./other'});h.win.dispatchEvent(new h.win.Event('focus'));
    await waitFor(()=>/other/.test(h.card()?.textContent),'the changed request shows');assert.deepEqual(h.measured().map(node=>node.textContent),['rm -r ./other']);
    h.named('Back to chats').click();await waitFor(()=>h.doc.querySelector('.session-row'),'list opens');assert.ok(h.measured().every(node=>node.isConnected),'nothing from the chat is kept');
  }finally{h.end();}
});

test('in the chat, the phone clock alone never says that nothing ran',async()=>{
  const approvals=[approval({expires_at:Date.now()/1000+1.5})],h=await open({approvals,snapshot:waiting});try{
    await waitFor(h.card,'card shows');await new Promise(resolve=>setTimeout(resolve,1550));await waitFor(()=>/Expired/.test(h.card().textContent),'the card expires');
    assert.doesNotMatch(h.card().textContent,/did not run/);assert.match(h.card().textContent,/time limit has passed/);assert.ok(h.named('Ask again',h.card()));
    approvals[0]={...approvals[0],status:'expired',executable:false,choices:[]};h.win.dispatchEvent(new h.win.Event('focus'));
    await waitFor(()=>/did not run/.test(h.card().textContent),'the server confirms it');
  }finally{h.end();}
});
