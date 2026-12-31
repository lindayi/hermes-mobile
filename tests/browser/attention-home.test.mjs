// Deciding from the session list, and a list that stays current. Real UI, synthetic server and passkey.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const waitFor=async(check,message)=>{for(let i=0;i<80 && !check();i++)await tick();assert.ok(check(),message);};
const approval=extra=>({id:'a',run_id:'r',request_id:'n',session_id:'s',run_session_id:'s',status:'pending',command:'rm -r ./fixture',description:'recursive delete',
  pattern_keys:['recursive delete'],expires_at:Date.now()/1000+1800,executable:true,choices:['once','deny'],inbox_visible:false,...extra});
const row=(id,run_status,extra={})=>({id,title:`Title ${id}`,source:'api_server',updated_at:Date.now()/1000-60,run_status,run:{id:`run-${id}`},...extra});

async function open({approvals=[approval()],items=[row('s','waiting_for_approval'),row('t','completed')],decide=()=>({status:'resolved'})}={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,polls=[],server={approvals,items,decide,decisions:[],verified:0,verify:null};
  win.EventSource=class {addEventListener(){}close(){}};
  // Which commands are still being measured.
  const observers=[];win.ResizeObserver=class {constructor(){this.nodes=new Set();observers.push(this);}observe(node){this.nodes.add(node);}unobserve(node){this.nodes.delete(node);}disconnect(){this.nodes.clear();}};
  const measured=()=>observers.flatMap(item=>[...item.nodes]).filter(node=>node.matches('.review-payload'));
  const timeout=win.setTimeout.bind(win);win.setTimeout=(fn,ms,...rest)=>ms===5000?(polls.push(fn),0):timeout(fn,ms,...rest);
  const bytes=()=>new Uint8Array([1]).buffer;win.PublicKeyCredential=class {};
  Object.defineProperty(win.navigator,'credentials',{configurable:true,value:{get:async()=>{await server.verify;server.verified++;return {id:'x',type:'public-key',rawId:bytes(),response:{clientDataJSON:bytes(),authenticatorData:bytes(),signature:bytes()},getClientExtensionResults:()=>({})};}}});
  const app=await mountApp(doc,{clear(){},async request(path,options={}){
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path==='/auth/verify/options')return {challenge_id:'c',options:{challenge:'AQ'}};
    if(path==='/auth/verify/finish')return {verified:true};
    if(path.startsWith('/sessions?') && server.list)return server.list(path);
    if(path.startsWith('/sessions?'))return {items:server.items,total:server.items.length,deletion_available:true};
    if(path.endsWith('/decision')){server.decisions.push([path,options.body.decision]);return server.decide();}
    if(path==='/approvals')return {items:server.approvals};
    if(path==='/approvals/a')return server.detail?server.detail():{...server.approvals[0],status:'expired',executable:false,choices:[]};
    if(path==='/jobs' && server.jobs)return server.jobs();
    if(path.includes('/messages'))return {items:[],offset:0,total:0,run:null,last_run:null};
    return {items:[]};
  }},win);
  await waitFor(()=>doc.querySelector('.session-row'),'list opens');if(approvals.length)await waitFor(()=>doc.querySelector('[data-approval-id]'),'card shows');
  const named=(name,from=doc)=>[...from.querySelectorAll('button')].find(node=>(node.getAttribute('aria-label') || node.textContent)===name && !node.closest('[hidden]'));
  return {doc,win,server,named,measured,card:()=>doc.querySelector('[data-approval-id="a"]'),row:id=>doc.querySelector(`.session-row[aria-label="Title ${id}"]`),
    async poll(){const next=polls.splice(0);assert.equal(next.length,1,'one timer at a time');next[0]();await tick();await tick();},end(){app.destroy();win.close();}};
}

test('Approve once checks the passkey, sends one decision, and removes the card',async()=>{
  const h=await open();try{
    const approve=h.named('Approve once',h.card());h.server.decide=()=>{h.server.approvals=[];h.server.items=[row('s','running'),row('t','completed')];return {status:'resolved'};};
    approve.click();approve.click();await waitFor(()=>!h.card(),'card goes');
    assert.equal(h.server.verified,1);assert.deepEqual(h.server.decisions,[['/approvals/a/decision','once']]);assert.match(h.row('s').textContent,/Working/);
  }finally{h.end();}
});
test('a session with a card is not listed twice',async()=>{
  const h=await open();try{assert.ok(h.row('s').closest('[hidden]'));assert.ok(!h.row('t').closest('[hidden]'));assert.match(h.card().textContent,/Title s/);}finally{h.end();}
});
test('a request that expires or changes during the passkey check is not decided',async()=>{
  for(const change of [server=>{server.approvals=[approval({command:'rm -r ./other'})];},()=>{}]){
    const short=change.length===0,h=await open({approvals:[approval(short?{expires_at:Date.now()/1000+1.5}:{})]});try{
      let release;h.server.verify=new Promise(resolve=>{release=resolve;});h.named('Approve once',h.card()).click();await tick();
      if(short)await new Promise(resolve=>setTimeout(resolve,1550));else{change(h.server);await h.poll();}
      release();await tick();await tick();assert.deepEqual(h.server.decisions,[]);
      if(short){assert.match(h.card().textContent,/did not run/);assert.equal(h.named('Approve once',h.card()),undefined);}else assert.match(h.card().textContent,/other/);
    }finally{h.end();}
  }
});
test('an uncertain result is never sent again',async()=>{
  const h=await open({decide:()=>{throw Object.assign(new Error('Lost'),{status:503});}});try{
    h.named('Deny',h.card()).click();await waitFor(()=>/unknown/i.test(h.card().textContent),'says it is unknown');
    await h.poll();assert.equal(h.named('Approve once',h.card()),undefined);assert.equal(h.named('Deny',h.card()),undefined);assert.equal(h.server.decisions.length,1);
  }finally{h.end();}
});
test('a refused decision can be made again only after a new read',async()=>{
  const h=await open({decide:()=>{throw Object.assign(new Error('Stale'),{status:409});}});try{
    h.named('Approve once',h.card()).click();await waitFor(()=>h.server.decisions.length===1);await waitFor(()=>h.named('Approve once',h.card())?.disabled===false,'the new read allows it');
    assert.equal(h.server.decisions.length,1);
  }finally{h.end();}
});
test('a request without its action text has no card, only its row',async()=>{
  const h=await open({approvals:[]});try{h.server.approvals=[approval({command:undefined})];await h.poll();assert.equal(h.card(),null);assert.match(h.row('s').textContent,/Waiting for you/);assert.ok(!h.row('s').closest('[hidden]'));}finally{h.end();}
});
test('the list updates by itself, keeps focus, and waits while a row is open',async()=>{
  const h=await open({approvals:[],items:[row('s','running'),row('t','completed')]});try{
    h.row('t').focus();h.server.items=[row('s','completed',{attention:{unread:true}}),row('t','completed')];await h.poll();
    assert.match(h.row('s').textContent,/New answer/);assert.equal(h.doc.activeElement,h.row('t'));
    h.named('Session actions: Title t').click();h.server.items=[row('s','failed'),row('t','completed')];await h.poll();
    assert.match(h.row('s').textContent,/New answer/,'an open row is not replaced');assert.ok(h.doc.querySelector('.actions-open'));
  }finally{h.end();}
});

test('an expired request on the list offers Ask again, which keeps the draft and sends nothing',async()=>{
  const h=await open({approvals:[approval({expires_at:Date.now()/1000+1.5})]});try{
    h.doc.querySelector('.approval-from').click();await waitFor(()=>h.doc.querySelector('.composer textarea'),'chat opens');await tick();
    let box=h.doc.querySelector('.composer textarea');box.value='My draft';box.dispatchEvent(new h.win.Event('input',{bubbles:true}));
    h.named('Back to chats').click();await waitFor(()=>h.card(),'card shows again');assert.equal(h.named('Ask again'),undefined,'not before it expires');
    await new Promise(resolve=>setTimeout(resolve,1600));await waitFor(()=>h.named('Ask again',h.card()),'the expired card offers it');
    assert.deepEqual([...h.card().querySelectorAll('.actions button')].filter(node=>!node.closest('[hidden]')).map(node=>node.textContent),['Ask again']);
    h.named('Ask again',h.card()).click();await waitFor(()=>h.doc.querySelector('.composer textarea'),'the chat opens');await tick();
    assert.equal(h.doc.querySelector('.composer textarea').value,'My draft\nThe approval request expired. Please ask me again.');
    assert.deepEqual(h.server.decisions,[]);assert.equal(h.server.verified,0);
  }finally{h.end();}
});
test('a sign-in that ended is noticed when jobs are tried again',async()=>{
  const h=await open({approvals:[]});try{
    h.server.jobs=()=>Promise.reject(Object.assign(new Error('Down'),{status:503}));
    h.named('Scheduled').click();await waitFor(()=>h.named('Try again'),'jobs can be tried again');
    h.server.jobs=()=>Promise.reject(Object.assign(new Error('Signed out'),{status:401}));
    h.named('Try again').click();await waitFor(()=>!h.named('Scheduled'),'the signed-in screen goes');assert.match(h.doc.body.textContent,/session expired/i);
  }finally{h.end();}
});

test('an update that began during a filter change never replaces its results',async()=>{
  const h=await open({approvals:[]}),asked=[];try{
    h.server.list=path=>new Promise(resolve=>asked.push({path,answer:items=>resolve({items,total:items.length,deletion_available:true})}));
    h.named('Filter sessions').click();h.named('All').click();await tick();assert.match(asked[0].path,/kind=all/);
    await h.poll();asked[0].answer([row('fresh','completed')]);await tick();await tick();assert.ok(h.row('fresh'));
    asked[1]?.answer([row('stale','completed')]);await tick();await tick();
    assert.ok(h.row('fresh'),'the filtered results stay');assert.equal(h.row('stale'),null);
  }finally{h.end();}
});
test('an update keeps focus on the same control of a row',async()=>{
  const h=await open({approvals:[],items:[row('s','running'),row('t','completed')]});try{
    h.named('Session actions: Title t').focus();h.server.items=[row('s','completed'),row('t','completed')];await h.poll();
    assert.equal(h.doc.activeElement,h.named('Session actions: Title t'));
  }finally{h.end();}
});
test('a screen reader hears the state of each row as well as its actions',async()=>{
  const h=await open({approvals:[],items:[row('s','running'),row('t','failed')]});try{
    const about=id=>h.row(id).getAttribute('aria-describedby').split(' ').map(part=>h.doc.getElementById(part).textContent).join(' ');
    assert.match(about('s'),/Working/);assert.match(about('t'),/Failed/);for(const id of ['s','t'])assert.match(about(id),/Swipe left/);
  }finally{h.end();}
});
test('a command that is gone is no longer measured',async()=>{
  const h=await open();try{
    assert.equal(h.measured().length,1);h.server.approvals=[approval({command:'rm -r ./other'})];h.server.items=[row('s','waiting_for_approval',{title:'Renamed'}),row('t','completed')];
    await h.poll();await waitFor(()=>/other/.test(h.card()?.textContent),'the changed request shows');
    assert.deepEqual(h.measured().map(node=>node.textContent),['rm -r ./other']);
    h.named('Scheduled').click();await waitFor(()=>!h.card(),'the list goes');assert.deepEqual(h.measured(),[]);
  }finally{h.end();}
});

test('at the time limit the list says that nothing ran only when the server confirms it',async()=>{
  const soon=()=>approval({expires_at:Date.now()/1000+1.5}),wait=()=>new Promise(resolve=>setTimeout(resolve,1550));
  for(const [detail,claim] of [[()=>({...approval(),status:'expired'}),true],[()=>Promise.reject(Object.assign(new Error('Down'),{status:503})),false],[()=>({...approval(),status:'unknown'}),false],[()=>({...approval({request_id:'other'}),status:'expired'}),false]]){
    const h=await open({approvals:[soon()]});try{
      h.server.detail=detail;await wait();await waitFor(()=>/Expired/.test(h.card()?.textContent),'the card expires');await tick();
      assert.equal(/did not run/.test(h.card().textContent),claim);assert.match(h.card().textContent,claim?/did not run/:/time limit has passed/);assert.ok(h.named('Ask again',h.card()));assert.deepEqual(h.server.decisions,[]);
    }finally{h.end();}
  }
});
test('a request that was approved elsewhere just before the limit leaves the list',async()=>{
  const h=await open({approvals:[approval({expires_at:Date.now()/1000+1.5})]});try{
    h.server.detail=()=>({...approval(),status:'resolved_external'});h.server.items=[row('s','running'),row('t','completed')];
    await new Promise(resolve=>setTimeout(resolve,1550));await waitFor(()=>!h.card(),'the card goes');await waitFor(()=>/Working/.test(h.row('s')?.textContent),'its row says what happens now');assert.ok(!h.row('s').closest('[hidden]'));
  }finally{h.end();}
});

test('an expiry timer that fires early is set again, so the card still ends at its limit',async()=>{
  const h=await open({approvals:[]}),timeout=h.win.setTimeout,early=[];try{
    h.win.setTimeout=(fn,ms,...rest)=>ms>250 && ms<=700?(early.push(ms),timeout(fn,early.length===1?20:ms,...rest)):timeout(fn,ms,...rest);
    h.server.approvals=[approval({expires_at:Date.now()/1000+.7})];h.server.items=[row('s','waiting_for_approval'),row('t','completed')];await h.poll();
    await waitFor(()=>h.card(),'card shows');await new Promise(resolve=>setTimeout(resolve,60));assert.match(h.card().textContent,/Approval required/,'not before its limit');
    await new Promise(resolve=>setTimeout(resolve,750));assert.match(h.card().textContent,/Expired/);assert.equal(h.named('Approve once',h.card()),undefined);
  }finally{h.end();}
});

test('an end that could not be checked is checked again with the list, until the server answers',async()=>{
  const h=await open({approvals:[approval({expires_at:Date.now()/1000+1.5})]});let asked=0;try{
    h.server.detail=()=>{asked++;return Promise.reject(Object.assign(new Error('Down'),{status:503}));};
    await new Promise(resolve=>setTimeout(resolve,1550));await waitFor(()=>/time limit has passed/.test(h.card()?.textContent),'the card expires');assert.equal(asked,1);
    h.server.approvals=[];h.server.items=[row('s','running'),row('t','completed')];await h.poll();await waitFor(()=>asked===2,'checked again');assert.ok(h.card());
    h.server.detail=()=>{asked++;return {...approval(),status:'resolved_external'};};await h.poll();await waitFor(()=>!h.card(),'the card goes');assert.ok(!h.row('s').closest('[hidden]'));
    await h.poll();assert.equal(asked,3,'a settled request is not checked again');
  }finally{h.end();}
});
test('a late answer to a decision never replaces a newer result from the server',async()=>{
  for(const late of ['fails','works']){
    const h=await open();let end;try{
      h.server.decide=()=>new Promise((resolve,reject)=>{end=()=>late==='fails'?reject(Object.assign(new Error('Down'),{status:503})):resolve({status:'resolved'});});
      h.named('Approve once',h.card()).click();await waitFor(()=>end,'the decision is sent');
      h.server.approvals=[];h.server.detail=()=>({...approval(),status:'resolved_external',executable:false,choices:[]});
      h.doc.querySelector('.approval-from').click();await waitFor(()=>h.doc.querySelector('.composer'),'the chat opens');
      await waitFor(()=>/No longer pending/.test(h.card()?.textContent),'the chat shows the newer result');
      end();await tick();await tick();assert.match(h.card().textContent,/No longer pending/,late);assert.equal(h.server.decisions.length,1);
    }finally{h.end();}
  }
});
test('a deletion that began in another tab shows on the open list',async()=>{
  const h=await open({approvals:[]});try{
    const page=extra=>({items:h.server.items,total:2,deletion_available:true,...extra});h.server.list=()=>page();await h.poll();
    assert.equal(h.doc.querySelector('.pending-deletions button'),null);assert.equal(h.doc.querySelector('[data-delete-id=t]').disabled,false);
    h.server.list=()=>page({pending_deletions:[{id:'t',status:'unconfirmed'}]});await h.poll();
    assert.ok(h.doc.querySelector('.pending-deletions button'),'its status can be checked');assert.equal(h.doc.querySelector('[data-delete-id=t]').disabled,true);
  }finally{h.end();}
});
