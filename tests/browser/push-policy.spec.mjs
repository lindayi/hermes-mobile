import {generatedAssets} from './generated-assets.mjs';
import {artifactURL} from './artifacts.mjs';
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile,mkdtemp,rm,readdir,mkdir,copyFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const {chromium}=createRequire('/usr/local/lib/hermes-agent/package.json')('playwright');
const repo=fileURLToPath(new URL('../../',import.meta.url));
const defaults=()=>({revision:0,enabled:true,categories:{completion:true,approval:true,attention:true,scheduled:true,operational:true},hide_details:false});
const responseBatch=(page,path,count)=>new Promise(resolve=>{
 const listener=response=>{
  if(new URL(response.url()).pathname.endsWith(path) && response.request().method()==='GET' && --count===0){
   page.off('response',listener);resolve();
  }
 };
 page.on('response',listener);
});
// One browser process serves every case. Each case gets its own context, so it starts
// with empty storage, no service worker and no permissions.
let shared;
const sharedBrowser=async()=>{
 if(!shared?.browser.isConnected()){
  const tmp=shared?.tmp || await mkdtemp((process.env.TMPDIR || '/tmp')+'/b-');
  shared={tmp,browser:await chromium.launch({executablePath:process.env.HERMES_BROWSER||'/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage'],env:{...process.env,TMPDIR:tmp}})};
 }
 return shared.browser;
};
after(async()=>{if(shared){await shared.browser.close();await rm(shared.tmp,{recursive:true,force:true});}});
async function fixture(run){
 const tmp=await mkdtemp((process.env.TMPDIR || '/tmp')+'/b-');let server,context;
 const dir=generatedAssets(tmp),calls=[],control={preferences:defaults(),getError:false,putError:false,hold:null,user:'fixture-owner',notificationTarget:null,notificationTargetErrors:0,approvals:[],sessionApprovals:null,sessionApprovalComplete:true,approvalHold:null,approvalDetail:null,approvalDetails:null,approvalDetailHold:null,approvalDetailHoldFor:null,approvalDetailHoldHit:null,approvalDetailStatus:200,decisionHold:null,decisionStatus:200,activeRun:null,runEventStreams:[],runEventSequence:0,requestReadHoldHit:null};
 try{
  const names=await readdir(dir),ui=names.find(n=>/^ui\.[a-f0-9]+\.mjs$/.test(n)),sw=names.find(n=>/^sw\.[a-f0-9]+\.js$/.test(n));
  assert.ok(ui && sw,'tests use generated release graph');
  server=createServer(async(req,res)=>{
   const requestURL=new URL(req.url,'http://fixture'),path=requestURL.pathname;
   if(path.startsWith('/hermes/app-api/')){
    let raw='';for await(const part of req)raw+=part;
    const p=path.slice('/hermes/app-api'.length),call={p,query:requestURL.search,method:req.method,body:raw?JSON.parse(raw):null,csrf:req.headers['x-csrf-token']};calls.push(call);
    if(/^\/runs\/[^/]+\/events$/.test(p)){
     res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});
     res.write(': connected\n\n');
     control.runEventStreams.push(res);
     res.on('close',()=>{control.runEventStreams=control.runEventStreams.filter(stream=>stream!==res);});
     return;
    }
    let data={items:[]},status=200;
    if(p==='/auth/me'){if(control.authHold)await control.authHold;data={user:{id:control.user,status:'ready'},csrf_token:control.csrf || 'fixture-csrf'};}
    if(p==='/auth/logout' && control.logoutDelay)await new Promise(resolve=>setTimeout(resolve,control.logoutDelay));
    if(p==='/push/presence' && call.body.visible && control.presenceHold)await control.presenceHold;
    if(p==='/approvals'){
     if(control.approvalHold)await control.approvalHold;
     const scoped=requestURL.searchParams.has('session_id');
     data={items:scoped?(control.sessionApprovals??control.approvals):control.approvals,
      ...(scoped?{complete:control.sessionApprovalComplete}:{})};
    }
    if(p.startsWith('/approvals/') && p.endsWith('/decision') && req.method==='POST'){
     if(control.decisionHold)await control.decisionHold;
     status=control.decisionStatus;data=status===200?{status:'resolved'}:{detail:'Synthetic unavailable'};
    }else if(p.startsWith('/approvals/') && req.method==='GET'){
     const id=decodeURIComponent(p.split('/').at(-1)),detail=control.approvalDetails?.[id] || control.approvalDetail;
     if(control.approvalDetailHold
        && (!control.approvalDetailHoldFor||control.approvalDetailHoldFor===id)){
      control.approvalDetailHoldHit?.();await control.approvalDetailHold;
     }
     if(control.approvalDetailLost){res.destroy();return;}
     if(detail?.id===id){data=detail;status=control.approvalDetailStatus;}
    }
    if(p==='/auth/verify/options')data={challenge_id:'fixture-challenge',publicKey:{challenge:'AQ'}};
    if(p==='/auth/verify/finish')data={verified:true};
    if(p==='/sessions')data={items:[{id:'session-one',title:'First conversation'},{id:'session-two',title:'Second conversation'}]};
    if(p==='/inbox/notice-target/target' && control.notificationTarget){
     if(control.notificationTargetErrors){control.notificationTargetErrors--;status=503;data={detail:'Synthetic temporary target failure'};}
     else data=control.notificationTarget;
    }
    if(control.notificationTarget && p===`/sessions/${control.notificationTarget.session_id}`)data={id:control.notificationTarget.session_id,title:'Exact notification chat'};
    if(p==='/push/key')data={public_key:'AQID'};
    if((control.notificationTarget && p===`/sessions/${control.notificationTarget.session_id}/messages`)
       || (control.realHistory && p==='/sessions/session-one/messages')){
     if(control.realHistory){
      const offset=requestURL.searchParams.get('offset');
      data=offset===null?control.realHistory.latest:control.realHistory.pages[offset]||{items:[],offset:Number(offset),total:control.realHistory.latest.total};
     }else data=requestURL.searchParams.has('offset')
      ? {items:[{id:1,role:'user',content:'Original request',run_id:'older-run',session_id:'session-one'}],offset:0,total:11}
      : {items:[{id:20,role:'assistant',content:'Newer response',run_id:'newer-run',session_id:'session-one'}],offset:10,total:11};
    }else if(p.endsWith('/messages')){if(control.messagesDelay)await new Promise(resolve=>setTimeout(resolve,control.messagesDelay));data={items:[],total:0};}
    if(p.endsWith('/messages') && control.activeRun)data={...data,run:control.activeRun};
    if(p.endsWith('/controls') && control.activeRun)data={steering:true,attempts:[]};
    if(control.activeRun && p===`/runs/${control.activeRun.id}`)data=control.activeRun;
    else if(p.startsWith('/runs/') && control.realHistory)data=control.realHistory.runs[p.slice('/runs/'.length)]||{items:[]};
    else if(p==='/runs/older-run')data={id:'older-run',session_id:'session-one',input:'Original request',status:'completed',output:'Exact notification result',created_at:1,updated_at:2};
    if((control.requestReadPath==='run' && p==='/runs/older-run')
       || (control.requestReadPath==='history' && p==='/sessions/session-one/messages' && requestURL.searchParams.has('offset'))){
     if(control.requestReadHold){control.requestReadHoldHit?.();await control.requestReadHold;}
     if(control.requestReadErrors){control.requestReadErrors--;status=503;data={detail:'Synthetic temporary request read failure'};}
    }
    if(p==='/push/preferences'){
     if(control.hold)await control.hold;
     if(req.method==='GET' && control.getError || req.method==='PUT' && control.putError){status=503;data={detail:'Synthetic unavailable'};}
     else if(req.method==='PUT' && call.body.revision!==control.preferences.revision){status=409;data={detail:'Preferences changed elsewhere'};}
     else {if(req.method==='PUT')control.preferences={...call.body,revision:call.body.revision+1};data=control.preferences;}
    }
    res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(data));return;
   }
   const relative=path.replace(/^\/hermes\//,'')||'index.html';
   if(relative.includes('..'))return res.writeHead(400).end();
   try{const bytes=await readFile(dir+'/'+relative);res.writeHead(200,{'Content-Type':({html:'text/html',js:'text/javascript',mjs:'text/javascript',css:'text/css',svg:'image/svg+xml'})[relative.split('.').pop()]||'application/octet-stream'}).end(bytes);}catch{res.writeHead(404).end();}
  });await new Promise(r=>server.listen(0,'127.0.0.1',r));
  context=await (await sharedBrowser()).newContext({viewport:{width:390,height:844},hasTouch:true});
  const page=await context.newPage();page.setDefaultTimeout(2500);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  const url=`http://127.0.0.1:${server.address().port}/hermes/`;
  // Mount the actual generated UI/API, retaining its disposal handle. No production auth or data.
  async function mount(page,target=''){
   await page.goto(url+'styles.'+ui.split('.')[1]+'.css'+target);
   await page.evaluate(async({ui})=>{document.body.innerHTML='<div id="app"></div>';const style=document.createElement('link');style.rel='stylesheet';style.href='./styles.'+ui.split('.')[1]+'.css';document.head.append(style);const {createAPI}=await import('./api.'+ui.split('.')[1]+'.mjs');const {mountApp}=await import('./'+ui);window.app=await mountApp(document,createAPI(),window);},{ui});
  }
  await mount(page);
  await run({page,context,url,calls,control,ui,sw,dir,mount,disconnectRunStreams(){
   for(const stream of [...control.runEventStreams])stream.end();
  },emitRunEvent(name,data,id=++control.runEventSequence){
   for(const stream of control.runEventStreams)if(!stream.writableEnded)
    stream.write(`id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }});
  assert.deepEqual(errors,[]);
 }finally{await context?.close();server?.closeAllConnections();await new Promise(r=>server?server.close(r):r());await rm(tmp,{recursive:true,force:true});}
}
const approvalRecord=(overrides={})=>({
 id:'approval-1',run_id:'approval-run',request_id:'request-1',session_id:'session-one',
 run_session_id:'session-one',status:'pending',title:'Review synthetic action',
 command:'Run a synthetic command',target:'Synthetic target',expires_at:Date.now()/1000+600,
 executable:true,choices:['once','deny'],...overrides
});
const approvalTarget={
 kind:'approval',session_id:'session-one',run_id:'approval-run',
 run_session_id:'session-one',approval_id:'approval-1',request_id:'request-1'
};
const approvalHistory=()=>({
 latest:{items:[{id:20,role:'assistant',content:'Newer response',run_id:'newer-run',session_id:'session-one'}],offset:10,total:11},
 pages:{0:{items:[{id:1,role:'user',content:'Original request',run_id:'approval-run',session_id:'session-one'}],offset:0,total:11}},
 runs:{}
});
test('generated read-time pending detail past deadline preserves held explicit decision ACK',{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 const item=approvalRecord();
 control.notificationTarget=approvalTarget;control.sessionApprovals=[item];control.approvalDetail=item;
 let release;control.decisionHold=new Promise(resolve=>release=resolve);
 await mount(page,'?notification=notice-target');await holdPasskey(page);
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.getByRole('button',{name:'Approve once',exact:true}).click();
 await page.waitForFunction(()=>window.passkeyRequest?.started);
 const posted=page.waitForRequest(request=>new URL(request.url()).pathname.endsWith('/approval-1/decision'));
 await page.evaluate(()=>finishPasskey());await posted;
 control.sessionApprovals=[];control.approvalDetail={...item,expires_at:Date.now()/1000-1};
 const detail=responseBatch(page,'/approvals/approval-1',1);
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await detail;
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
 assert.equal(await card.getByRole('heading').innerText(),'Decision pending');
 assert.equal(await card.locator('button:enabled').count(),0);
 release();await card.getByRole('heading',{name:'Resolved',exact:true}).waitFor();
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,1);
 assert.equal(calls.filter(call=>call.p==='/auth/verify/options').length,1);
}));
for(const mode of ['placed-away','offpage-away','offpage-follow','retry-away','retry-follow','route','owner'])
test(`generated held approval history preserves notification reader (${mode})`,{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 const offpage=mode!=='placed-away',retry=mode.startsWith('retry'),item=approvalRecord(),
  sibling=approvalRecord({id:'approval-2',run_id:'older-run',request_id:'request-2'});
 control.notificationTarget=approvalTarget;control.sessionApprovals=[item,sibling];
 control.approvalDetails={'approval-1':item,'approval-2':sibling};
 const rows=Array.from({length:24},(_,index)=>({id:20+index,role:index%2?'assistant':'user',
  content:`Latest synthetic message ${index}. `.repeat(12),run_id:!offpage&&index===0?'approval-run':'newer-run',session_id:'session-one'}));
 control.realHistory={latest:{items:rows,offset:10,total:34},pages:{0:{items:[
  {id:1,role:'user',content:'Older request',run_id:'older-run',session_id:'session-one'},
  ...(offpage?[{id:2,role:'user',content:'Target request',run_id:'approval-run',session_id:'session-one'}]:[])
 ],offset:0,total:34}},runs:{}};
 control.requestReadPath='history';
 if(retry)control.requestReadErrors=1;
 let release;control.requestReadHold=retry?null:new Promise(resolve=>release=resolve);
 const requested=()=>page.waitForRequest(request=>new URL(request.url()).pathname.endsWith('/sessions/session-one/messages')
  && new URL(request.url()).searchParams.has('offset'));
 const first=requested();await mount(page,'?notification=notice-target');await first;
 const card=page.locator('[data-approval-id="approval-1"]'),messages=page.locator('.messages'),
  composer=page.getByRole('textbox',{name:'Message Hermes'});
 await page.waitForFunction(()=>document.activeElement?.dataset.approvalId==='approval-1');
 if(retry){
  const button=page.getByRole('button',{name:'Retry approval history',exact:true});
  await button.waitFor();control.requestReadHold=new Promise(resolve=>release=resolve);
  const next=requested();await button.click();await next;
 }
 if(mode.endsWith('away')){
  await composer.fill('Keep this draft');await composer.focus();
  await composer.evaluate(node=>node.setSelectionRange(2,7));
  await messages.evaluate(node=>{node.scrollTop=350;});
 }
 if(mode==='route'){
  await toSessions(page);
  await page.getByRole('button',{name:'Second conversation',exact:true}).click();
  await composer.focus();
 }
 if(mode==='owner'){
  control.user='other-owner';
  await page.evaluate(async()=>{history.replaceState({},'','/hermes/');await app.start();});
 }
 const reader=mode.endsWith('away')?await messages.evaluate(node=>{
  const box=node.getBoundingClientRect(),anchor=[...node.children].find(child=>{
   const rect=child.getBoundingClientRect();return !child.hidden&&rect.bottom>box.top&&rect.top<box.bottom;
  });window.readerAnchor=anchor;
  return {top:anchor.getBoundingClientRect().top};
 }):null;
 const response=responseBatch(page,'/sessions/session-one/messages',1);
 control.requestReadHold=null;release();await response;
 if(mode==='route'||mode==='owner'){
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await card.count(),0);
  if(mode==='route')assert.equal(await composer.evaluate(node=>document.activeElement===node),true);
 }else{
  await page.waitForFunction(()=>document.querySelector('[data-approval-id="approval-2"]')?.previousElementSibling?.dataset.historyRun==='older-run');
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await card.evaluate(node=>node.previousElementSibling?.dataset.historyRun),'approval-run');
  if(reader){
   assert.equal(await composer.evaluate(node=>document.activeElement===node),true,'history preserves composer focus');
   assert.deepEqual(await composer.evaluate(node=>[node.selectionStart,node.selectionEnd]),[2,7]);
   assert.ok(Math.abs(await page.evaluate(()=>readerAnchor.getBoundingClientRect().top)-reader.top)<=1,
    'the same visible reader anchor stays in place');
  }else{
   assert.equal(await card.evaluate(node=>document.activeElement===node),true);
   assert.equal(await card.evaluate(node=>{
    const rect=node.getBoundingClientRect(),view=node.closest('.messages').getBoundingClientRect();
    return rect.top>=view.top&&rect.bottom<=view.bottom;
   }),true,'the followed target is visible at its chronological anchor');
  }
 }
 assert.equal(calls.filter(call=>call.p.endsWith('/messages')&&new URLSearchParams(call.query).has('offset')).length,retry?2:1);
 assert.equal(calls.some(call=>call.p.endsWith('/decision')||call.p.startsWith('/auth/verify')),false);
}));
for(const mode of ['away','follow','placed-away','alias-away','route','owner'])
test(`generated held initial approval detail preserves notification reader (${mode})`,{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 const placed=mode==='placed-away',alias=mode==='alias-away',
  target={...approvalTarget,run_session_id:alias?'old-alias':'session-one'},
  item=approvalRecord({run_session_id:target.run_session_id}),
  sibling=approvalRecord({id:'approval-2',run_id:'older-run',request_id:'request-2',
   run_session_id:target.run_session_id});
 control.notificationTarget=target;control.sessionApprovals=[item,sibling];
 control.approvalDetails={'approval-1':item,'approval-2':sibling};
 const rows=Array.from({length:24},(_,index)=>({id:20+index,role:index%2?'assistant':'user',
  content:`Latest synthetic message ${index}. `.repeat(12),
  run_id:placed&&index===0?'approval-run':'newer-run',session_id:'session-one'}));
 control.realHistory={latest:{items:rows,offset:10,total:34},pages:{0:{items:[
  {id:1,role:'user',content:'Older request',run_id:'older-run',session_id:'session-one'},
  ...(placed?[]:[{id:2,role:'user',content:'Target request',run_id:'approval-run',session_id:'session-one'}])
 ],offset:0,total:34}},runs:{}};
 control.requestReadPath='history';
 let releaseDetail,releaseHistory,historyHeld;
 control.approvalDetailHoldFor='approval-1';
 control.approvalDetailHold=new Promise(resolve=>releaseDetail=resolve);
 control.requestReadHold=new Promise(resolve=>releaseHistory=resolve);
 const historyHandlerEntered=new Promise(resolve=>historyHeld=resolve);
 control.requestReadHoldHit=historyHeld;
 const targetRead=page.waitForRequest(request=>new URL(request.url()).pathname==='/hermes/app-api/approvals/approval-1');
 await mount(page,'?notification=notice-target');await targetRead;
 const card=page.locator('[data-approval-id="approval-1"]'),messages=page.locator('.messages'),
  composer=page.getByRole('textbox',{name:'Message Hermes'});
 await page.waitForFunction(()=>document.activeElement?.dataset.approvalId==='approval-1',
  'the pending list focuses the offpage notification target while exact detail remains held');
 assert.equal(calls.filter(call=>call.p==='/approvals/approval-1'&&call.method==='GET').length,1,
  'the initial exact-detail handler was reached');
 assert.ok(calls.some(call=>call.p==='/approvals'&&call.method==='GET'),'the pending list renders during detail loading');
 assert.equal(calls.filter(call=>call.p.endsWith('/messages')&&new URLSearchParams(call.query).has('offset')).length,0,
  'history recovery has not started while detail is held');
 if(mode.endsWith('away')){
  await composer.fill('Keep this draft');await composer.focus();
  await composer.evaluate(node=>node.setSelectionRange(2,7));
  await messages.evaluate(node=>{node.scrollTop=Math.max(1,Math.min(350,node.scrollHeight-node.clientHeight));});
  assert.equal(await composer.evaluate(node=>document.activeElement===node),true);
  assert.deepEqual(await composer.evaluate(node=>[node.selectionStart,node.selectionEnd]),[2,7]);
  assert.ok(await messages.evaluate(node=>node.scrollTop>0),'the reader scrolls away before detail resolves');
 }
 if(mode==='route'){
  await toSessions(page);
  await page.getByRole('button',{name:'Second conversation',exact:true}).click();
  await composer.focus();
 }
 if(mode==='owner'){
  control.user='other-owner';
  await page.evaluate(async()=>{history.replaceState({},'','/hermes/');await app.start();});
 }
 if(mode==='route'||mode==='owner'){
  releaseDetail();await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(calls.filter(call=>call.p.endsWith('/messages')&&new URLSearchParams(call.query).has('offset')).length,0,
   'stale target teardown cannot start history recovery');
  assert.equal(await card.count(),0);
 }else{
  const historyRead=page.waitForRequest(request=>new URL(request.url()).pathname==='/hermes/app-api/sessions/session-one/messages'
   && new URL(request.url()).searchParams.has('offset')).catch(()=>null);
  releaseDetail();
  assert.ok(await historyRead,'the generated UI requests the actual older history page');
  await historyHandlerEntered;
  const historyCalls=calls.filter(call=>call.p.endsWith('/messages')&&new URLSearchParams(call.query).has('offset'));
  assert.equal(historyCalls.length,1,'the actual older-page handler is held before release');
  const reader=mode.endsWith('away')?await messages.evaluate(node=>{
   const box=node.getBoundingClientRect(),anchor=[...node.children].find(child=>{
    const rect=child.getBoundingClientRect();return !child.hidden&&rect.bottom>box.top&&rect.top<box.bottom;
   });
   window.readerAnchor=anchor;return anchor&&{top:anchor.getBoundingClientRect().top};
  }):null;
  const response=responseBatch(page,'/sessions/session-one/messages',1);
  control.requestReadHold=null;releaseHistory();await response;
  await page.waitForFunction(()=>document.querySelector('[data-approval-id="approval-2"]')?.previousElementSibling?.dataset.historyRun==='older-run');
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(calls.filter(call=>call.p.endsWith('/messages')&&new URLSearchParams(call.query).has('offset')).length,1,
   'the older page is requested exactly once');
  assert.equal(await card.evaluate(node=>node.previousElementSibling?.dataset.historyRun),'approval-run',
   'the exact target is placed at its own older run anchor');
  assert.ok(await messages.evaluate(node=>{
   const rows=[...node.querySelectorAll('[data-history-run]:not(.approval-card)')];
   return rows.findIndex(row=>row.dataset.historyRun==='approval-run')
    < rows.findIndex(row=>row.dataset.historyRun==='newer-run');
  }),'older target history remains before newer messages');
  assert.equal(item.run_session_id,target.run_session_id,'the detail retains the original run-session identity');
  if(reader){
   assert.equal(await composer.evaluate(node=>document.activeElement===node),true,
    'history preserves composer focus moved before initial detail resolved');
   assert.deepEqual(await composer.evaluate(node=>[node.selectionStart,node.selectionEnd]),[2,7]);
   assert.ok(Math.abs(await page.evaluate(()=>readerAnchor.getBoundingClientRect().top)-reader.top)<=1,
    'the same visible reader anchor remains in place');
  }else{
   assert.equal(await card.evaluate(node=>document.activeElement===node),true,
    'a reader still following the target sees it relocated');
   assert.equal(await card.evaluate(node=>{
    const rect=node.getBoundingClientRect(),view=node.closest('.messages').getBoundingClientRect();
    return rect.top>=view.top&&rect.bottom<=view.bottom;
   }),true);
  }
 }
 assert.equal(calls.some(call=>call.p.endsWith('/decision')||call.p.startsWith('/auth/verify')
  ||call.p.startsWith('/runs/')),false,'focus and history reads cause no decisions or run actions');
}));
for(const mode of ['onpage-follow','onpage-away','offpage-follow','offpage-away',
 'offpage-alias-follow','route','owner'])
test(`generated empty approval list held detail preserves placeholder reader (${mode})`,{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 const alias=mode==='offpage-alias-follow',onpage=mode.startsWith('onpage'),
  moved=mode.endsWith('away'),target={...approvalTarget,run_session_id:alias?'old-alias':'session-one'},
  item=approvalRecord({run_session_id:target.run_session_id});
 control.notificationTarget=target;control.sessionApprovals=[];control.approvalDetail=item;
 control.approvalDetailHoldFor='approval-1';
 let releaseDetail,detailHeld;control.approvalDetailHold=new Promise(resolve=>releaseDetail=resolve);
 const detailHandlerEntered=new Promise(resolve=>detailHeld=resolve);
 control.approvalDetailHoldHit=detailHeld;
 const rows=Array.from({length:24},(_,index)=>({id:20+index,role:index%2?'assistant':'user',
  content:`Latest synthetic message ${index}. `.repeat(12),
  run_id:onpage&&index===0?'approval-run':'newer-run',session_id:'session-one'}));
 control.realHistory={latest:{items:rows,offset:10,total:34},pages:{0:{items:[
  {id:1,role:'user',content:'Older request',run_id:'older-run',session_id:'session-one'},
  {id:2,role:'user',content:'Target request',run_id:'approval-run',session_id:'session-one'}
 ],offset:0,total:34}},runs:{}};
 control.requestReadPath='history';
 let releaseHistory,historyEntered;
 control.requestReadHold=new Promise(resolve=>releaseHistory=resolve);
 const historyHandlerEntered=new Promise(resolve=>historyEntered=resolve);
 control.requestReadHoldHit=historyEntered;
 const targetRead=page.waitForRequest(request=>new URL(request.url()).pathname==='/hermes/app-api/approvals/approval-1'),
  listResponse=page.waitForResponse(response=>new URL(response.url()).pathname==='/hermes/app-api/approvals'
   && response.request().method()==='GET');
 await mount(page,'?notification=notice-target');
 await targetRead;
 await detailHandlerEntered;
 const emptyList=await listResponse;
 assert.deepEqual((await emptyList.json()).items,[],'the authenticated pending-list handler returns empty');
 const placeholder=page.locator('.notification-unavailable'),messages=page.locator('.messages'),
  composer=page.getByRole('textbox',{name:'Message Hermes'});
 await page.waitForFunction(()=>document.activeElement?.classList.contains('notification-unavailable'),
  'the held initial detail leaves focus on its loading placeholder');
 assert.equal(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length,1,
  'the pending-list handler ran exactly once');
 assert.equal(calls.filter(call=>call.p==='/approvals/approval-1'&&call.method==='GET').length,1,
  'the initial exact-detail handler is held');
 assert.equal(calls.filter(call=>call.p.endsWith('/messages')&&new URLSearchParams(call.query).has('offset')).length,0,
  'history recovery waits for initial detail');
 if(moved){
  await composer.fill('Keep this draft');await composer.focus();
  await composer.evaluate(node=>node.setSelectionRange(2,7));
  await messages.evaluate(node=>{node.scrollTop=350;});
  assert.equal(await composer.evaluate(node=>document.activeElement===node),true);
  assert.deepEqual(await composer.evaluate(node=>[node.selectionStart,node.selectionEnd]),[2,7]);
  assert.ok(await messages.evaluate(node=>node.scrollTop>0),'the reader scrolls away before detail release');
 }
 if(mode==='route'){
  await toSessions(page);
  await page.getByRole('button',{name:'Second conversation',exact:true}).click();
  await composer.focus();
 }
 if(mode==='owner'){
  control.user='other-owner';
  await page.evaluate(async()=>{history.replaceState({},'','/hermes/');await app.start();});
 }
 if(mode==='route'||mode==='owner'){
  releaseDetail();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(calls.filter(call=>call.p.endsWith('/messages')&&new URLSearchParams(call.query).has('offset')).length,0,
   'stale target teardown cannot start history recovery');
  assert.equal(await page.locator('[data-approval-id="approval-1"]').count(),0);
 }else{
  const detailResponse=responseBatch(page,'/approvals/approval-1',1);
  control.approvalDetailHold=null;releaseDetail();await detailResponse;
  const card=page.locator('[data-approval-id="approval-1"]');
  if(onpage){
   await card.waitFor();
   assert.equal(await card.getAttribute('data-history-run'),'approval-run');
   assert.equal(await card.getAttribute('data-history-session'),'session-one',
    'the canonical chat anchor stays separate from original-run identity');
   assert.equal(item.run_session_id,target.run_session_id,'the exact original-run alias is retained');
   if(moved){
    assert.equal(await composer.evaluate(node=>document.activeElement===node),true,
     'first-card rendering preserves composer focus');
    assert.deepEqual(await composer.evaluate(node=>[node.selectionStart,node.selectionEnd]),[2,7]);
    assert.ok(await messages.evaluate(node=>node.scrollTop>0),'first-card rendering preserves reader scroll');
   }else assert.equal(await card.evaluate(node=>document.activeElement===node),true,
    'a reader following the placeholder sees the first card');
   assert.equal(calls.filter(call=>call.p.endsWith('/messages')&&new URLSearchParams(call.query).has('offset')).length,0,
    'an on-page target does not fetch older history');
  }else{
   await historyHandlerEntered;
   assert.equal(calls.filter(call=>call.p.endsWith('/messages')&&new URLSearchParams(call.query).has('offset')).length,1,
    'the first target card starts one bounded older-history read');
   if(moved){
    assert.equal(await composer.evaluate(node=>document.activeElement===node),true,
     'the first unplaced card preserves focus while history is held');
    assert.deepEqual(await composer.evaluate(node=>[node.selectionStart,node.selectionEnd]),[2,7]);
   }else assert.equal(await card.evaluate(node=>document.activeElement===node),true,
    'a reader following the placeholder sees the first unplaced card');
   const response=responseBatch(page,'/sessions/session-one/messages',1);
   control.requestReadHold=null;releaseHistory();await response;
   await page.waitForFunction(()=>document.querySelector('[data-approval-id="approval-1"]')
    ?.previousElementSibling?.dataset.historyRun==='approval-run');
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   assert.equal(await card.getAttribute('data-history-run'),'approval-run');
   assert.equal(await card.getAttribute('data-history-session'),'session-one');
   assert.equal(item.run_session_id,target.run_session_id,'history preserves original-run identity');
   if(moved){
    assert.equal(await composer.evaluate(node=>document.activeElement===node),true,
     'history relocation preserves focus moved before initial detail');
    assert.deepEqual(await composer.evaluate(node=>[node.selectionStart,node.selectionEnd]),[2,7]);
    assert.ok(await messages.evaluate(node=>node.scrollTop>0),'history relocation preserves reader scroll');
   }else assert.equal(await card.evaluate(node=>document.activeElement===node),true,
    'a following reader sees the card at its older-page anchor');
  }
 }
 assert.equal(calls.some(call=>call.p.endsWith('/decision')||call.p.startsWith('/auth/verify')
  ||call.p.startsWith('/runs/')),false,'target reads and history never decide or start a run');
}));
for(const mode of ['away','follow'])
test(`generated explicit status retry preserves placeholder reader (${mode})`,{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 const item=approvalRecord();
 control.notificationTarget=approvalTarget;control.sessionApprovals=[];control.approvalDetail=item;
 control.approvalDetailStatus=503;
 const emptyList=page.waitForResponse(response=>new URL(response.url()).pathname==='/hermes/app-api/approvals'
  && response.request().method()==='GET');
 // The chat must be longer than the screen, or there is no reading position to keep.
 await page.setViewportSize({width:390,height:480});
 await mount(page,'?notification=notice-target');
 assert.deepEqual((await (await emptyList).json()).items,[],'the pending-list handler returns empty');
 const placeholder=page.locator('.notification-unavailable'),
  composer=page.getByRole('textbox',{name:'Message Hermes'}),messages=page.locator('.messages');
 await page.getByRole('button',{name:'Retry status',exact:true}).waitFor();
 assert.equal(await placeholder.evaluate(node=>document.activeElement===node),
  true,'the failed initial read keeps focus on its placeholder');
 const reads=()=>calls.filter(call=>call.p==='/approvals/approval-1'&&call.method==='GET').length;
 assert.equal(reads(),1,'the initial exact-detail handler failed once');
 let releaseDetail;control.approvalDetailStatus=200;
 control.approvalDetailHold=new Promise(resolve=>releaseDetail=resolve);
 let retryHeld;const retryHandlerEntered=new Promise(resolve=>retryHeld=resolve);
 control.approvalDetailHoldHit=retryHeld;
 const retryRead=page.waitForRequest(request=>new URL(request.url()).pathname==='/hermes/app-api/approvals/approval-1');
 await page.getByRole('button',{name:'Retry status',exact:true}).click();
 await retryRead;await retryHandlerEntered;
 if(mode==='away'){
  await composer.fill('Keep this draft');await composer.focus();
  await composer.evaluate(node=>node.setSelectionRange(2,7));
  await messages.evaluate(node=>{node.scrollTop=350;});
 }
 const detailResponse=responseBatch(page,'/approvals/approval-1',1);
 control.approvalDetailHold=null;releaseDetail();await detailResponse;
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.waitFor();
 if(mode==='away'){
  assert.equal(await composer.evaluate(node=>document.activeElement===node),true,
   'movement after explicit status retry must not be stolen');
  assert.deepEqual(await composer.evaluate(node=>[node.selectionStart,node.selectionEnd]),[2,7]);
  assert.ok(await messages.evaluate(node=>node.scrollTop>0));
 }else assert.equal(await card.evaluate(node=>document.activeElement===node),true,
  'an explicit status retry still reveals the target while the reader follows');
 assert.equal(reads(),2,'Retry status makes one additional exact-detail GET only');
 assert.equal(calls.some(call=>call.p.endsWith('/decision')||call.p.startsWith('/auth/verify')
  ||call.p.startsWith('/runs/')),false,'read-only retry never decides or starts a run');
}));
for(const runSession of ['session-one','old-alias'])for(const mode of ['pending','sending','unknown'])
test(`generated ordinary paginated approval reentry (${runSession}, ${mode})`,{timeout:30000},()=>fixture(async({page,control,calls})=>{
 const pending=approvalRecord({run_session_id:runSession}),
  sibling=approvalRecord({id:'approval-2',request_id:'request-2',run_session_id:runSession});
 const rows=(offset,count)=>Array.from({length:count},(_,index)=>({id:offset+index+1,role:'user',
  content:`Request ${offset+index+1}`,run_id:offset+index===0?'approval-run':`new-${offset+index}`,session_id:'session-one'}));
 const paginated={latest:{items:rows(105,100),offset:105,total:205},
  pages:{5:{items:rows(5,100),offset:5,total:205},0:{items:rows(0,5),offset:0,total:205}},runs:{}};
 control.sessionApprovals=[pending,sibling];control.approvals=[];
 control.approvalDetails={'approval-1':pending,'approval-2':sibling};
 control.realHistory=mode==='pending'?paginated:{latest:{items:rows(0,1),offset:0,total:1},pages:{},runs:{}};
 control.activeRun={id:mode==='pending'?'new-run':'approval-run',session_id:mode==='pending'?'session-one':runSession,
  status:mode==='pending'?'running':'waiting_for_approval',input:'Current request'};
 let releaseDecision;control.decisionHold=new Promise(resolve=>releaseDecision=resolve);
 await page.getByRole('button',{name:'First conversation',exact:true}).click();
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.waitFor();
 if(mode!=='pending'){
  await holdPasskey(page);
  await card.getByRole('button',{name:'Approve once',exact:true}).click();
  await page.waitForFunction(()=>window.passkeyRequest?.started);
  const posted=page.waitForRequest(request=>new URL(request.url()).pathname==='/hermes/app-api/approvals/approval-1/decision');
  await page.evaluate(()=>finishPasskey());await posted;
  if(mode==='unknown'){
   control.decisionStatus=503;releaseDecision();
   await card.getByRole('heading',{name:'Decision status unknown',exact:true}).waitFor();
  }
  await toSessions(page);
  control.sessionApprovals=[];control.realHistory=paginated;
  control.activeRun={id:'new-run',session_id:'session-one',status:'running',input:'Latest request'};
  await page.getByRole('button',{name:'First conversation',exact:true}).click();
 }
 await page.waitForFunction(()=>document.querySelector('[data-approval-id="approval-1"]')?.previousElementSibling?.dataset.historyRun==='approval-run');
 const older=calls.filter(call=>call.p==='/sessions/session-one/messages' && new URLSearchParams(call.query).has('offset'));
 assert.deepEqual(older.map(call=>Number(new URLSearchParams(call.query).get('offset'))),[5,0],
  'the generated UI requests actual earlier pages once, shared by both approvals');
 assert.ok(calls.some(call=>call.p==='/approvals' && new URLSearchParams(call.query).get('session_id')==='session-one'));
 assert.equal(calls.some(call=>call.p.startsWith('/inbox/')),false);
 assert.equal(await card.count(),1);
 assert.ok(await card.evaluate(node=>!!(node.compareDocumentPosition(document.querySelector('[data-history-run="new-105"]')) & Node.DOCUMENT_POSITION_FOLLOWING)));
 assert.equal(await card.locator('button:enabled').count(),mode==='pending'?2:0);
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,mode==='pending'?0:1);
 assert.equal(calls.filter(call=>call.p==='/auth/verify/options').length,mode==='pending'?0:1);
 assert.equal(calls.filter(call=>call.p==='/auth/verify/finish').length,mode==='pending'?0:1);
 if(mode==='sending'){
  releaseDecision();await card.getByRole('heading',{name:'Resolved',exact:true}).waitFor();
  assert.equal(await card.evaluate(node=>node.previousElementSibling?.dataset.historyRun),'approval-run');
  assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,1);
 }
 await page.evaluate(()=>app.destroy());
}));
async function holdPasskey(page){
 await page.evaluate(()=>{
  window.PublicKeyCredential=function(){};
  let resolve,reject;
  window.passkeyRequest={started:false};
  Object.defineProperty(navigator,'credentials',{configurable:true,value:{get:()=>{passkeyRequest.started=true;return new Promise((yes,no)=>{resolve=yes;reject=no;});}}});
  window.finishPasskey=()=>resolve({id:'fixture',rawId:new Uint8Array([1]).buffer,type:'public-key',response:{clientDataJSON:new Uint8Array([1]).buffer},getClientExtensionResults:()=>({})});
  window.cancelPasskey=()=>reject(new DOMException('Passkey cancelled','NotAllowedError'));
 });
}
for(const outcome of ['error','missing','route','owner'])
test(`generated ordinary history recovery preserves discovery and reader (${outcome})`,{timeout:30000},()=>fixture(async({page,control,calls})=>{
 const pending=approvalRecord();
 control.approvals=[];control.sessionApprovals=[pending];
 const rows=Array.from({length:100},(_,i)=>({id:i+6,role:'user',content:`New request ${i}`,
  run_id:`new-${i}`,session_id:'session-one'}));
 control.realHistory={latest:{items:rows,offset:5,total:105},pages:{0:{items:[
  {id:1,role:'user',content:'Original request',run_id:outcome==='missing'?'deleted-other':'approval-run',session_id:'session-one'},
  ...Array.from({length:4},(_,i)=>({id:i+2,role:'user',content:`Old request ${i}`,run_id:`old-${i}`,session_id:'session-one'}))
 ],offset:0,total:105}},runs:{}};
 let release;control.requestReadPath='history';control.requestReadHold=new Promise(resolve=>release=resolve);
 control.requestReadErrors=outcome==='error'?1:0;
 const requested=page.waitForRequest(request=>{
  const url=new URL(request.url());return url.pathname==='/hermes/app-api/sessions/session-one/messages'
   && url.searchParams.has('offset');
 });
 await page.getByRole('button',{name:'First conversation',exact:true}).click();await requested;
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.waitFor();
 const before=await page.evaluate(()=>{
  const messages=document.querySelector('.messages'),anchor=document.querySelector('[data-history-run="new-40"]'),
   input=document.querySelector('.composer textarea');
  messages.scrollTop+=anchor.getBoundingClientRect().top-messages.getBoundingClientRect().top-50;
  input.focus({preventScroll:true});input.value='Unsent draft';input.setSelectionRange(3,6);
  return anchor.getBoundingClientRect().top;
 });
 if(outcome==='route')await toSessions(page);
 if(outcome==='owner'){control.user='other-owner';await page.evaluate(()=>app.start());}
 release();control.requestReadHold=null;
 if(['route','owner'].includes(outcome)){
  await page.getByRole('heading',{name:'Sessions',exact:true}).waitFor();
  assert.equal(await card.count(),0);
  assert.equal(await page.locator('[data-history-run="approval-run"]').count(),0);
 }else{
  const group=page.getByRole('region',{name:'Approvals outside loaded history',exact:true});
  await group.getByRole('heading',{name:outcome==='error'?'Approval history unavailable':'Approval request not found in saved history',exact:true}).waitFor();
  assert.equal(await group.locator('.approval-card').count(),1);
  assert.equal(await card.locator('button:enabled').count(),2);
  if(outcome==='error'){
   // Retry is a history read, not a decision or a new model request.
   control.requestReadHold=new Promise(resolve=>release=resolve);
   const retried=page.waitForRequest(request=>{
    const url=new URL(request.url());return url.pathname==='/hermes/app-api/sessions/session-one/messages'
     && url.searchParams.has('offset');
   });
   await group.getByRole('button',{name:'Retry approval history',exact:true}).click();await retried;
   await page.evaluate(()=>{
    const messages=document.querySelector('.messages'),anchor=document.querySelector('[data-history-run="new-40"]');
    messages.scrollTop+=anchor.getBoundingClientRect().top-messages.getBoundingClientRect().top-50;
    const input=document.querySelector('.composer textarea');input.focus({preventScroll:true});input.setSelectionRange(3,6);
   });
   release();control.requestReadHold=null;
   await page.waitForFunction(()=>document.querySelector('[data-approval-id="approval-1"]')?.previousElementSibling?.dataset.historyRun==='approval-run');
  }
  const after=await page.evaluate(()=>({
   top:document.querySelector('[data-history-run="new-40"]').getBoundingClientRect().top,
   focused:document.activeElement===document.querySelector('.composer textarea'),
   selection:[document.activeElement.selectionStart,document.activeElement.selectionEnd]
  }));
  assert.ok(Math.abs(after.top-before)<2,`history recovery must preserve the reader anchor: ${before} -> ${after.top}`);
  assert.equal(after.focused,true);assert.deepEqual(after.selection,[3,6]);
  assert.equal(await card.count(),1);
 }
 assert.equal(calls.filter(call=>call.p==='/sessions/session-one/messages' && new URLSearchParams(call.query).has('offset')).length,outcome==='error'?2:1);
 assert.equal(calls.filter(call=>call.p.endsWith('/decision') || call.p.startsWith('/auth/verify') || call.p==='/runs').length,0);
 await page.evaluate(()=>app.destroy());
}));
test('sessions list has a compact heading and Search Filter Settings toolbar without summary',{timeout:30000},()=>fixture(async({page})=>{
 await page.getByRole('button',{name:'First conversation',exact:true}).waitFor();
 assert.equal(await page.getByRole('heading',{name:'Sessions',exact:true}).count(),1);
 assert.deepEqual(await page.locator('.history-toolbar > button').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('aria-label'))),['Search sessions','Filter sessions','Settings']);
 assert.equal(await page.locator('.list-summary').count(),0);
}));
test('notification choices are local drafts until the explicit Save button is pressed',{timeout:30000},()=>fixture(async({page,calls,control})=>{
 await settings(page);await check(page,'Approvals',true);
 await page.getByRole('checkbox',{name:'Approvals',exact:true}).uncheck();
 await page.getByRole('checkbox',{name:'Hide notification details',exact:true}).check();
 await page.waitForTimeout(100);
 assert.equal(calls.filter(c=>c.method==='PUT').length,0,'editing choices must not autosave');
 assert.equal(control.preferences.categories.approval,true);
 await page.getByRole('button',{name:'Save notification preferences',exact:true}).click();
 await page.getByText('Notification preferences saved.',{exact:true}).waitFor();
 assert.equal(calls.filter(c=>c.method==='PUT').length,1);
 assert.equal(control.preferences.categories.approval,false);assert.equal(control.preferences.hide_details,true);
}));
test('notification master is one effective switch above choices and never saves dirty choices',{timeout:30000},()=>fixture(async({page,control,calls})=>{
 control.preferences.enabled=false;await settings(page);
 const master=page.getByRole('switch',{name:'Notifications on this device',exact:true});await master.waitFor();
 assert.equal(await master.getAttribute('aria-checked'),'false');
 assert.equal(await page.getByRole('checkbox').count(),0);
 assert.equal(await page.getByRole('button',{name:'Enable notifications',exact:true}).count(),0);
 await master.click();await page.getByText('Notifications enabled.',{exact:true}).waitFor();
 assert.equal(await master.getAttribute('aria-checked'),'true');await check(page,'Approvals',true);
 assert.equal(await page.getByRole('checkbox',{name:'Push notifications on this device',exact:true}).count(),0);
 await page.getByRole('checkbox',{name:'Approvals',exact:true}).uncheck();
 await page.getByRole('checkbox',{name:'Hide notification details',exact:true}).check();
 await master.click();await page.getByText('Notifications disabled.',{exact:true}).waitFor();
 assert.equal(control.preferences.enabled,false);assert.equal(control.preferences.categories.approval,true);assert.equal(control.preferences.hide_details,false);
 assert.equal(await page.getByRole('checkbox').count(),0);
 await master.click();await page.getByText('Notifications enabled.',{exact:true}).waitFor();
 await check(page,'Approvals',false);await check(page,'Hide notification details',true);
 await page.getByRole('button',{name:'Save notification preferences',exact:true}).click();
 await page.getByText('Notification preferences saved.',{exact:true}).waitFor();
 assert.equal(control.preferences.categories.approval,false);assert.equal(control.preferences.hide_details,true);
 const layout=await page.evaluate(()=>({master:document.querySelector('.push-master').getBoundingClientRect().bottom,choices:document.querySelector('.push-preference').getBoundingClientRect().top,border:getComputedStyle(document.querySelector('.push-master')).borderWidth}));
 assert.ok(layout.master<=layout.choices);assert.notEqual(layout.border,'0px');
 assert.ok(calls.some(c=>c.p==='/push/subscriptions' && c.method==='POST'));
}));
test('mobile Sessions and notification Settings have readable light dark master controls',{timeout:60000},()=>fixture(async({page})=>{
 await mkdir(fileURLToPath(artifactURL()),{recursive:true});
 const capture=async(name,locator=page)=>{
  const path=fileURLToPath(artifactURL(name));await locator.screenshot({path});
  if(process.env.HERMES_SETTINGS_PROOF_DIR){await mkdir(process.env.HERMES_SETTINGS_PROOF_DIR,{recursive:true,mode:0o700});await copyFile(path,process.env.HERMES_SETTINGS_PROOF_DIR+'/'+name);}
 };
 for(const theme of ['light','dark']){
  await settings(page);await page.getByRole('combobox',{name:'Appearance'}).selectOption(theme);
  await toSessions(page);await page.getByRole('heading',{name:'Sessions',exact:true}).waitFor();
  await capture(`sessions-390-${theme}.png`);
  await settings(page);let master=await checkMaster(page,theme==='light');
  if(theme==='dark'){await master.click();await page.getByText('Notifications enabled.',{exact:true}).waitFor();}
  // Measure the settled state, not an intermediate frame of the shared button background transition.
  await master.evaluate(async el=>{getComputedStyle(el).backgroundColor;await Promise.all(el.getAnimations().map(animation=>animation.finished));});
  const visual=await master.evaluate(el=>{
   const style=getComputedStyle(el),box=el.getBoundingClientRect(),luma=color=>color.match(/[\d.]+/g).slice(0,3).map(Number).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
   const a=luma(style.color),b=luma(style.backgroundColor);return {contrast:(Math.max(a,b)+.05)/(Math.min(a,b)+.05),width:box.width,height:box.height,overflow:document.documentElement.scrollWidth>innerWidth};
  });
  assert.ok(visual.contrast>=4.5,`${theme} master text needs AA contrast: ${JSON.stringify(visual)}`);assert.ok(visual.width>=44 && visual.height>=44);assert.equal(visual.overflow,false);
  await page.locator('.notification-settings > summary').evaluate(el=>el.scrollIntoView({block:'start'}));
  await capture(`settings-enabled-390-${theme}.png`);
  await page.getByRole('button',{name:'Save notification preferences',exact:true}).scrollIntoViewIfNeeded();
  await capture(`settings-preferences-390-${theme}.png`);
  await master.click();await page.getByText('Notifications disabled.',{exact:true}).waitFor();assert.equal(await page.getByRole('checkbox').count(),0);
  await page.locator('.notification-settings > summary').evaluate(el=>el.scrollIntoView({block:'start'}));
  await capture(`settings-disabled-390-${theme}.png`);
 }
}));
test('failed notification disable remains enabled through pending error and explicit retry',{timeout:30000},()=>fixture(async({page,control})=>{
 await settings(page);const master=await checkMaster(page,true);
 let release;control.hold=new Promise(r=>release=r);control.putError=true;
 await master.click();await page.getByText('Disabling notifications…',{exact:true}).waitFor();
 assert.equal(await master.isDisabled(),true);assert.equal(await master.getAttribute('aria-checked'),'true');
 assert.equal(await page.getByRole('checkbox',{name:'Approvals',exact:true}).isDisabled(),true);
 control.hold=null;release();await page.getByText(/Could not change notifications\./).waitFor();
 await checkMaster(page,true);assert.equal(control.preferences.enabled,true);
 control.putError=false;await page.getByRole('button',{name:'Retry changing notifications',exact:true}).click();
 await page.getByText('Notifications disabled.',{exact:true}).waitFor();await checkMaster(page,false);
}));
test('retrying a failed disable retains disable intent after browser permission changes',{timeout:30000},()=>fixture(async({page,control,calls})=>{
 await settings(page);await checkMaster(page,true);control.putError=true;
 await page.getByRole('switch').click();await page.getByText(/Could not change notifications\./).waitFor();
 control.putError=false;await page.evaluate(()=>{fixturePush.permission='denied';});
 await page.getByRole('button',{name:'Retry changing notifications',exact:true}).click();
 await page.waitForTimeout(100);
 assert.equal(control.preferences.enabled,false,'retry must still turn the saved policy OFF, not reinterpret the gesture as enabling');
 assert.equal(await page.evaluate(()=>fixturePush.prompts),0,'retrying disable must never request notification permission');
 assert.deepEqual(calls.filter(c=>c.method==='PUT').map(c=>c.body.enabled),[false,false]);
}));
test('denied permission never invents enabled delivery or changes preferences',{timeout:30000},()=>fixture(async({page,calls,control})=>{
 await device(page);await page.evaluate(()=>{fixturePush.permission='denied';});await settings(page);await checkMaster(page,false);
 assert.equal(await page.evaluate(()=>fixturePush.prompts),0);
 await page.getByRole('switch').click();await page.getByText(/Notifications were not allowed/).waitFor();
 await checkMaster(page,false);assert.equal(await page.getByRole('checkbox').count(),0);assert.equal(control.preferences.revision,0);
 assert.equal(calls.filter(c=>c.method==='POST' || c.method==='PUT').length,0);
}));
for(const departure of ['route','owner','logout','destroy'])test(`notification setup stops after stale permission across ${departure}`,{timeout:30000},()=>fixture(async({page,calls,control})=>{
 await device(page);await page.evaluate(()=>{fixturePush.permission='default';Notification.requestPermission=()=>new Promise(resolve=>window.releasePermission=()=>{fixturePush.permission='granted';resolve('granted');});});
 await settings(page);await checkMaster(page,false);await page.getByRole('switch').click();await page.getByText('Enabling notifications…',{exact:true}).waitFor();
 if(departure==='route')await toSessions(page);
 if(departure==='owner'){control.user='new-owner';await page.evaluate(()=>app.start());}
 if(departure==='logout'){
  // Keep logout pending long enough to expose releasing permission on click alone.
  // The late permission below is meant to cross completed logout, not its request.
  control.logoutDelay=1000;
  await page.getByRole('button',{name:'Sign out',exact:true}).click();
  await page.getByRole('button',{name:'Sign in with a passkey',exact:true}).waitFor();
  await page.waitForFunction(()=>app.state.user===null);
 }
 if(departure==='destroy')await page.evaluate(()=>app.destroy());
 await page.evaluate(()=>releasePermission());await page.waitForTimeout(100);
 assert.equal(calls.filter(c=>c.p==='/push/subscriptions' || c.p==='/push/preferences' && c.method==='PUT').length,0);
 assert.equal(await page.getByText('Notifications enabled.',{exact:true}).count(),0);
}));
test('failed preference reads fail closed and rejected saves retain local choices for explicit retry',{timeout:30000},()=>fixture(async({page,control,calls})=>{
 control.getError=true;await settings(page);
 await page.getByText('Could not load notification preferences.',{exact:true}).waitFor();
 assert.equal(await page.getByRole('checkbox').count(),0,'no editable fabricated defaults');
 control.getError=false;
 await page.getByRole('button',{name:'Retry loading preferences',exact:true}).click();
 await check(page,'Request completions',true);
 control.putError=true;
 await page.getByRole('checkbox',{name:'Request completions',exact:true}).click();
 await saveChoices(page);
 await page.getByText('Could not save notification preferences. Your choices are kept locally; review and retry saving.',{exact:true}).waitFor();
 assert.equal(await page.getByRole('checkbox',{name:'Request completions',exact:true}).isChecked(),false);
 assert.equal(control.preferences.categories.completion,true,'definite rejection did not commit the local choice');
 control.putError=false;
 await page.getByRole('button',{name:'Retry saving preferences',exact:true}).click();
 await page.getByText('Notification preferences saved.',{exact:true}).waitFor();
 await check(page,'Request completions',false);
 assert.equal(calls.filter(c=>c.method==='PUT').length,2);
 // A malformed server response must not invent valid preferences either.
 control.preferences={enabled:true,categories:{completion:true},hide_details:false};
 await settings(page);await page.getByText('Could not load notification preferences.',{exact:true}).waitFor();
 assert.equal(await page.getByRole('checkbox').count(),0);
}));
test('preference responses and detached controls cannot act after owner changes',{timeout:30000},()=>fixture(async({page,control,calls})=>{
 await settings(page);await check(page,'Approvals',true);
 await page.evaluate(()=>{window.oldPush=document.querySelector('.push-preferences');});
 let release;control.hold=new Promise(r=>release=r);
 await page.getByRole('checkbox',{name:'Approvals',exact:true}).uncheck();
 await saveChoices(page);
 await page.getByText('Saving notification preferences…',{exact:true}).waitFor();
 control.user='fixture-second-owner';await page.evaluate(()=>app.start());
 control.hold=null;release();await page.waitForTimeout(100);
 await page.evaluate(()=>{const input=oldPush.querySelector('input');input.checked=false;input.dispatchEvent(new Event('change'));});
 assert.equal(calls.filter(c=>c.method==='PUT').length,1);
 assert.equal(await page.getByText('Notification preferences saved.',{exact:true}).count(),0);
 await settings(page);await check(page,'Approvals',false);
 await page.evaluate(()=>app.destroy());
 const before=calls.length;await page.evaluate(()=>{const input=document.querySelector('.push-preferences input');input.dispatchEvent(new Event('change'));});
 await page.waitForTimeout(80);assert.equal(calls.length,before);
}));
test('mobile preference labels keep touch targets and checkboxes in a bounded row',{timeout:30000},()=>fixture(async({page})=>{
 await settings(page);await checkMaster(page,true);
 const boxes=await page.locator('.push-preference').evaluateAll(rows=>rows.map(row=>({height:row.getBoundingClientRect().height,input:row.querySelector('input').getBoundingClientRect().width,width:row.getBoundingClientRect().width})));
 assert.ok(boxes.every(b=>b.height>=44 && b.input<=28 && b.width<=390),'scoped mobile rows need 44px targets and compact checkbox widths');
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
}));
test('conversation presence heartbeats only while focused and revokes on leave',{timeout:30000},()=>fixture(async({page,calls})=>{
 await page.clock.install();
 const presence=()=>calls.filter(c=>c.p==='/push/presence');
 assert.equal(presence().length,0);
 await page.getByRole('button',{name:/First conversation/}).click();
 await page.waitForFunction(()=>document.querySelector('.messages'));
 await page.waitForTimeout(100);
 assert.equal(presence().length,1,'opening a verified owned conversation announces visible presence');
 assert.deepEqual({...presence()[0].body,client_id:'tab'},{client_id:'tab',session_id:'session-one',visible:true,sequence:1});
 assert.ok(presence()[0].body.client_id.length>=20 && presence()[0].body.client_id.length<=80);
 assert.equal(presence()[0].csrf,'fixture-csrf');
 await page.clock.fastForward(15000);await page.waitForTimeout(50);
 assert.equal(presence().length,2,'15 second heartbeat');
 await page.evaluate(()=>dispatchEvent(new Event('blur')));await page.waitForTimeout(50);
 assert.equal(presence().at(-1).body.visible,false);
 const hiddenCount=presence().length;await page.clock.fastForward(60000);await page.waitForTimeout(50);assert.equal(presence().length,hiddenCount);
 await page.evaluate(()=>dispatchEvent(new Event('focus')));await page.waitForTimeout(50);
 assert.equal(presence().at(-1).body.visible,true);
 await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'));});await page.waitForTimeout(50);
 assert.equal(presence().at(-1).body.visible,false);
 const visibilityCount=presence().length;await page.clock.fastForward(60000);await page.waitForTimeout(50);assert.equal(presence().length,visibilityCount);
 await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});document.dispatchEvent(new Event('visibilitychange'));});await page.waitForTimeout(50);
 assert.equal(presence().at(-1).body.visible,true);
 await settings(page);await check(page,'Approvals',true);assert.equal(presence().at(-1).body.visible,false);
 const genericCount=presence().length;await page.clock.fastForward(60000);await page.waitForTimeout(50);assert.equal(presence().length,genericCount,'generic settings never suppress conversation notifications');
 await toSessions(page);await page.getByRole('button',{name:/Second conversation/}).click();await page.waitForTimeout(80);
 assert.equal(presence().at(-1).body.session_id,'session-two');assert.equal(presence().at(-1).body.visible,true);
 const client=presence()[0].body.client_id;assert.ok(presence().every(c=>c.body.client_id===client));
 assert.deepEqual(presence().map(c=>c.body.sequence),presence().map((_,i)=>i+1));
 await page.evaluate(()=>app.destroy());await page.waitForTimeout(50);assert.equal(presence().at(-1).body.visible,false);
 const final=presence().length;await page.evaluate(()=>{dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));});await page.clock.fastForward(60000);await page.waitForTimeout(50);assert.equal(presence().length,final);
 assert.ok(calls.every(c=>c.method!=='POST' || ['/push/presence','/push/subscriptions'].includes(c.p)),'presence never submits, navigates, or changes history');
 assert.equal(calls.filter(c=>c.p==='/push/subscriptions').length,1,'opening Settings confirms the registration once; presence adds none');
}));
async function pushWorker({page,context,sw}) {
 await page.evaluate(async sw=>{await navigator.serviceWorker.register('./'+sw,{scope:'/hermes/'});await navigator.serviceWorker.ready;},sw);
 const worker=context.serviceWorkers()[0];assert.ok(worker,'real generated service worker activated');
 await worker.evaluate(()=>{self.notifications=[];self.registration.showNotification=async(title,options)=>{notifications.push({title,...options});};});
 return {worker,push:async data=>worker.evaluate(async data=>{const event=new Event('push');event.data={json:()=>data};let pending;event.waitUntil=p=>pending=p;self.dispatchEvent(event);await pending;return notifications.at(-1);},data)};
}
test('generated service worker renders validated informative previews with inbox identity',{timeout:30000},()=>fixture(async fixture=>{
 const {push,worker}=await pushWorker(fixture);
 const payload={title:'Request complete',body:'Your document is ready for review.',inbox_id:'notice-123',url:fixture.url+'?inbox=notice-123'};
 const displayed=await push(payload);
 assert.equal(displayed.title,payload.title);assert.equal(displayed.body,payload.body);
 assert.equal(displayed.tag,'hermes-notice-123');assert.equal(displayed.data.url,fixture.url+'?notification=notice-123');
 assert.equal(displayed.icon,new URL('./'+(await readdir(fixture.dir+'/icons')).find(n=>/^icon-192\./.test(n)),fixture.url+'icons/').pathname);
 assert.equal(displayed.image,undefined);assert.equal(displayed.actions,undefined);
 const privacy=await push({...payload,title:'Hermes',body:'Open Hermes to read your update.'});
 assert.equal(privacy.title,'Hermes');assert.equal(privacy.body,'Open Hermes to read your update.');
 const cached=await worker.evaluate(async()=>{const all=[];for(const name of await caches.keys())for(const req of await (await caches.open(name)).keys())all.push(req.url);return all;});
 assert.ok(cached.length>10);assert.ok(cached.every(url=>!url.includes('app-api')),'worker never caches authentication or conversation responses');
}));
test('two tabs reject stale preference revisions without overwriting privacy or master',{timeout:60000},()=>fixture(async({page,context,mount,control,calls})=>{
 const second=await context.newPage();await mount(second);
 await page.bringToFront();await settings(page);await second.bringToFront();await settings(second);
 await check(page,'Hide notification details',false);await check(second,'Hide notification details',false); await page.bringToFront();
 await page.getByRole('checkbox',{name:'Hide notification details',exact:true}).click();
 await saveChoices(page);
 await page.getByText('Notification preferences saved.',{exact:true}).waitFor();
 await second.bringToFront();
 await second.getByRole('switch',{name:'Notifications on this device',exact:true}).click();
 await second.getByText('Notification preferences changed elsewhere. Current settings loaded; review and try your change again.',{exact:true}).waitFor();
 await check(second,'Hide notification details',true);await checkMaster(second,true);
 assert.equal(await second.getByRole('button',{name:'Retry saving preferences',exact:true}).count(),0,'no blind retry of stale full payload');
 assert.equal(calls.filter(c=>c.method==='PUT').length,2); 
 await second.getByRole('switch',{name:'Notifications on this device',exact:true}).click();
 await second.getByText('Notifications disabled.',{exact:true}).waitFor();
 await page.bringToFront();
 await page.getByRole('checkbox',{name:'Approvals',exact:true}).click();
 await saveChoices(page);
 await page.getByText('Notification preferences changed elsewhere. Current settings loaded; review and try your change again.',{exact:true}).waitFor();
 await checkMaster(page,false);assert.equal(await page.getByRole('checkbox').count(),0);assert.equal(await page.locator('input[name=hide_details]').isChecked(),true);assert.equal(await page.locator('input[name=approval]').isChecked(),true);
 assert.equal(control.preferences.revision,2);assert.equal(control.preferences.enabled,false);assert.equal(control.preferences.hide_details,true);
 assert.match(await page.locator('.notification-settings').innerText(),/Changes apply to notifications not yet sent\. Already sent or displayed previews cannot be recalled\./);
 for(const revision of [-1,1.5,'2',null]){control.preferences={...defaults(),revision};await settings(page);await page.getByText('Could not load notification preferences.',{exact:true}).waitFor();assert.equal(await page.getByRole('checkbox').count(),0);}
}));
test('service worker rejects malformed previews and binds navigation and tag to one safe inbox ID',{timeout:30000},()=>fixture(async fixture=>{
 const {push,worker}=await pushWorker(fixture),base=fixture.url;
 for(const data of [null,[],42,'legacy',{}, {title:'Safe',body:'x'.repeat(181)}, {title:'x'.repeat(101),body:'Safe'}, {title:123,body:'Safe'}, {title:'Safe',body:'<img src=x>'}, {title:'Safe',body:'[Click](https://evil.test)'}, {title:'Safe',body:'https://evil.test/path'}, {title:'Safe\u202e',body:'Spoof'}, {title:'Safe',body:'line\ncontrol'}]){
  const shown=await push(data && typeof data==='object' && !Array.isArray(data) ? {...data,inbox_id:'notice-123'} : data);assert.equal(shown.title,'Hermes');assert.equal(shown.body,'Open Hermes to read your update.');
 }
 for(const inbox_id of [{toString:'bad'},123,'x'.repeat(129),'../private','bad\nID']){
  const shown=await push({title:'Safe',body:'Safe',inbox_id,url:base+'?inbox=other'});
  assert.equal(shown.tag,undefined,'malformed ID cannot control notification grouping');assert.equal(shown.data.url,base);
 }
 for(const url of ['https://evil.test/hermes/?inbox=other',base+'?inbox=other#approve',base+'../app-api/approvals/a',base+'?inbox=notice-123&approve=yes']){
  const shown=await push({title:'Safe',body:'Safe',inbox_id:'notice-123',url});
  assert.equal(shown.tag,'hermes-notice-123');assert.equal(shown.data.url,base+'?notification=notice-123','tag and destination refer to the same opaque notification');
 }
 const clicks=await worker.evaluate(async()=>{
  const calls=[];self.clients.matchAll=async()=>[{url:self.location.origin+'/hermes/',navigate:async url=>calls.push(['navigate',url]),focus:async()=>calls.push(['focus'])}];
  self.clients.openWindow=async url=>calls.push(['open',url]);
  self.fetch=async()=>{throw new Error('notification click must not fetch or mutate');};
  for(const url of ['https://evil.test/hermes/?inbox=n',self.location.origin+'/hermes/?inbox=notice-123&approve=1#send',self.location.origin+'/hermes/?notification=notice-123&approve=1']){
   const event=new Event('notificationclick');event.notification={data:{url},close:()=>calls.push(['close'])};let pending;event.waitUntil=p=>pending=p;self.dispatchEvent(event);await pending;
  }
  return calls;
 });
 assert.deepEqual(clicks,[['close'],['navigate',base],['focus'],['close'],['navigate',base+'?inbox=notice-123'],['focus'],['close'],['navigate',base+'?notification=notice-123'],['focus']]);
}));
test('generated app restores opaque and legacy notification links to the exact older request',{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 control.notificationTarget={kind:'request',session_id:'session-one',run_id:'older-run',run_session_id:'session-one'};
 for(const target of ['?notification=notice-target','?inbox=notice-target']){
  await mount(page,target);
  await page.locator('[data-notification-run="older-run"]').waitFor();
  const card=page.locator('[data-notification-run="older-run"]');
  assert.match(await card.innerText(),/Original request/);assert.match(await card.innerText(),/Exact notification result/);
  assert.equal(await page.getByRole('heading',{name:'Exact notification chat'}).count(),1);
  assert.ok(calls.some(call=>call.p==='/inbox/notice-target/target'));
  assert.ok(calls.some(call=>call.p==='/sessions/session-one/messages' && call.method==='GET'));
  assert.ok(calls.some(call=>call.p==='/runs/older-run'));
  assert.equal(await page.locator('.bottom-nav [aria-current="page"]').getAttribute('data-view'),'chats');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 }
}));
test('generated app retries temporary opaque target failures for both routes without deciding approvals',{timeout:60000},()=>fixture(async({page,control,calls,mount})=>{
 for(const route of ['?notification=notice-target','?inbox=notice-target']){
 for(const kind of ['request','approval']){
  await page.evaluate(()=>window.app?.destroy());
  calls.splice(0);
  control.notificationTargetErrors=2;
  control.notificationTarget=kind==='request'
   ? {kind,session_id:'session-one',run_id:'older-run',run_session_id:'session-one'}
   : {...approvalTarget};
  control.approvals=kind==='approval'?[approvalRecord()]:[];
  control.approvalDetail=kind==='approval'?approvalRecord():null;
  await mount(page,route);
  await page.getByRole('heading',{name:'Notification could not be opened'}).waitFor();
  const retry=page.getByRole('button',{name:'Retry notification'});
  assert.equal(await retry.count(),1);
  const retryResponse=responseBatch(page,'/inbox/notice-target/target',1);
  await retry.click();
  await retryResponse;
  const secondRetry=page.getByRole('button',{name:'Retry notification'});
  await secondRetry.waitFor();
  assert.equal(await secondRetry.isEnabled(),true,'repeated temporary errors stay recoverable');
  await secondRetry.click();
  if(kind==='request'){
   const request=page.locator('[data-notification-run="older-run"]');
   await request.waitFor();
   assert.match(await request.innerText(),/Original request/);
   assert.match(await request.innerText(),/Exact notification result/);
  }else{
   const card=page.locator('[data-approval-id="approval-1"]');
   await card.waitFor();
   await page.getByRole('button',{name:'Approve once'}).waitFor();
   await page.getByRole('button',{name:'Deny'}).waitFor();
   assert.equal(await card.locator('button').count(),2);
   assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
   assert.equal(await page.locator('[data-notification-run]').count(),0);
  }
  assert.equal(await page.locator('.notification-target-retry').count(),0);
  assert.equal(calls.filter(call=>call.p==='/inbox/notice-target/target').length,3);
 }
 }
}));
const scrollableRequestHistory=()=>({
 latest:{items:Array.from({length:40},(_,index)=>({id:index+3,role:index%2?'assistant':'user',
  content:`Newer history ${index}: unrelated request or result`,run_id:`newer-${index}`,session_id:'session-one'})),offset:2,total:42},
 pages:{0:{items:[{id:1,role:'user',content:'Original request',run_id:'older-run',session_id:'session-one'},
  {id:2,role:'assistant',content:'Original history result',run_id:'older-run',session_id:'session-one'}],offset:0,total:42}},
 runs:{'older-run':{id:'older-run',session_id:'session-one',input:'Original request',status:'completed',
  output:'Exact notification result',created_at:1,updated_at:2}}
});
for(const read of ['initial','run','history'])test(`generated ${read} request recovery reveals and focuses the exact older target`,{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 control.notificationTarget={kind:'request',session_id:'session-one',run_id:'older-run',run_session_id:'session-one'};
 control.realHistory=scrollableRequestHistory();
 control.requestReadPath=read;control.requestReadErrors=read==='initial'?0:1;
 await mount(page,'?notification=notice-target');
 if(read!=='initial'){
  const retry=page.getByRole('button',{name:'Retry request details',exact:true});
  await retry.waitFor();
  assert.equal(await page.locator('[data-notification-run]').count(),0);
  await retry.click();
 }
 const target=page.locator('[data-notification-run="older-run"]');
 await target.waitFor();
 const position=await target.evaluate(node=>{
  const transcript=node.closest('.messages'),view=transcript.getBoundingClientRect(),rect=node.getBoundingClientRect();
  return {scrollable:transcript.scrollHeight>transcript.clientHeight,
   inside:rect.top>=view.top && rect.bottom<=view.bottom,focused:document.activeElement===node};
 });
 assert.equal(position.scrollable,true,'realistic newer history must overflow the transcript');
 assert.equal(position.inside,true,'the recovered original target must be inside the transcript viewport');
 assert.equal(position.focused,true,'focus must be on the exact recovered article');
 assert.match(await target.innerText(),/Original request[\s\S]*Exact notification result/);
 assert.equal(await target.count(),1);
 assert.equal(await page.locator('.user-message').filter({hasText:'Original request'}).count(),1,'history is inserted once');
 assert.equal(await page.getByRole('button',{name:'Retry request details',exact:true}).count(),0);
 assert.equal(calls.filter(call=>call.p==='/runs/older-run').length,read==='run'?2:1);
 assert.equal(calls.filter(call=>call.p==='/sessions/session-one/messages' && call.query.includes('offset=')).length,read==='history'?2:1);
 assert.equal(calls.filter(call=>call.p.startsWith('/runs/') && call.method!=='GET'
  || call.p.includes('/decision') || call.p.startsWith('/auth/verify')).length,0,'target recovery is read-only');
}));
for(const read of ['run','history'])test(`late generated ${read} request retry cannot focus or scroll a newer chat`,{timeout:30000},()=>fixture(async({page,control,mount})=>{
 control.notificationTarget={kind:'request',session_id:'session-one',run_id:'older-run',run_session_id:'session-one'};
 control.realHistory=scrollableRequestHistory();control.requestReadPath=read;control.requestReadErrors=1;
 await mount(page,'?notification=notice-target');
 const retry=page.getByRole('button',{name:'Retry request details',exact:true});await retry.waitFor();
 let release;control.requestReadHold=new Promise(resolve=>release=resolve);
 const path=read==='run'?'/runs/older-run':'/sessions/session-one/messages';
 const request=page.waitForRequest(req=>new URL(req.url()).pathname.endsWith(path)
  && (read==='run' || new URL(req.url()).searchParams.has('offset')));
 const response=page.waitForResponse(res=>new URL(res.url()).pathname.endsWith(path)
  && (read==='run' || new URL(res.url()).searchParams.has('offset')));
 await retry.click();await request;
 await toSessions(page);
 await page.getByRole('button',{name:/Second conversation/}).click();
 const composer=page.getByRole('textbox',{name:'Message Hermes'});await composer.waitFor();await composer.focus();
 const before=await page.locator('.messages').evaluate(node=>node.scrollTop);
 control.requestReadHold=null;release();await response;
 await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
 assert.equal(await page.locator('[data-notification-run]').count(),0);
 assert.equal(await composer.evaluate(node=>document.activeElement===node),true,'late completion keeps newer chat focus');
 assert.equal(await page.locator('.messages').evaluate(node=>node.scrollTop),before);
 await page.evaluate(()=>app.destroy());
}));
test('generated request routing uses composed native+journal anchors beyond a history page',{timeout:60000},()=>fixture(async({page,control,calls,mount})=>{
 const python=process.env.HERMES_TEST_PYTHON||repo+'.venv/bin/python';
 const history=JSON.parse(execFileSync(python,[repo+'tests/browser/request_target_history_fixture.py'],{cwd:repo,encoding:'utf8'}));
 assert.equal(history.latest.items.some(item=>item.run_id===history.old_run_id),false,'the target starts beyond the latest page');
 assert.equal(history.latest.run.id,history.new_run_id,'the latest page has a newer active run');
 control.realHistory=history;
 control.notificationTarget={kind:'request',session_id:history.session_id,run_id:history.old_run_id,run_session_id:history.session_id};
 await mount(page,'?notification=notice-target');
 const target=page.locator(`[data-notification-run="${history.old_run_id}"]`);
 await target.waitFor();
 const oldRequest=page.locator('.user-message').filter({hasText:'Old notification request'}).first();
 const newerRequest=page.locator('.user-message').filter({hasText:'New active request'}).first();
 await oldRequest.waitFor();await newerRequest.waitFor();
 assert.match(await target.innerText(),/Old notification result/);
 assert.equal(await target.evaluate(node=>node.previousElementSibling?.textContent.includes('Old notification request')),true);
 assert.equal(await newerRequest.evaluate((newer,node)=>Boolean(node.compareDocumentPosition(newer)&Node.DOCUMENT_POSITION_FOLLOWING),await target.elementHandle()),true);
 assert.ok(calls.filter(call=>call.p===`/sessions/${history.session_id}/messages`&&call.query.includes('offset=')).length>=2,'the target required multiple older pages');
 assert.deepEqual(await page.locator('.user-message').filter({hasText:'Old notification request'}).count(),1);
}));
test('generated chat stays usable while approval reconciliation is unresolved and applies late results',{timeout:30000},()=>fixture(async({page,control})=>{
 let release;control.approvalHold=new Promise(resolve=>release=resolve);
 control.approvals=[approvalRecord()];
 control.activeRun={id:'active-run',session_id:'session-one',status:'running',input:'Synthetic active request',created_at:1};
 await page.getByRole('button',{name:/First conversation/}).click();
 await page.getByRole('textbox',{name:'Message Hermes'}).waitFor();
 await page.getByRole('button',{name:'Stop run'}).waitFor();
 assert.equal(await page.locator('.approval-card').count(),0,'unresolved approval lookup must not block chat');
 release();await page.getByRole('heading',{name:'Approval required'}).waitFor();
 assert.equal(await page.getByRole('textbox',{name:'Message Hermes'}).isVisible(),true);
}));

test('approval notification loads the matching older turn before focusing its card',{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 control.notificationTarget=approvalTarget;control.approvals=[approvalRecord()];control.approvalDetail=approvalRecord();control.realHistory=approvalHistory();
 await mount(page,'?notification=notice-target');
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.waitFor();await page.waitForTimeout(50);
 assert.ok(calls.some(call=>call.p==='/sessions/session-one/messages' && call.query.includes('offset=0')),
   'approval notification must load its matching older turn');
 await page.locator('.messages [data-history-run="approval-run"]:not(.approval-card)').waitFor();
 assert.equal(await card.evaluate(node=>node.previousElementSibling?.dataset.historyRun),'approval-run');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
}));

test('generated chat restores an omitted dispatched decision after a newer run starts',{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 const pending=approvalRecord(),sibling=approvalRecord({id:'newer-approval',run_id:'newer-run',
  request_id:'newer-request',run_session_id:'session-one'});
 control.notificationTarget=approvalTarget;control.approvals=[pending,sibling];
 control.sessionApprovals=[pending,sibling];control.approvalDetail=pending;
 control.activeRun={id:'approval-run',session_id:'session-one',status:'waiting_for_approval',input:'Original request'};
 control.realHistory=approvalHistory();
 let releaseDecision;control.decisionHold=new Promise(resolve=>releaseDecision=resolve);
 await mount(page,'?notification=notice-target');await holdPasskey(page);
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.getByRole('button',{name:'Approve once',exact:true}).click();
 await page.waitForFunction(()=>window.passkeyRequest?.started);
 const posted=page.waitForRequest(request=>new URL(request.url()).pathname==='/hermes/app-api/approvals/approval-1/decision'
  && request.method()==='POST');
 await page.evaluate(()=>finishPasskey());await posted;

 control.activeRun={id:'newer-run',session_id:'session-one',status:'running',input:'Newer request'};
 control.sessionApprovals=[sibling];
 control.approvalDetail={...pending,status:'unavailable',executable:false,choices:[]};
 control.realHistory={latest:{items:[
  {id:1,role:'user',content:'Original request',run_id:'approval-run',session_id:'session-one'},
  {id:2,role:'assistant',content:'Newer response',run_id:'newer-run',session_id:'session-one'}
 ],offset:0,total:2},pages:{},runs:{}};
 const reentryList=page.waitForResponse(response=>{
  const url=new URL(response.url());return url.pathname==='/hermes/app-api/approvals'
   && url.searchParams.has('session_id') && response.request().method()==='GET';
 });
 const reentryDetail=page.waitForResponse(response=>new URL(response.url()).pathname==='/hermes/app-api/approvals/approval-1'
  && response.request().method()==='GET' && response.status()===200);
 await toSessions(page);
 await page.getByRole('button',{name:'First conversation',exact:true}).click();
 await reentryList;await reentryDetail;
 await page.getByRole('heading',{name:'Exact notification chat',exact:true}).waitFor();
 await page.locator('[data-approval-id="newer-approval"] button.primary').waitFor();
 assert.equal(await card.count(),1,'the omitted dispatched decision remains visible after re-entry');
 assert.equal(await card.getByRole('heading').innerText(),'Decision pending');
 assert.equal(await card.locator('button:enabled').count(),0,'a held decision stays non-actionable');
 assert.equal(await card.evaluate(node=>node.dataset.historyRun),'approval-run');
 assert.equal(await card.evaluate(node=>node.previousElementSibling?.dataset.historyRun),'approval-run',
  'the retained decision stays in its original request chronology');
 assert.equal(await page.locator('[data-approval-id="approval-1"]').count(),1);
 assert.equal(await page.locator('[data-approval-id="newer-approval"] button:enabled').count(),2);
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,1);
 releaseDecision();
 await card.getByRole('heading',{name:'Resolved',exact:true}).waitFor();
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,1);
 await page.evaluate(()=>app.destroy());
}));

for(const detailOutcome of ['unavailable','details_unavailable',404,503])
for(const runSession of ['session-one','old-alias'])for(const rejection of [403,404,409])
test(`generated rejected decision settles on fresh ${detailOutcome} detail (${runSession}, ${rejection})`,{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 const pending=approvalRecord({run_session_id:runSession});
 control.notificationTarget={...approvalTarget,run_session_id:runSession};
 control.approvals=[pending];control.sessionApprovals=[pending];control.approvalDetail=pending;
 control.activeRun={id:'approval-run',session_id:runSession,status:'waiting_for_approval',input:'Original request'};
 control.realHistory=approvalHistory();control.decisionStatus=rejection;
 await mount(page,'?notification=notice-target');await holdPasskey(page);
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.getByRole('button',{name:'Approve once',exact:true}).click();
 await page.waitForFunction(()=>window.passkeyRequest?.started);
 control.approvals=[];control.sessionApprovals=[];
 let releaseDetail;control.approvalDetailHold=new Promise(resolve=>releaseDetail=resolve);
 const rejected=page.waitForResponse(response=>new URL(response.url()).pathname==='/hermes/app-api/approvals/approval-1/decision'
  && response.request().method()==='POST' && response.status()===rejection);
 await page.evaluate(()=>finishPasskey());await rejected;
 await card.getByRole('alert').filter({hasText:rejection===403?'Passkey verification expired':'no longer pending'}).waitFor();
 assert.equal(await card.getByRole('heading').innerText(),'Approval details unavailable',
  'a rejected POST is not in flight while revalidation is delayed');
 assert.equal(await card.locator('button:enabled').count(),0);
 await card.getByText('Approval status needs to be checked again. No decision is in flight.',{exact:true}).waitFor();
 control.activeRun={id:'newer-run',session_id:'session-one',status:'running',input:'Newer request'};
 control.realHistory={latest:{items:[
  {id:1,role:'user',content:'Original request',run_id:'approval-run',session_id:'session-one'},
  {id:2,role:'assistant',content:'Newer response',run_id:'newer-run',session_id:'session-one'}
 ],offset:0,total:2},pages:{},runs:{}};
 await toSessions(page);
 control.approvalDetail={...pending,status:detailOutcome===404?'unavailable':detailOutcome,executable:false,choices:[],
  error:detailOutcome==='details_unavailable'?'':'Run is no longer active'};
 control.approvalDetailStatus=typeof detailOutcome==='number'?detailOutcome:200;
 control.approvalDetailHold=null;releaseDetail();
 control.approvalDetailHold=new Promise(resolve=>releaseDetail=resolve);
 const reenter=async()=>{
  const requested=page.waitForRequest(request=>new URL(request.url()).pathname==='/hermes/app-api/approvals/approval-1'
   && request.method()==='GET');
  const detail=page.waitForResponse(response=>new URL(response.url()).pathname==='/hermes/app-api/approvals/approval-1'
   && response.request().method()==='GET' && response.status()===(typeof detailOutcome==='number'?detailOutcome:200));
  await page.getByRole('button',{name:'First conversation',exact:true}).click();await requested;
  assert.equal(await card.getByRole('heading').innerText(),'Approval details unavailable');
  const reads=calls.filter(call=>call.p==='/approvals/approval-1').length;
  for(let repeat=0;repeat<2;repeat++){
   const listed=page.waitForResponse(response=>new URL(response.url()).pathname==='/hermes/app-api/approvals'
   && new URL(response.url()).searchParams.get('session_id')==='session-one');
   await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await listed;
  }
  assert.equal(calls.filter(call=>call.p==='/approvals/approval-1').length,reads,
   'repeated focus shares the held exact detail read');
  assert.equal(await card.locator('button:enabled').count(),0);
  control.approvalDetailHold=null;releaseDetail();await detail;
  await page.locator('[data-history-run="newer-run"]').first().waitFor();
 };
 await reenter();
 const expected=['details_unavailable',503].includes(detailOutcome)?'Approval details unavailable':'Approval unavailable';
 assert.equal(await card.getByRole('heading').innerText(),expected,
  'a definitively rejected POST must not stay Decision pending after fresh exact detail');
 for(let repeat=0;repeat<2;repeat++){
  const listed=page.waitForResponse(response=>new URL(response.url()).pathname==='/hermes/app-api/approvals'
   && new URL(response.url()).searchParams.has('session_id'));
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await listed;
  await toSessions(page);
  await page.getByRole('button',{name:'First conversation',exact:true}).click();
  await card.getByRole('heading',{name:expected,exact:true}).waitFor();
  assert.equal(await card.locator('button:enabled').count(),0);
  assert.equal(await card.evaluate(node=>node.dataset.historyRun),'approval-run');
  assert.equal(await card.evaluate(node=>node.previousElementSibling?.dataset.historyRun),'approval-run');
  assert.equal(await card.count(),1);
  assert.equal(calls.filter(call=>call.p.endsWith('/decision') && call.method==='POST').length,1);
  assert.equal(calls.filter(call=>call.p==='/auth/verify/options').length,1);
  assert.equal(calls.filter(call=>call.p==='/auth/verify/finish').length,1);
 }
 if(['details_unavailable',503].includes(detailOutcome)){
  control.approvalDetail=pending;
  control.approvalDetailStatus=200;
  const fresh=page.waitForResponse(response=>new URL(response.url()).pathname==='/hermes/app-api/approvals/approval-1'
   && response.request().method()==='GET');
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await fresh;
  await card.getByRole('button',{name:'Approve once',exact:true}).waitFor();
  assert.equal(await card.locator('button:enabled').count(),2);
  assert.equal(calls.filter(call=>call.p.endsWith('/decision') && call.method==='POST').length,1);
  assert.equal(calls.filter(call=>call.p==='/auth/verify/options').length,1);
  assert.equal(calls.filter(call=>call.p==='/auth/verify/finish').length,1);
 }
}));

for(const [cause,runSession] of [['deadline','session-one'],['unknown-run','old-alias']])
test(`generated omitted target retries after ${cause} abort (${runSession})`,{timeout:30000},()=>fixture(async({page,control,calls,mount,emitRunEvent})=>{
 const pending=approvalRecord({run_session_id:runSession});
 control.notificationTarget={...approvalTarget,run_session_id:runSession};
 control.approvals=[];control.sessionApprovals=[];
 control.activeRun={id:'approval-run',session_id:runSession,status:'waiting_for_approval',input:'Original request'};
 control.approvalDetail=pending;
 let release;control.approvalDetailHold=new Promise(resolve=>release=resolve);
 const detailRequest=request=>new URL(request.url()).pathname==='/hermes/app-api/approvals/approval-1'
  && request.method()==='GET';
 if(cause==='deadline')await page.clock.install();
 const firstRequest=page.waitForRequest(detailRequest);
 const aborted=page.waitForEvent('requestfailed',{predicate:detailRequest});
 const runEvents=cause==='unknown-run'?page.waitForResponse(response=>
  new URL(response.url()).pathname==='/hermes/app-api/runs/approval-run/events'):null;
 await mount(page,'?notification=notice-target');await firstRequest;
 if(cause==='deadline')await page.clock.fastForward(10000);
 else{await runEvents;emitRunEvent('status',{status:'unknown'});}
 await aborted;
 control.approvalDetailHold=null;release();
 const placeholder=page.getByRole('region',{name:'Approval status',exact:true});
 await page.getByRole('heading',{name:'Approval status check interrupted',exact:true}).waitFor();
 await placeholder.getByRole('button',{name:'Retry status',exact:true}).waitFor();
 assert.equal(await page.locator('[data-approval-id]').count(),0,
  'an omitted approval does not need a mounted list card to recover');
 control.approvalDetailStatus=503;
 for(let attempt=0;attempt<2;attempt++){
  const failed=page.waitForResponse(response=>detailRequest(response.request()) && response.status()===503);
  await placeholder.getByRole('button',{name:'Retry status',exact:true}).click();
  await failed;
  await page.getByRole('heading',{name:'Approval status unavailable',exact:true}).waitFor();
  await placeholder.getByRole('button',{name:'Retry status',exact:true}).waitFor();
 }
 control.approvalDetailStatus=200;
 if(cause==='unknown-run')control.approvalDetail=approvalRecord({run_session_id:runSession,
  status:'details_unavailable',details_unavailable:true,expires_at:null,executable:false,choices:[]});
 const recovered=page.waitForResponse(response=>detailRequest(response.request()) && response.status()===200);
 await placeholder.getByRole('button',{name:'Retry status',exact:true}).click();
 await recovered;
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.waitFor();
 assert.equal(await page.locator('[data-approval-id="approval-1"]').count(),1);
 assert.equal(calls.filter(call=>call.p==='/approvals/approval-1').length,4,
  'initial check plus two transient retries and one successful exact retry');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision') || call.p.startsWith('/auth/verify')
  || call.p==='/runs').length,0,'status recovery is read-only');
 if(cause==='deadline')await card.getByRole('heading',{name:'Approval required',exact:true}).waitFor();
 else{
  assert.equal(await card.getByRole('heading').innerText(),'Approval details unavailable');
  assert.equal(await card.getByRole('button').count(),0);
 }
 await page.evaluate(()=>app.destroy());
}));

for(const departure of [false,true])test(`generated resolved approval survives history failure and retry (departure=${departure})`,{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 control.notificationTarget=approvalTarget;control.approvals=[approvalRecord()];
 control.approvalDetail=approvalRecord({status:'resolved',executable:false,choices:[]});
 control.realHistory=approvalHistory();
 control.realHistory.latest.items=Array.from({length:24},(_,index)=>({
  id:20+index,role:index%2?'assistant':'user',content:`Newer synthetic message ${index}. `.repeat(12),
  run_id:'newer-run',session_id:'session-one'
 }));
 let releaseDetail;control.approvalDetailHold=new Promise(resolve=>releaseDetail=resolve);
 control.requestReadPath='history';control.requestReadErrors=2;
 await mount(page,'?notification=notice-target');
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.getByRole('button',{name:'Approve once'}).waitFor();
 assert.equal(await page.locator('.approval-notice').innerText(),'1 approval requires your review.');
 const detailResponse=responseBatch(page,'/approvals/approval-1',1);
 const historyResponse=responseBatch(page,'/sessions/session-one/messages',1);
 control.approvalDetailHold=null;releaseDetail();await detailResponse;await historyResponse;
 await page.waitForTimeout(30);
 assert.equal(await card.getByRole('heading').innerText(),'Resolved','matched detail must apply even when older history fails');
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(await page.locator('.approval-notice').isHidden(),true);
 const retry=page.getByRole('button',{name:'Retry approval history',exact:true});
 await retry.waitFor();
 const failedRetry=responseBatch(page,'/sessions/session-one/messages',1);
 await retry.click();await failedRetry;await retry.waitFor();
 assert.equal(await card.getByRole('heading').innerText(),'Resolved');
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(await page.locator('.approval-notice').isHidden(),true);
 let releaseHistory;control.requestReadHold=new Promise(resolve=>releaseHistory=resolve);
 const historyRequest=page.waitForRequest(req=>new URL(req.url()).pathname.endsWith('/sessions/session-one/messages')
  && new URL(req.url()).searchParams.has('offset'));
 const recovered=responseBatch(page,'/sessions/session-one/messages',1);
 await retry.click();await historyRequest;
 if(departure){
  await toSessions(page);
  await page.getByRole('button',{name:/Second conversation/}).click();
  await page.getByRole('textbox',{name:'Message Hermes'}).focus();
 }
 const before=await page.locator('.messages').evaluate(node=>node.scrollTop);
 control.requestReadHold=null;releaseHistory();await recovered;
 if(departure){
  await page.waitForTimeout(30);
  assert.equal(await card.count(),0);
  assert.equal(await page.getByText('Original request',{exact:true}).count(),0);
  assert.equal(await page.getByRole('textbox',{name:'Message Hermes'}).evaluate(node=>document.activeElement===node),true);
  assert.equal(await page.locator('.messages').evaluate(node=>node.scrollTop),before);
 }else{
  await page.locator('.messages [data-history-run="approval-run"]:not(.approval-card)').waitFor();
  await page.waitForTimeout(30);
  const position=await card.evaluate(node=>{
   const transcript=node.closest('.messages'),view=transcript.getBoundingClientRect(),rect=node.getBoundingClientRect();
   return {anchor:node.previousElementSibling?.dataset.historyRun,
    scrollable:transcript.scrollHeight>transcript.clientHeight,inside:rect.top>=view.top && rect.bottom<=view.bottom,
    focused:document.activeElement===node};
  });
  assert.deepEqual(position,{anchor:'approval-run',scrollable:true,inside:true,focused:true});
  assert.equal(await card.count(),1);
  assert.equal(await page.getByText('Original request',{exact:true}).count(),1);
  assert.equal(await retry.count(),0);
  assert.equal(await card.getByRole('button').count(),0);
 }
 assert.equal(calls.filter(call=>call.p==='/approvals/approval-1').length,1);
 assert.equal(calls.filter(call=>call.p==='/sessions/session-one/messages' && call.query.includes('offset=')).length,3);
 assert.equal(calls.filter(call=>call.p.endsWith('/decision') || call.p.startsWith('/auth/verify')).length,0);
}));

test('generated long approval details are keyboard-scrollable before decision',{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 const endMarker='END OF SYNTHETIC APPROVAL DETAILS';
 const command=Array.from({length:100},(_,index)=>`synthetic action detail line ${index+1}: review this safe fixture before approval`).join('\n')+`\n${endMarker}`;
 const item=approvalRecord({command});
 control.notificationTarget=approvalTarget;control.approvals=[item];control.approvalDetail=item;
 await mount(page,'?notification=notice-target');
 const card=page.locator('.approval-card'),review=card.getByRole('button',{name:'Review command',exact:true});await review.waitFor();
 assert.equal(await card.getByRole('button',{name:'Approve once'}).count(),0,'a long command is approved only from the reader');
 await review.focus();await page.keyboard.press('Enter');
 const preview=page.getByRole('region',{name:'Full command'});
 await preview.waitFor();
 assert.equal(await preview.getAttribute('tabindex'),'0','the full action text must be keyboard focusable');
 assert.equal(await preview.evaluate(node=>node===document.activeElement),true,'the reader opens on the action text, before the decision controls');
 assert.equal(await preview.evaluate(node=>getComputedStyle(node).outlineWidth),'3px','keyboard focus is visible');
 const before=await preview.evaluate(node=>({top:node.scrollTop,height:node.scrollHeight,client:node.clientHeight}));
 assert.ok(before.height>before.client,'the long action text has a scrollable viewport');
 for(let step=0;step<Math.ceil((before.height-before.client)/8);step++)await page.keyboard.press('ArrowDown');
 assert.ok(await preview.evaluate((node,top)=>node.scrollTop>top,before.top),'ArrowDown moves the focused action text');
 // The browser animates a key scroll, so the last key returns before the text stops.
 await preview.evaluate(async node=>{for(let i=0;i<100 && node.scrollTop+node.clientHeight<node.scrollHeight-1;i++)await new Promise(done=>setTimeout(done,20));});
 const endState=await preview.evaluate((node,marker)=>{
 const text=node.firstChild,offset=text.textContent.lastIndexOf(marker),range=document.createRange();
 range.setStart(text,offset);range.setEnd(text,offset+marker.length);
 const textRect=range.getBoundingClientRect(),box=node.getBoundingClientRect();
 return {atEnd:node.scrollTop+node.clientHeight>=node.scrollHeight-1,
   visible:textRect.top>=box.top && textRect.bottom<=box.bottom,
   scrollTop:node.scrollTop,max:node.scrollHeight-node.clientHeight,
   textTop:textRect.top,textBottom:textRect.bottom,boxTop:box.top,boxBottom:box.bottom};
 },endMarker);
 assert.ok(endState.atEnd&&endState.visible,`End reveals the last action text inside the scroll region: ${JSON.stringify(endState)}`);
 await page.keyboard.press('Tab');
 assert.equal(await page.getByRole('button',{name:'Approve once'}).evaluate(node=>node===document.activeElement),
 true,'Tab continues to the explicit decision control');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0,'keyboard review does not decide');
}));

test('a command that wraps past six lines at the real width is approved only from the reader',{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 // Six source lines of 38 characters: short by any fixed count, too long on a narrow phone.
 const command=Array.from({length:6},(_,index)=>`echo ${index} `.padEnd(38,'x')).join('\n');
 const item=approvalRecord({command});control.approvals=[item];control.approvalDetail=item;
 await page.setViewportSize({width:800,height:844});await mount(page);
 await page.getByRole('button',{name:'First conversation',exact:true}).click();
 const card=page.locator('.approval-card'),approve=card.getByRole('button',{name:'Approve once',exact:true}),review=card.getByRole('button',{name:'Review command',exact:true});
 await approve.waitFor();assert.equal(await review.count(),0,'all of it shows on a wide screen');
 await page.setViewportSize({width:320,height:844});await review.waitFor();assert.equal(await approve.count(),0,'a narrow screen wraps it');
 await page.setViewportSize({width:800,height:844});await approve.waitFor();
 await page.evaluate(()=>{document.documentElement.style.fontSize='40px';});await review.waitFor();assert.equal(await approve.count(),0,'large text wraps it');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')||call.p.startsWith('/auth/verify')).length,0);
}));

test('manual older-history loading repositions an already rendered approval card',{timeout:30000},()=>fixture(async({page,control,calls})=>{
 control.approvals=[approvalRecord()];control.realHistory=approvalHistory();
 let release;control.requestReadPath='history';control.requestReadHold=new Promise(resolve=>release=resolve);
 const requested=page.waitForRequest(request=>{
  const url=new URL(request.url());return url.pathname==='/hermes/app-api/sessions/session-one/messages'
   && url.searchParams.has('offset');
 });
 await page.getByRole('button',{name:'First conversation',exact:true}).click();
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.waitFor();await requested;
 await page.getByRole('button',{name:'Load older messages',exact:true}).click();
 release();control.requestReadHold=null;
 await page.locator('.messages [data-history-run="approval-run"]:not(.approval-card)').waitFor();
 assert.equal(await card.evaluate(node=>node.previousElementSibling?.dataset.historyRun),'approval-run');
 assert.equal(calls.filter(call=>call.p==='/sessions/session-one/messages' && new URLSearchParams(call.query).has('offset')).length,1,
  'manual loading shares the automatic in-flight history page');
}));

test('generated approval expiry rearms an early callback and a capped distant deadline',{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 for(const distance of [10000,2147483647+10000]){
  const now=1800000000000;
  control.notificationTarget=approvalTarget;
  control.approvals=[approvalRecord({expires_at:(now+distance)/1000})];
  control.approvalDetail=control.approvals[0];
  await page.addInitScript(({now})=>{
   window.expiryClock={now,next:0,timers:new Map()};
   Date.now=()=>expiryClock.now;
   window.setTimeout=(callback,delay)=>{const id=++expiryClock.next;expiryClock.timers.set(id,{callback,delay});return id;};
   window.clearTimeout=id=>expiryClock.timers.delete(id);
   window.fireExpiry=delay=>{
    const entry=[...expiryClock.timers].find(([,timer])=>timer.delay===delay);
    if(!entry)throw new Error(`No armed expiry timer for ${delay}ms`);
    expiryClock.timers.delete(entry[0]);entry[1].callback();
   };
  },{now});
  await mount(page,'?notification=notice-target');
  const card=page.locator('[data-approval-id="approval-1"]');
  await card.getByRole('button',{name:'Approve once'}).waitFor();
  const handle=await card.elementHandle();
  await page.evaluate(({distance,now})=>{
   expiryClock.now=now+(distance>2147483647?2147483647:distance-1);
   fireExpiry(Math.min(distance,2147483647));
  },{distance,now});
  assert.equal(await handle.evaluate(node=>node.isConnected),true);
  assert.equal(await card.getByRole('heading').innerText(),'Approval required');
  await page.evaluate(({distance,now})=>{
   const remaining=now+distance-expiryClock.now;expiryClock.now=now+distance;fireExpiry(remaining);
  },{distance,now});
  assert.equal(await card.getByRole('heading').innerText(),'Expired');
  assert.equal(await decisions(card).count(),0);
  await page.evaluate(()=>app.destroy());
  await page.waitForFunction(()=>expiryClock.timers.size===0);
  assert.equal(await page.evaluate(()=>expiryClock.timers.size),0);
 }
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
}));

test('generated expired non-pending approval details retain status through same-owner reentry',{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 control.notificationTarget=approvalTarget;
 for(const [status,label] of Object.entries({resolved:'Resolved',resolved_external:'No longer pending',cancelled:'Cancelled',sending:'Decision pending',unknown:'Decision status unknown'})){
  control.approvals=[];control.approvalDetail=approvalRecord({status,expires_at:1});
  await mount(page,'?notification=notice-target');
  const card=page.locator('[data-approval-id="approval-1"]');
  await card.getByRole('heading',{name:label,exact:true}).waitFor();
  assert.equal(await card.getByRole('button').count(),0);
  await settings(page);await page.getByRole('button',{name:'Sign out',exact:true}).click();
  await page.getByRole('button',{name:'Sign in with a passkey',exact:true}).waitFor();
  await page.evaluate(()=>app.start());
  await card.getByRole('heading',{name:label,exact:true}).waitFor();
  assert.equal(await card.getByRole('button').count(),0);
 }
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
}));

test('generated run status refresh removes an externally answered approval and preserves its sibling',{timeout:30000},()=>fixture(async({page,control,calls,emitRunEvent})=>{
 const answered=approvalRecord(),sibling=approvalRecord({id:'approval-2',request_id:'request-2'});
 control.approvals=[answered,sibling];
 control.activeRun={id:answered.run_id,session_id:answered.session_id,status:'waiting_for_approval',input:'Synthetic request',created_at:1};
 await page.getByRole('button',{name:'First conversation',exact:true}).click();
 const connectDeadline=Date.now()+2500;
 while(!control.runEventStreams.length&&Date.now()<connectDeadline)await page.waitForTimeout(10);
 assert.ok(control.runEventStreams.length,`the generated chat must open its run event stream: ${JSON.stringify(calls.map(call=>call.p))}`);
 const answeredCard=page.locator(`[data-approval-id="${answered.id}"]`),siblingCard=page.locator(`[data-approval-id="${sibling.id}"]`);
 await answeredCard.getByRole('button',{name:'Approve once'}).waitFor();
 await siblingCard.getByRole('button',{name:'Approve once'}).waitFor();
 await page.getByRole('textbox',{name:'Message Hermes'}).focus();
 const initialReads=calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length;
 control.approvals=[sibling];
 control.approvalDetails={[answered.id]:{...answered,status:'unavailable',executable:false,choices:[]}};
 emitRunEvent('status',{status:'waiting_for_approval'},'external-approval-response');
 const deadline=Date.now()+2500;
 while(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length===initialReads&&Date.now()<deadline)
  await page.waitForTimeout(10);
 await answeredCard.getByRole('heading',{name:'Approval unavailable',exact:true}).waitFor();
 assert.equal(await answeredCard.getByRole('button').count(),0,'the externally answered card has no controls');
 assert.equal(await siblingCard.getByRole('button').count(),2,'the still-pending sibling remains actionable');
 assert.equal(await page.locator('.approval-notice').innerText(),'1 approval requires your review.');
 assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'Message Hermes','refresh does not steal focus');
 const refreshedReads=calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length;
 emitRunEvent('status',{status:'waiting_for_approval'},'external-approval-response');
 await page.waitForTimeout(100);
 assert.equal(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length,refreshedReads,
  'replayed status IDs do not cause another list request');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0,'status reconciliation never decides an approval');
}));

test('generated unavailable approval stays retired after list refresh and approval replay',{timeout:30000},()=>fixture(async({page,control,calls,mount,emitRunEvent})=>{
 const target=approvalRecord(),sibling=approvalRecord({id:'approval-2',request_id:'request-2'});
 control.notificationTarget=approvalTarget;control.approvals=[target,sibling];
 control.activeRun={id:target.run_id,session_id:target.session_id,status:'waiting_for_approval'};
 control.approvalDetail=target;control.approvalDetailStatus=409;
 await mount(page,'?notification=notice-target');
 const connectDeadline=Date.now()+2500;
 while(!control.runEventStreams.length&&Date.now()<connectDeadline)await page.waitForTimeout(10);
 assert.ok(control.runEventStreams.length,'generated chat opens its run event stream');
 const card=page.locator(`[data-approval-id="${target.id}"]`),other=page.locator(`[data-approval-id="${sibling.id}"]`);
 await card.getByRole('heading',{name:'Approval unavailable',exact:true}).waitFor();
 await other.getByRole('button',{name:'Approve once'}).waitFor();
 const before=calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length;
 control.approvals=[
  ...Array.from({length:100},(_,index)=>approvalRecord({
   id:`expired-${index}`,request_id:`expired-request-${index}`,expires_at:1
  })),
  target,sibling
 ];
 emitRunEvent('status',{status:'waiting_for_approval'},'refresh-after-unavailable');
 const deadline=Date.now()+2500;
 while(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length===before&&Date.now()<deadline)
  await page.waitForTimeout(10);
 await page.waitForTimeout(30);
 assert.equal(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length,before+1,
  'status refresh reads the same pending database row once');
 assert.equal(await card.getByRole('heading').innerText(),'Approval unavailable');
 emitRunEvent('approval',target,'replayed-unavailable-approval');
 await page.waitForTimeout(80);
 assert.equal(await page.locator(`[data-approval-id="${target.id}"]`).count(),1);
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(await other.getByRole('button').count(),2,'a sibling with a distinct request remains actionable');
 assert.equal(await page.locator('.approval-notice').innerText(),'1 approval requires your review.');
 assert.equal(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length,before+1,
  'replayed approval events do not start another list read');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
}));

test('generated pending-list card loses controls after its held detail returns deletion-fence 409',{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 const target=approvalRecord(),sibling=approvalRecord({id:'approval-2',request_id:'request-2'});
 control.notificationTarget=approvalTarget;
 control.approvals=[target,sibling];control.approvalDetail=target;control.approvalDetailStatus=409;
 let release;control.approvalDetailHold=new Promise(resolve=>release=resolve);
 const listResponse=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/approvals')
  && response.request().method()==='GET');
 await mount(page,'?notification=notice-target');
 await listResponse;
 const card=page.locator(`[data-approval-id="${target.id}"]`),other=page.locator(`[data-approval-id="${sibling.id}"]`);
 await card.getByRole('button',{name:'Approve once'}).waitFor();
 await other.getByRole('button',{name:'Approve once'}).waitFor();
 const detailPath='/approvals/approval-1';
 const detailResponse=page.waitForResponse(response=>response.url().endsWith(detailPath)&&response.request().method()==='GET');
 const deadline=Date.now()+2500;
 while(!calls.some(call=>call.p===detailPath&&call.method==='GET')&&Date.now()<deadline)await page.waitForTimeout(10);
 assert.ok(calls.some(call=>call.p===detailPath&&call.method==='GET'),'the exact target detail read is held');
 control.approvalDetailHold=null;release();await detailResponse;
 await card.getByRole('heading',{name:'Approval unavailable',exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(await other.getByRole('button').count(),2,'the other approval is unchanged');
 assert.equal(await page.locator('.approval-notice').innerText(),'1 approval requires your review.');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
}));

test('generated rejected approval proof exposes no action details or decision controls',{timeout:30000},()=>fixture(async({page,control,calls,mount})=>{
 control.notificationTarget=approvalTarget;
 control.approvals=[];
 control.approvalDetail=approvalRecord({command:'private synthetic rejected command',target:'private synthetic target'});
 control.approvalDetailStatus=404;
 await mount(page,'?notification=notice-target');
 await page.getByRole('heading',{name:'Approval unavailable',exact:true}).waitFor();
 assert.equal(await page.locator('[data-approval-id]').count(),0);
 assert.equal(await page.getByRole('region',{name:'Approval action details'}).count(),0);
 assert.equal(await page.getByRole('button',{name:/Approve once|Deny/}).count(),0);
 assert.doesNotMatch(await page.locator('body').innerText(),/private synthetic/);
 const response=page.waitForResponse(res=>new URL(res.url()).pathname.endsWith('/approvals'));
 await page.evaluate(()=>dispatchEvent(new Event('focus')));await response;
 assert.equal(await page.locator('[data-approval-id]').count(),0);
 assert.equal(await page.getByRole('button',{name:/Approve once|Deny/}).count(),0);
 assert.equal(calls.filter(call=>call.p.endsWith('/decision') || call.p.startsWith('/auth/verify')).length,0);
}));

test('generated cold chat discovers scoped approvals and reports bounded results',{timeout:30000},()=>fixture(async({page,control,calls})=>{
const target=approvalRecord({run_id:'cold-run',request_id:'cold-request',run_session_id:'session-one'});
control.approvals=[];
control.sessionApprovals=[target];
control.sessionApprovalComplete=false;
control.activeRun={id:'cold-run',session_id:'session-one',status:'waiting_for_approval'};
await page.getByRole('button',{name:'First conversation',exact:true}).click();
const card=page.locator(`[data-approval-id="${target.id}"]`);
await card.getByRole('button',{name:'Approve once',exact:true}).waitFor();
await page.getByText(/more than 1,000 approvals are waiting.*some are not shown/i).waitFor();
const listCall=calls.find(call=>call.p==='/approvals');
assert.equal(new URLSearchParams(listCall.query).get('session_id'),'session-one',
 'a cold chat enumerates its own approvals before the global list cap');
assert.equal(await page.locator(`[data-approval-id="${target.id}"]`).count(),1);
assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
assert.equal(control.runEventSequence,0,'the persisted list, not a new approval event, reveals the card');
await page.evaluate(()=>app.destroy());
}));

test('generated external detail clears guidance from the actual placeholder response',{timeout:30000},()=>fixture(async({page,control,calls})=>{
const placeholder=approvalRecord({id:'placeholder',request_id:'placeholder-request',
 status:'details_unavailable',expires_at:null,executable:false,choices:[],
 error:'Native approval details are unavailable after interruption; review in the native client'});
const sibling=approvalRecord({id:'sibling',request_id:'sibling-request'});
control.approvals=[placeholder,sibling];
control.approvalDetails={placeholder:{...placeholder,status:'resolved_external'}};
control.activeRun={id:placeholder.run_id,session_id:'session-one',status:'waiting_for_approval'};
await page.getByRole('button',{name:'First conversation',exact:true}).click();
const card=page.locator(`[data-approval-id="${placeholder.id}"]`);
await card.getByRole('heading',{name:'Approval details unavailable',exact:true}).waitFor();
control.approvals=[sibling];
const detail=page.waitForResponse(response=>
 new URL(response.url()).pathname.endsWith(`/approvals/${placeholder.id}`));
const list=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/approvals'));
await page.evaluate(()=>dispatchEvent(new Event('focus')));
await Promise.all([detail,list]);
await card.getByRole('heading',{name:'No longer pending',exact:true}).waitFor();
assert.equal(await card.getByText(/native client|No decision was sent/).filter({visible:true}).count(),0);
assert.equal(await card.getByRole('button').count(),0);
assert.equal(await page.locator(`[data-approval-id="${sibling.id}"]`).getByRole('button').count(),2);
assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
await page.evaluate(()=>app.destroy());
}));

for(const visibleCount of [1000,1])test(`generated bounded omission preserves live placeholder and pending upgrade (${visibleCount})`,{timeout:30000},()=>fixture(async({page,control,calls,mount,emitRunEvent})=>{
 const live=approvalRecord(),sibling=approvalRecord({id:'sibling',request_id:'sibling-request'}),
  placeholder={...live,status:'details_unavailable',expires_at:null,
  choices:[],executable:false,details_unavailable:true,error:'Review in the native client'};
 const produced=[...Array.from({length:1000},(_,index)=>approvalRecord({id:`older-${index}`,
  request_id:`request-${index}`,run_id:'older-run',session_id:'session-two',run_session_id:'session-two'})),placeholder];
 produced[0]=sibling;
 control.approvals=produced.slice(0,1000).slice(0,visibleCount);
 control.approvalDetail=placeholder;
 control.activeRun={id:live.run_id,session_id:'session-one',status:'waiting_for_approval',input:'Synthetic request',created_at:1};
 await mount(page);await page.getByRole('button',{name:'First conversation',exact:true}).click();
 await page.waitForFunction(()=>window.app && document.querySelector('.conversation'));
 while(!control.runEventStreams.length)await page.waitForTimeout(10);
 const event={...placeholder,session_id:null};delete event.run_session_id;
 const listed=responseBatch(page,'/approvals',1);emitRunEvent('approval',JSON.parse(JSON.stringify(event)));await listed;
 const card=page.locator('[data-approval-id="approval-1"]');
 await page.waitForTimeout(100);
 assert.equal(await card.getByRole('heading').innerText(),'Approval details unavailable',
  'a truncated or authorization-filtered list is not a complete snapshot');
 assert.ok(calls.some(call=>call.p==='/approvals/approval-1'),'the generated API revalidates exact authenticated detail');
 control.approvalDetail=live;
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
 await card.getByRole('button',{name:'Approve once',exact:true}).waitFor();
 const refreshed=responseBatch(page,'/approvals',1);
 emitRunEvent('approval',{...live,session_id:null,run_session_id:null});await refreshed;
 await page.waitForTimeout(100);
 assert.equal(await card.getByRole('button').count(),2,'the same truncation must not remove an upgraded pending card');
 assert.equal(await page.locator('[data-approval-id="approval-1"]').count(),1);
 control.approvalDetail={...live,status:'resolved_external',executable:false,choices:[]};
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
 await card.getByRole('heading',{name:'No longer pending',exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0,'exact external resolution needs no terminal run event');
 assert.equal(await page.locator('[data-approval-id="sibling"]').getByRole('button').count(),2);
 assert.equal(control.activeRun.status,'waiting_for_approval');
 emitRunEvent('approval',{...live,session_id:null,run_session_id:null});
 await page.waitForTimeout(100);
 assert.equal(await card.getByRole('heading').innerText(),'No longer pending','late pending replay cannot revive an exact final');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision') || call.p.startsWith('/auth/verify')).length,0);
}));

for(const sourceSession of ['session-one','old-alias'])test(`generated successful omission retires only the missing placeholder (${sourceSession})`,{timeout:30000},()=>fixture(async({page,control,calls,mount,emitRunEvent})=>{
 const pending=approvalRecord({run_session_id:sourceSession});
 const placeholder={...pending,id:'placeholder',request_id:'placeholder-request',status:'details_unavailable',
  details_unavailable:true,executable:false,choices:[],expires_at:null,
  error:'Native approval details are unavailable; review in the native client'};
 const present={...placeholder,id:'present',request_id:'present-request'};
 const final={...pending,id:'final',request_id:'final-request',status:'resolved',expires_at:1,executable:false,choices:[]};
 control.approvals=[placeholder,present,pending,final];
 control.activeRun={id:pending.run_id,session_id:sourceSession,status:'waiting_for_approval'};
 await mount(page);await page.getByRole('button',{name:'First conversation',exact:true}).click();
 const card=id=>page.locator(`[data-approval-id="${id}"]`);
 await card(pending.id).getByRole('button',{name:'Approve once',exact:true}).waitFor();
 await card('placeholder').getByRole('heading',{name:'Approval details unavailable',exact:true}).waitFor();
 const refresh=async()=>{
  const response=page.waitForResponse(res=>new URL(res.url()).pathname.endsWith('/app-api/approvals'));
  await page.evaluate(()=>dispatchEvent(new Event('focus')));await response;
  await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
 };
 const isApprovalListPath=url=>new URL(url).pathname==='/hermes/app-api/approvals';
 const fulfillApprovalList=(handler)=>route=>{
  if(route.request().method()!=='GET')return route.continue();
  return handler(route);
 };
 let malformedRouteCalls=0;
 for(const [index,[status,body]] of [[503,{detail:'Temporary failure'}],[200,null],[200,{items:null}],[200,{items:[null]}],[200,{items:[{}]}]].entries()){
  await page.route(isApprovalListPath,fulfillApprovalList(route=>{
   malformedRouteCalls++;
   return route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
  }),{times:1});
  await refresh();await page.unroute(isApprovalListPath);
  assert.equal(malformedRouteCalls,index+1,'the malformed or held list response was injected');
  assert.equal(await card('placeholder').getByRole('heading').innerText(),'Approval details unavailable');
 }
 let release;
 const held=new Promise(resolve=>release=resolve);
 let heldRouteCalls=0;
 await page.route(isApprovalListPath,fulfillApprovalList(async route=>{
   heldRouteCalls++;
   await held;await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({items:[present,pending]})});
 }),{times:1});
 const requested=page.waitForRequest(req=>new URL(req.url()).pathname.endsWith('/app-api/approvals'));
 await page.evaluate(()=>dispatchEvent(new Event('focus')));await requested;
 await refresh();
 const stale=page.waitForResponse(res=>new URL(res.url()).pathname.endsWith('/app-api/approvals'));
 release();await stale;await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
 assert.equal(heldRouteCalls,1,'the held stale list response was intercepted');
 assert.equal(await card('placeholder').getByRole('heading').innerText(),'Approval details unavailable',
  'a superseded omission cannot retire a still-present placeholder');
 control.approvals=[present,pending];
 control.approvalDetails={placeholder:{...placeholder,status:'unavailable'}};
 await refresh();
 await card('placeholder').getByRole('heading',{name:'Approval unavailable',exact:true}).waitFor();
 assert.equal(await card('placeholder').getByText(/native client|No decision was sent/).filter({visible:true}).count(),0);
 assert.equal(await card('placeholder').getByRole('button').count(),0);
 assert.equal(await card('present').getByRole('heading').innerText(),'Approval details unavailable');
 assert.equal(await card(pending.id).getByRole('button',{name:'Approve once',exact:true}).count(),1);
 assert.equal(await card('final').getByRole('heading').innerText(),'Resolved');
 control.approvals=[{...placeholder,status:'pending',details_unavailable:false,executable:true,choices:['once','deny']},present,pending];
 emitRunEvent('approval',{...control.approvals[0],session_id:sourceSession},'late-pending');
 await refresh();
 assert.equal(await card('placeholder').getByRole('heading').innerText(),'Approval unavailable');
 assert.equal(await card('placeholder').getByRole('button').count(),0);
 assert.equal(control.activeRun.status,'waiting_for_approval','no terminal run event was needed');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision') || call.p.startsWith('/auth/verify')).length,0);
 await page.evaluate(()=>app.destroy());
}));

for(const status of ['completed','cancelled','unknown'])test(`generated ${status==='unknown'?'recoverable':'terminal'} ${status} ${status==='unknown'?'preserves placeholder recovery':'retires placeholder and pending sibling without replay'}`,{timeout:30000},()=>fixture(async({page,control,calls,mount,emitRunEvent})=>{
 const pending=approvalRecord();
 const placeholder=approvalRecord({id:'placeholder',request_id:'placeholder-request',status:'details_unavailable',
  details_unavailable:true,executable:false,choices:[],expires_at:null,
  error:'Native approval details are unavailable after interruption; review in the native client'});
 const other={...placeholder,id:'other',request_id:'other-request',run_id:'other-run'};
 const final=approvalRecord({id:'final',request_id:'final-request',status:'resolved',expires_at:1,executable:false,choices:[]});
 control.approvals=[placeholder,pending,other,final];
 control.approvalDetails=Object.fromEntries(control.approvals.map(item=>[item.id,item]));
 control.activeRun={id:pending.run_id,session_id:pending.session_id,status:'waiting_for_approval'};
 await mount(page);await page.getByRole('button',{name:'First conversation',exact:true}).click();
 const card=id=>page.locator(`[data-approval-id="${id}"]`);
 await card(pending.id).getByRole('button',{name:'Approve once',exact:true}).waitFor();
 await card('placeholder').getByRole('heading',{name:'Approval details unavailable',exact:true}).waitFor();
 await card('final').getByRole('heading',{name:'Resolved',exact:true}).waitFor();
 const deadline=Date.now()+2500;
 while(!control.runEventStreams.length&&Date.now()<deadline)await page.waitForTimeout(10);
 assert.ok(control.runEventStreams.length);
 emitRunEvent('status',{status},`terminal-${status}`);
 if(status==='unknown'){
  await page.locator('.conversation-status[data-state=unknown]').waitFor({state:'attached'});
  assert.equal(await card('placeholder').getByRole('heading').innerText(),'Approval details unavailable');
  assert.equal(await card(pending.id).getByRole('heading').innerText(),'Approval details unavailable');
  assert.equal(await card(pending.id).getByRole('button').count(),0,
   'unknown run suspends the unsubmitted approval until fresh authority returns');
  const upgraded={...placeholder,status:'pending',details_unavailable:false,executable:true,choices:['once','deny']};
  control.approvals=[pending,other];
  control.approvalDetails[placeholder.id]=upgraded;
  control.activeRun={...control.activeRun,status:'waiting_for_approval'};
  const exact=page.waitForResponse(response=>new URL(response.url()).pathname==='/hermes/app-api/approvals/placeholder'
   && response.request().method()==='GET');
  await page.evaluate(()=>dispatchEvent(new Event('focus')));
  await exact;
  await card('placeholder').getByRole('button',{name:'Approve once',exact:true}).waitFor();
  await card(pending.id).getByRole('heading',{name:'Approval required',exact:true}).waitFor();
  assert.equal(await card(pending.id).getByRole('button').count(),2,
   'the fresh pending list restores the sibling approval controls');
  control.approvals=[upgraded,pending,other];
  await toSessions(page);
  await page.getByRole('button',{name:'First conversation',exact:true}).click();
  await card('placeholder').getByRole('button',{name:'Approve once',exact:true}).waitFor();
  assert.equal(await card('placeholder').count(),1);
  assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
  return;
 }
 await card(pending.id).getByRole('heading',{name:'Approval unavailable',exact:true}).waitFor();
 await card('placeholder').getByRole('heading',{name:'Approval unavailable',exact:true}).waitFor();
 assert.equal(await card('placeholder').getByText(/native client|No decision was sent/).filter({visible:true}).count(),0);
 assert.equal(await card('placeholder').getByRole('button').count(),0);
 assert.equal(await card('other').getByRole('heading').innerText(),'Approval details unavailable');
 assert.equal(await card('final').getByRole('heading').innerText(),'Resolved');
 control.approvals=[{...placeholder,status:'pending',details_unavailable:false,executable:true,choices:['once','deny']},pending,other];
 emitRunEvent('approval',control.approvals[0],'late-pending');
 const refreshed=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/approvals'));
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await refreshed;await page.waitForTimeout(50);
 assert.equal(await card('placeholder').getByRole('heading').innerText(),'Approval unavailable');
 assert.equal(await card(pending.id).getByRole('heading').innerText(),'Approval unavailable');
 assert.equal(await card('placeholder').getByRole('button').count(),0);
 assert.equal(await card(pending.id).getByRole('button').count(),0);
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
}));

test('generated terminal run finish wins over held pending detail but fresh final detail replaces it',{timeout:30000},()=>fixture(async({page,control,calls,mount,emitRunEvent})=>{
 const pending=approvalRecord();
 control.notificationTarget=approvalTarget;control.approvals=[pending];
 control.activeRun={id:pending.run_id,session_id:pending.session_id,status:'running'};
 control.approvalDetail=pending;
 let releaseDetail;control.approvalDetailHold=new Promise(resolve=>releaseDetail=resolve);
 await mount(page,'?notification=notice-target');
 const connectDeadline=Date.now()+2500;
 while(!control.runEventStreams.length&&Date.now()<connectDeadline)await page.waitForTimeout(10);
 assert.ok(control.runEventStreams.length,'generated chat opens its run event stream');
 const card=page.locator(`[data-approval-id="${pending.id}"]`),detailPath='/approvals/approval-1';
 await card.getByRole('button',{name:'Approve once'}).waitFor();
 const deadline=Date.now()+2500;
 while(!calls.some(call=>call.p===detailPath&&call.method==='GET')&&Date.now()<deadline)await page.waitForTimeout(10);
 assert.ok(calls.some(call=>call.p===detailPath&&call.method==='GET'),'initial pending detail is held');
 emitRunEvent('status',{status:'cancelled'},'terminal-before-pending-detail');
 await card.getByRole('heading',{name:'Approval unavailable',exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(await page.locator('.approval-notice').isHidden(),true);
 const staleResponse=page.waitForResponse(response=>response.url().endsWith(detailPath)&&response.request().method()==='GET');
 control.approvalDetailHold=null;releaseDetail();await staleResponse;
 await page.waitForTimeout(30);
 assert.equal(await card.getByRole('heading').innerText(),'Approval unavailable',
  'the held pending detail cannot replace terminal-run retirement');
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(await page.locator('.approval-notice').isHidden(),true);

 control.approvalDetail=approvalRecord({status:'resolved',executable:false,choices:[]});
 control.approvals=[];
 await settings(page);await page.getByRole('button',{name:'Sign out',exact:true}).click();
 await page.getByRole('button',{name:'Sign in with a passkey',exact:true}).waitFor();
 await page.evaluate(()=>app.start());
 await card.getByRole('heading',{name:'Resolved',exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0,'a fresh final detail remains authoritative');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
}));

for(const resumed of [false,true])test(`generated disconnected-stream polling reconciles an externally answered approval ${resumed?'after running resumes':'and keeps its sibling'}`,{timeout:30000},()=>fixture(async({page,control,calls,disconnectRunStreams})=>{
 const answered=approvalRecord(),sibling=approvalRecord({id:'approval-2',request_id:'request-2'});
 control.approvals=resumed?[answered]:[answered,sibling];
 control.activeRun={id:answered.run_id,session_id:answered.session_id,status:'waiting_for_approval'};
 await page.getByRole('button',{name:'First conversation',exact:true}).click();
 const connectDeadline=Date.now()+2500;
 while(!control.runEventStreams.length&&Date.now()<connectDeadline)await page.waitForTimeout(10);
 assert.ok(control.runEventStreams.length,'generated chat opens its run event stream');
 const answeredCard=page.locator(`[data-approval-id="${answered.id}"]`),siblingCard=page.locator(`[data-approval-id="${sibling.id}"]`);
 await answeredCard.getByRole('button',{name:'Approve once'}).waitFor();
 if(!resumed)await siblingCard.getByRole('button',{name:'Approve once'}).waitFor();
 await page.getByRole('textbox',{name:'Message Hermes'}).focus();
 disconnectRunStreams();
 const disconnectDeadline=Date.now()+1000;
 while(control.runEventStreams.length&&Date.now()<disconnectDeadline)await page.waitForTimeout(10);
 assert.equal(control.runEventStreams.length,0,'poll recovery runs with no connected event stream');
 const initialLists=calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length;
 const initialPolls=calls.filter(call=>call.p===`/runs/${answered.run_id}`&&call.method==='GET').length;
 control.approvals=resumed?[]:[sibling];
 if(resumed)control.activeRun={...control.activeRun,status:'running'};
 control.approvalDetails={[answered.id]:{...answered,status:'unavailable',executable:false,choices:[]}};
 const pollResponse=page.waitForResponse(response=>response.url().endsWith(`/runs/${answered.run_id}`)&&response.request().method()==='GET');
 await page.evaluate(()=>dispatchEvent(new Event('pageshow')));
 await pollResponse;
 const deadline=Date.now()+2500;
 while(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length===initialLists&&Date.now()<deadline)
  await page.waitForTimeout(10);
 await answeredCard.getByRole('heading',{name:'Approval unavailable',exact:true}).waitFor();
 assert.equal(calls.filter(call=>call.p===`/runs/${answered.run_id}`&&call.method==='GET').length,initialPolls+1);
 assert.equal(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length,initialLists+1,
  'one current poll performs one bounded approval reconciliation');
 assert.equal(await answeredCard.getByRole('button').count(),0);
 if(resumed){
  assert.equal(await siblingCard.count(),0);
  assert.equal(await page.locator('.approval-notice').isHidden(),true);
 }else{
  assert.equal(await siblingCard.getByRole('button').count(),2);
  assert.equal(await page.locator('.approval-notice').innerText(),'1 approval requires your review.');
 }
 assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'Message Hermes',
  'polling does not move reader focus');
 await page.waitForTimeout(100);
 assert.equal(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length,initialLists+1,
  'reconciliation does not create an approval-read loop');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
}));

test('generated second detail GET cannot replay a successfully answered approval',{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 control.notificationTarget=approvalTarget;control.approvals=[];
 const item=approvalRecord();control.approvalDetail=item;
 control.activeRun={id:item.run_id,session_id:item.session_id,status:'waiting_for_approval'};
 await page.addInitScript(()=>{
  window.EventSource=class {
   constructor(){this.listeners={};window.approvalStream=this;}
   addEventListener(name,fn){this.listeners[name]=fn;}
   emit(name,data){this.listeners[name]?.({data:JSON.stringify(data)});}
   close(){}
  };
 });
 let releaseFirst,releaseSecond,reads=0;
 const first=new Promise(resolve=>releaseFirst=resolve),second=new Promise(resolve=>releaseSecond=resolve);
 await page.route('**/app-api/approvals/approval-1',async route=>{
  await (++reads===1?first:second);
  await route.fulfill({json:item});
 });
 const listResponse=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/approvals'));
 await mount(page,'?notification=notice-target');await listResponse;
 await page.waitForTimeout(20);
 releaseFirst();
 const deadline=Date.now()+2500;
 while(reads<2 && Date.now()<deadline)await page.waitForTimeout(10);
 assert.equal(reads,2,'an empty list forces the second exact-detail GET');
 let releaseRefresh;control.approvalHold=new Promise(resolve=>releaseRefresh=resolve);
 await page.evaluate(item=>approvalStream.emit('approval',item),item);
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.getByRole('button',{name:'Approve once'}).waitFor();
 await holdPasskey(page);
 await card.getByRole('button',{name:'Approve once'}).click();
 await page.waitForFunction(()=>window.passkeyRequest?.started);
 await page.evaluate(()=>finishPasskey());
 await card.getByRole('heading',{name:'Resolved',exact:true}).waitFor();
 const response=page.waitForResponse(response=>response.url().endsWith('/approvals/approval-1'));
 releaseSecond();await response;
 await page.waitForTimeout(50);
 assert.equal(await card.getByRole('heading').innerText(),'Resolved');
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(calls.filter(call=>call.p==='/approvals/approval-1/decision').length,1);
 await page.evaluate(()=>app.destroy());releaseRefresh();
}));

for(const sourceSession of ['session-one','old-alias'])test(`generated focus list recovers placeholder without an upgrade event (${sourceSession})`,{timeout:30000},()=>fixture(async({page,control,calls})=>{
 const pending=approvalRecord({run_session_id:sourceSession});
 control.activeRun={id:'approval-run',session_id:sourceSession,status:'waiting_for_approval'};
 control.approvals=[{...pending,status:'details_unavailable',executable:false,choices:[],expires_at:null}];
 await page.getByRole('button',{name:'First conversation',exact:true}).click();
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.getByRole('heading',{name:'Approval details unavailable',exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0);
 control.approvals=[pending];
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
 await card.getByRole('button',{name:'Approve once',exact:true}).waitFor();
 assert.equal(await page.locator('[data-approval-id="approval-1"]').count(),1);
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0,'reading is not consent');
 await holdPasskey(page);
 let acknowledge;
 control.decisionHold=new Promise(resolve=>{acknowledge=resolve;});
 await card.getByRole('button',{name:'Approve once',exact:true}).click();
 await page.waitForFunction(()=>window.passkeyRequest.started);
 await page.evaluate(()=>finishPasskey());
 await page.waitForFunction(()=>document.querySelector('[data-approval-id="approval-1"] h3')?.textContent==='Decision pending');
 acknowledge();
 await card.getByRole('heading',{name:'Resolved',exact:true}).waitFor();
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
 await page.waitForTimeout(100);
 await card.getByRole('heading',{name:'Resolved',exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,1);
}));

test('generated ordinary chat accepts the actual null-session approval placeholder event',{timeout:30000},()=>fixture(async({page,control,calls})=>{
 const producerEvent={id:'approval-1',run_id:'approval-run',request_id:'request-1',session_id:null,
 status:'details_unavailable',expires_at:null,choices:[],executable:false,
 error:'Native approval details are unavailable after interruption; review in the native client'};
 const serialized=JSON.parse(JSON.stringify(producerEvent));
 assert.equal(serialized.session_id,null);
 assert.equal(Object.hasOwn(serialized,'run_session_id'),false);
 await page.evaluate(()=>{window.EventSource=class{
 constructor(){this.listeners={};window.nullSessionApprovalStream=this;}
 addEventListener(name,listener){this.listeners[name]=listener;}
 emit(name,data){this.listeners[name]?.({data:JSON.stringify(data)});}
 close(){this.closed=true;}
 };});
 control.activeRun={id:'approval-run',session_id:'session-one',status:'waiting_for_approval'};
 control.approvals=[];
 await page.getByRole('button',{name:'First conversation',exact:true}).click();
 await page.waitForFunction(()=>window.nullSessionApprovalStream);
 assert.ok(await page.evaluate(()=>window.nullSessionApprovalStream),'the ordinary chat opens its tracked run stream');
 const initialLists=calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length;
 await page.evaluate(item=>window.nullSessionApprovalStream.emit('approval',item),
 {...serialized,session_id:'foreign-session'});
 await page.waitForTimeout(50);
 assert.equal(await page.locator('[data-approval-id="approval-1"]').count(),0,
 'the run rejects a conflicting non-null session identity');
 assert.equal(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length,initialLists);
 control.approvals=[{...producerEvent,session_id:'session-one'}];
 await page.evaluate(item=>window.nullSessionApprovalStream.emit('approval',item),serialized);
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.getByRole('heading',{name:'Approval details unavailable',exact:true}).waitFor();
 await card.getByText('No decision was sent. Review this action in the native client.',{exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(await card.getAttribute('data-history-session'),'session-one');
 assert.ok(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length>initialLists,
 'the event reconciles the tracked run approval list');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0);
 await page.getByRole('button',{name:'Back to chats',exact:true}).click();
 await page.getByRole('button',{name:'First conversation',exact:true}).waitFor();
 const afterRoute=calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length;
 await page.evaluate(item=>window.nullSessionApprovalStream.emit('approval',item),
  {...serialized,id:'stale-route',request_id:'stale-route'});
 await page.waitForTimeout(50);
 assert.equal(await page.locator('[data-approval-id="stale-route"]').count(),0);
 assert.equal(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length,afterRoute);
 control.user='other-owner';await page.evaluate(()=>app.start());
 const afterOwner=calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length;
 await page.evaluate(item=>window.nullSessionApprovalStream.emit('approval',item),
  {...serialized,id:'stale-owner',request_id:'stale-owner'});
 await page.waitForTimeout(50);
 assert.equal(await page.locator('[data-approval-id="stale-owner"]').count(),0);
 assert.equal(calls.filter(call=>call.p==='/approvals'&&call.method==='GET').length,afterOwner);
}));

for(const runSession of ['session-one','old-alias'])for(const outcome of ['held',503,403,404,409])
for(const detailOutcome of [403,404,409].includes(outcome)?[404,'unavailable']:['unavailable'])
for(const freshList of outcome===409 && detailOutcome===404?[false,true]:[false])
test(`generated held initial approval GET preserves decision authority (${runSession}, ${outcome}, ${detailOutcome}, fresh list ${freshList})`,{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 const pending=approvalRecord({run_session_id:runSession}),detailPath='/approvals/approval-1';
 let releaseList,releaseDetail,releaseDecision;
 control.notificationTarget={...approvalTarget,run_session_id:runSession};
 control.approvals=[pending];
 control.approvalDetail={...pending,status:'unavailable',executable:false,choices:[]};
 control.approvalHold=new Promise(resolve=>{releaseList=resolve;});
 control.approvalDetailHold=new Promise(resolve=>{releaseDetail=resolve;});
 control.decisionHold=new Promise(resolve=>{releaseDecision=resolve;});
 const requested=page.waitForRequest(request=>new URL(request.url()).pathname.endsWith(detailPath));
 await mount(page,'?notification=notice-target');await requested;
 control.approvalHold=null;releaseList();
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.getByRole('button',{name:'Approve once',exact:true}).waitFor();
 assert.equal(calls.filter(call=>call.p===detailPath).length,1,'positive INITIAL GET handler admission');
 await holdPasskey(page);
 await card.getByRole('button',{name:'Approve once',exact:true}).click();
 await page.waitForFunction(()=>window.passkeyRequest?.started);
 const posted=page.waitForRequest(request=>new URL(request.url()).pathname.endsWith('/approval-1/decision'));
 await page.evaluate(()=>finishPasskey());await posted;
 control.approvals=freshList?[pending]:[];
 if(outcome!=='held'){
  const decided=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/approval-1/decision'));
  control.decisionStatus=outcome;releaseDecision();
  await (await decided).finished();
  await card.getByRole('heading',{name:outcome===503?'Decision status unknown'
   :freshList?'Approval required':'Approval details unavailable',exact:true}).waitFor();
  if(freshList)await page.waitForFunction(()=>
   document.querySelectorAll('[data-approval-id="approval-1"] button:enabled').length===2);
 }
 assert.equal(calls.filter(call=>call.p===detailPath).length,1,'refresh still shares the pre-decision initial GET');
 if(detailOutcome===404)control.approvalDetailStatus=404;
 const staleResponse=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith(detailPath));
 control.approvalDetailHold=null;releaseDetail();
 const response=await staleResponse;
 assert.equal(response.status(),detailOutcome===404?404:200,'the initial GET returns before its abort deadline');
 await response.finished();
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
 assert.equal(await card.getByRole('heading').innerText(),outcome==='held'?'Decision pending'
  :outcome===503?'Decision status unknown':freshList?'Approval required':'Approval details unavailable',
 'the held initial GET must preserve newer decision authority');
 assert.equal(await card.locator('button:enabled').count(),freshList?2:0);
 if(outcome==='held'){
  releaseDecision();
  await card.getByRole('heading',{name:'Resolved',exact:true}).waitFor();
 }else if(outcome!==503){
  control.approvalDetailStatus=200;control.approvalDetail=pending;
  await page.evaluate(()=>dispatchEvent(new Event('focus')));
  await card.getByRole('heading',{name:'Approval required',exact:true}).waitFor();
  assert.equal(await card.locator('button:enabled').count(),2);
 }
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,1);
 assert.equal(calls.filter(call=>call.p==='/auth/verify/options').length,1);
 assert.equal(calls.filter(call=>call.p==='/auth/verify/finish').length,1);
 await page.evaluate(()=>app.destroy());
}));

test('held approval details cannot replace an ambiguous decision with sending',{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 const pending=approvalRecord(),sending=approvalRecord({status:'sending',executable:false,choices:[]});
 control.notificationTarget=approvalTarget;control.approvals=[pending];control.approvalDetail=sending;
 let releaseDetail,releaseDecision;
 control.approvalDetailHold=new Promise(resolve=>releaseDetail=resolve);
 control.decisionHold=new Promise(resolve=>releaseDecision=resolve);control.decisionStatus=503;
 await mount(page,'?notification=notice-target');
 const card=page.locator('.approval-card');
 await card.getByRole('button',{name:'Approve once'}).waitFor();
 const decisionPath='/approvals/approval-1/decision',detailPath='/approvals/approval-1';
 const deadline=Date.now()+5000;
 while(!calls.some(call=>call.p===detailPath && call.method==='GET') && Date.now()<deadline)await page.waitForTimeout(10);
 assert.ok(calls.some(call=>call.p===detailPath && call.method==='GET'),'the initial detail read is held');
 await holdPasskey(page);await card.getByRole('button',{name:'Approve once'}).click();
 await page.waitForFunction(()=>window.passkeyRequest?.started);
 await page.evaluate(()=>finishPasskey());
 while(!calls.some(call=>call.p===decisionPath) && Date.now()<deadline)await page.waitForTimeout(10);
 assert.ok(calls.some(call=>call.p===decisionPath),'verified decision reaches the API');
 releaseDecision();
 await card.getByRole('heading',{name:'Decision status unknown',exact:true}).waitFor();
 const staleResponse=page.waitForResponse(response=>response.url().endsWith(detailPath) && response.request().method()==='GET');
 control.approvalDetailHold=null;releaseDetail();await staleResponse;
 await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
 assert.equal(await card.getByRole('heading').innerText(),'Decision status unknown');
 assert.match(await card.locator('.inline-error').innerText(),/Synthetic unavailable/);
 assert.equal(await card.getByRole('button').count(),0,'a stale sending detail cannot restore controls');
 assert.equal(calls.filter(call=>call.p===decisionPath).length,1,'uncertainty never replays the decision');
 await page.evaluate(()=>app.destroy());
}));

for(const failure of ['503','lost response'])for(const [initial,final] of [['sending','resolved'],['unknown','cancelled']])
test(`missing ${initial} notification approval recovers after ${failure} without reload or decision`,{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 control.notificationTarget=approvalTarget;control.approvals=[];
 control.approvalDetail=approvalRecord({status:initial,executable:false,choices:[]});
 control.approvalDetailStatus=failure==='503'?503:200;control.approvalDetailLost=failure==='lost response';
 await mount(page,'?notification=notice-target');
 const placeholder=page.getByRole('region',{name:'Approval status',exact:true});
 await page.getByRole('heading',{name:'Approval status unavailable',exact:true}).waitFor();
 await placeholder.getByRole('button',{name:'Retry status',exact:true}).waitFor();
 const detailPath='/approvals/approval-1',reads=()=>calls.filter(call=>call.p===detailPath && call.method==='GET').length;
 assert.ok(reads()>=1);
 assert.equal(await page.locator('[data-approval-id]').count(),0,'an empty pending list must not invent a card');
 await placeholder.getByRole('button',{name:'Retry status',exact:true}).click();
 await placeholder.getByRole('button',{name:'Retry status',exact:true}).waitFor();
 await placeholder.getByRole('heading',{name:'Approval status unavailable',exact:true}).waitFor();
 const before=reads();
 let release;control.approvalDetailHold=new Promise(resolve=>release=resolve);
 control.approvalDetailStatus=200;control.approvalDetailLost=false;
 const response=page.waitForResponse(res=>res.url().endsWith(detailPath) && res.request().method()==='GET');
 const request=page.waitForRequest(req=>req.url().endsWith(detailPath) && req.method()==='GET');
 await placeholder.getByRole('button',{name:'Retry status',exact:true}).evaluate(button=>{
  for(let i=0;i<4;i++)button.click();
 });
 await request;
 await page.getByRole('heading',{name:'Checking approval status',exact:true}).waitFor();
 assert.equal(reads(),before+1,'repeated clicks start only one held read');
 control.approvalDetailHold=null;release();await response;
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.getByRole('heading',{name:initial==='sending'?'Decision pending':'Decision status unknown',exact:true}).waitFor();
 assert.equal(await page.locator('.approval-card').count(),1,'recovery replaces the placeholder with exactly one card');
 assert.equal(await card.getByRole('button').count(),0);
 control.approvalDetail=approvalRecord({status:final,executable:false,choices:[]});
 await page.evaluate(()=>dispatchEvent(new Event('focus')));
 await card.getByRole('heading',{name:final==='resolved'?'Resolved':'Cancelled',exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(calls.filter(call=>call.p.includes('/decision') || call.p.startsWith('/auth/verify')
  || call.p.startsWith('/runs/') && call.method==='POST').length,0,'status recovery is read-only');
 await page.evaluate(()=>app.destroy());
}));

for(const outcome of ['detail','failure'])test(`late approval retry ${outcome} cannot update a newer session`,{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 control.notificationTarget=approvalTarget;control.approvals=[];
 control.approvalDetail=approvalRecord({status:'unknown',executable:false,choices:[]});control.approvalDetailStatus=503;
 await mount(page,'?notification=notice-target');
 const retry=page.getByRole('button',{name:'Retry status',exact:true});await retry.waitFor();
 let release;control.approvalDetailHold=new Promise(resolve=>release=resolve);
 control.approvalDetailStatus=outcome==='detail'?200:503;
 const matches=request=>new URL(request.url()).pathname==='/hermes/app-api/approvals/approval-1'
  && request.method()==='GET';
 const request=page.waitForRequest(matches);
 const cancelled=page.waitForEvent('requestfailed',{predicate:matches});
 await retry.click();await request;
 await toSessions(page);
 await page.getByRole('button',{name:/Second conversation/}).click();
 await page.getByRole('heading',{name:'Second conversation'}).waitFor();
 const failed=await cancelled;
 assert.match(failed.failure().errorText,/abort|cancel/i,'leaving the chat cancels the held retry GET');
 control.approvalDetailHold=null;release();
 await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
 assert.equal(await page.locator('.approval-card').count(),0);
 assert.equal(await page.getByRole('button',{name:'Retry status',exact:true}).count(),0);
 assert.equal(calls.filter(call=>call.p.includes('/decision') || call.p.startsWith('/auth/verify')).length,0);
 await page.evaluate(()=>app.destroy());
}));

for(const [initial,final] of [['sending','resolved'],['unknown','cancelled']])test(`mounted ${initial} approval revalidates after focus without losing reader focus`,{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 const transitioning=approvalRecord({status:initial,executable:false,choices:[]});
 control.notificationTarget=approvalTarget;control.approvals=[];control.approvalDetail=transitioning;
 await mount(page,'?notification=notice-target');
 const card=page.locator('.approval-card');
 await card.getByRole('heading',{name:initial==='sending'?'Decision pending':'Decision status unknown',exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0);
 const detailPath='/approvals/approval-1',before=calls.filter(call=>call.p===detailPath && call.method==='GET').length;
 let release;control.approvalDetailHold=new Promise(resolve=>release=resolve);
 const listResponses=responseBatch(page,'/app-api/approvals',4);
 await page.evaluate(()=>{for(let i=0;i<4;i++)dispatchEvent(new Event('focus'));});
 await listResponses;
 await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
 assert.equal(calls.filter(call=>call.p===detailPath && call.method==='GET').length,before+1,
  'repeated focus refreshes share one held target-detail request');
 const staleResponse=page.waitForResponse(response=>response.url().endsWith(detailPath) && response.request().method()==='GET');
 const focused=await page.evaluate(()=>document.activeElement===document.querySelector('.approval-card'));
 control.approvalDetail=approvalRecord({status:final,executable:false,choices:[]});
 control.approvalDetailHold=null;release();await staleResponse;
 await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
 assert.equal(await card.getByRole('heading').innerText(),initial==='sending'?'Decision pending':'Decision status unknown',
  'the captured transitional response does not invent a final outcome');
 assert.equal(await page.evaluate(()=>document.activeElement===document.querySelector('.approval-card')),focused,
  'refresh does not steal reader focus');
 await page.evaluate(()=>dispatchEvent(new Event('focus')));
 await card.getByRole('heading',{name:final==='resolved'?'Resolved':'Cancelled',exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(calls.filter(call=>call.p==='/approvals/approval-1/decision').length,0);
 await page.evaluate(()=>app.destroy());
}));

test('a locally expired approval rechecks its final status in the generated browser',{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 await page.clock.install();
 const item=approvalRecord({expires_at:Date.now()/1000+2});
 control.notificationTarget=approvalTarget;control.approvals=[item];control.approvalDetail=item;
 await mount(page,'?notification=notice-target');
 const card=page.locator('.approval-card'),cardHandle=await card.elementHandle();
 await card.getByRole('button',{name:'Approve once'}).waitFor();

 control.approvals=[];
 control.approvalDetail=approvalRecord({status:'resolved',executable:false,choices:[]});
 await page.clock.fastForward(2500);
 await card.getByRole('heading',{name:'Expired',exact:true}).waitFor();
 assert.equal(await decisions(card).count(),0,'local expiry keeps decision controls disabled');

 const detailPath='/approvals/approval-1',before=calls.filter(call=>call.p===detailPath && call.method==='GET').length;
 const response=page.waitForResponse(res=>res.url().endsWith(detailPath) && res.request().method()==='GET');
 await page.evaluate(()=>dispatchEvent(new Event('focus')));
 await response;
 await card.getByRole('heading',{name:'Resolved',exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0);
 assert.ok(calls.filter(call=>call.p===detailPath && call.method==='GET').length>before);
 assert.equal(await cardHandle.evaluate(node=>node===document.querySelector('.approval-card')),true,
 'authoritative revalidation updates the mounted card instead of adding a duplicate');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision') || call.p.startsWith('/auth/verify')
 || call.p.startsWith('/runs/') && call.method==='POST').length,0,'reconciliation is read-only');
 await page.evaluate(()=>app.destroy());
}));

for(const status of ['sending','unknown'])test(`generated local expiry accepts fresh ${status} after same-owner reentry`,{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 await page.clock.install();
 const item=approvalRecord({expires_at:Date.now()/1000+2});
 control.notificationTarget=approvalTarget;control.approvals=[item];control.approvalDetail=item;
 await mount(page,'?notification=notice-target');
 const card=page.locator('[data-approval-id="approval-1"]');
 await card.getByRole('button',{name:'Approve once'}).waitFor();
 control.approvals=[];await page.clock.fastForward(2500);
 await card.getByRole('heading',{name:'Expired',exact:true}).waitFor();
 assert.equal(await decisions(card).count(),0);
 control.approvalDetail=item;
 const stalePendingResponse=page.waitForResponse(response=>
  new URL(response.url()).pathname.endsWith('/approvals/approval-1'));
 await page.evaluate(()=>dispatchEvent(new Event('focus')));
 await stalePendingResponse;
 assert.equal(await card.getByRole('heading').innerText(),'Expired','stale pending data cannot resurrect local expiry');
 assert.equal(await decisions(card).count(),0);
 control.approvalDetail={...item,status,executable:false,choices:[]};
 await page.evaluate(()=>history.replaceState({},'','/hermes/?notification=notice-target'));
 await page.evaluate(()=>app.start());
 await page.waitForTimeout(100);
 assert.equal(await card.getByRole('heading').innerText(),
  status==='sending'?'Decision pending':'Decision status unknown',
  `fresh ${status} was not applied; calls=${calls.map(call=>call.p).join(',')}`);
 assert.equal(await card.getByRole('button').count(),0,'fresh transitional status stays non-actionable');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')).length,0,'status reentry never decides');
 await page.evaluate(()=>app.destroy());
}));

test('generated approval detail batches rotate past transient failures and stay bounded',{timeout:30000},()=>fixture(async({page,control,calls})=>{
 await page.clock.install();
 const items=Array.from({length:11},(_,index)=>approvalRecord({
  id:`expired-${index}`,request_id:`expired-request-${index}`,expires_at:Date.now()/1000+2
 }));
 control.approvals=items;
 control.approvalDetails=Object.fromEntries(items.map((item,index)=>[item.id,{
  ...item,status:index===10?'resolved':'expired',executable:false,choices:[]
 }]));
 await page.getByRole('button',{name:'First conversation',exact:true}).click();
 const cards=page.locator('.approval-card');
 await page.waitForFunction(()=>document.querySelectorAll('.approval-card').length===11);
 await page.clock.fastForward(2500);
 await page.locator('[data-approval-id="expired-0"]').getByRole('heading',{name:'Expired',exact:true}).waitFor();
 assert.equal(await cards.count(),11);
 control.approvalDetailStatus=503;
 const firstBatch=items.slice(0,10).map(item=>page.waitForResponse(response=>
  new URL(response.url()).pathname.endsWith(`/approvals/${item.id}`)));
 await page.evaluate(()=>dispatchEvent(new Event('focus')));
 await Promise.all(firstBatch);
 const detailReads=()=>calls.filter(call=>call.method==='GET'&&/^\/approvals\/expired-\d+$/.test(call.p));
 assert.equal(detailReads().length,10,'one refresh reads at most ten approval details');
 assert.deepEqual(new Set(detailReads().map(call=>call.p)),new Set(items.slice(0,10).map(item=>`/approvals/${item.id}`)));
 assert.equal(await page.evaluate(ids=>ids.every(id=>
  document.querySelector(`[data-approval-id="${id}"] h3`)?.textContent==='Expired'),
 items.slice(0,10).map(item=>item.id)),true);

 control.approvalDetailStatus=200;
 const laterResponse=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/approvals/expired-10'));
 const secondBatch=items.slice(10).concat(items.slice(0,9)).map(item=>page.waitForResponse(response=>
  new URL(response.url()).pathname.endsWith(`/approvals/${item.id}`)));
 await page.evaluate(()=>dispatchEvent(new Event('focus')));
 await Promise.all([laterResponse,...secondBatch]);
 await page.locator('[data-approval-id="expired-10"]').getByRole('heading',{name:'Resolved',exact:true}).waitFor();
 assert.equal(detailReads().length,20,'each focus refresh stays within a ten-detail batch');
 assert.equal(await page.locator('[data-approval-id="expired-10"] button').count(),0);
 assert.equal(await page.locator('.approval-card').count(),11,'reconciliation preserves card order and identity');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')||call.p.startsWith('/auth/verify')
  ||call.p.startsWith('/runs/')&&call.method==='POST').length,0,'detail reconciliation is read-only');
 await page.evaluate(()=>app.destroy());
}));

test('generated simultaneous expiry renders 1,000 approvals with bounded history scans',{timeout:60000},()=>fixture(async({page,control})=>{
 await page.clock.install();
 const count=1000,items=Array.from({length:count},(_,index)=>approvalRecord({
  id:`expiry-${index}`,run_id:`expiry-run-${index}`,request_id:`expiry-request-${index}`,
  session_id:'session-one',run_session_id:'session-one',expires_at:Date.now()/1000+2
 }));
 control.approvals=items;
 control.realHistory={
  latest:{items:items.map((item,index)=>({id:index+1,role:'user',content:`Request ${index}`,
   run_id:item.run_id,session_id:'session-one'})),offset:0,total:count},
  pages:{},runs:{}
 };
 await page.evaluate(()=>{
  window.historyAnchorScans=0;
  const query=Element.prototype.querySelectorAll;
  Element.prototype.querySelectorAll=function(selector,...args){
   if(selector==='[data-history-run]'&&this.classList?.contains('messages'))window.historyAnchorScans++;
   return query.call(this,selector,...args);
  };
 });
 await page.getByRole('button',{name:'First conversation',exact:true}).click();
 await page.waitForFunction(expected=>document.querySelectorAll('.approval-card').length===expected,count);
 assert.ok(await page.evaluate(()=>window.historyAnchorScans<=1),
  'the mounted transcript is indexed once before expiry callbacks');
 await page.clock.fastForward(2500);
 await page.waitForFunction(expected=>[...document.querySelectorAll('.approval-card h3')]
  .length===expected&&[...document.querySelectorAll('.approval-card h3')]
  .every(node=>node.textContent==='Expired'),count);
 assert.equal(await page.evaluate(()=>window.historyAnchorScans),1,
  'expiring mounted cards does not rescan the unchanged history anchors');
 assert.equal(await page.locator('.approval-card').count(),count);
 assert.equal(await decisions(page.locator('.approval-card')).count(),0);
 assert.equal(await page.evaluate(ids=>ids.every(id=>{
  const anchor=document.querySelector(`[data-history-run="${id.replace('expiry-','expiry-run-')}"]`),
   card=document.querySelector(`[data-approval-id="${id}"]`);
  return anchor?.nextElementSibling===card;
 }),['expiry-0','expiry-499','expiry-999']),true,'representative cards retain request chronology');
 await toSessions(page);
 await page.getByRole('button',{name:'First conversation',exact:true}).waitFor();
 await page.evaluate(()=>app.destroy());
}));

test('generated held approval detail aborts and releases fair reconciliation',{timeout:30000},()=>fixture(async({page,control,calls})=>{
await page.clock.install();
const items=Array.from({length:12},(_,index)=>approvalRecord({
 id:`missing-${index}`,request_id:`missing-request-${index}`,status:'details_unavailable',
 expires_at:null,executable:false,choices:[],
 error:'Native approval details are unavailable after interruption; review in the native client'
}));
const sibling=approvalRecord({id:'sibling',request_id:'sibling-request'});
control.approvals=[...items,sibling];
control.approvalDetails=Object.fromEntries(items.map(item=>[item.id,item]));
control.activeRun={id:items[0].run_id,session_id:'session-one',status:'waiting_for_approval'};
let release;
control.approvalDetailHold=new Promise(resolve=>{release=resolve;});
control.approvalDetailHoldFor=items[0].id;
await page.getByRole('button',{name:'First conversation',exact:true}).click();
await page.waitForFunction(()=>document.querySelectorAll('.approval-card').length===13);
control.approvals=[sibling];
const firstBatch=items.slice(0,10).map(item=>page.waitForRequest(request=>
 new URL(request.url()).pathname.endsWith(`/approvals/${item.id}`)
 && request.method()==='GET'));
const firstList=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/approvals'));
await page.evaluate(()=>dispatchEvent(new Event('focus')));
await Promise.all([firstList,...firstBatch]);
const waitForAdmission=async(path,count)=>{
 const deadline=Date.now()+5000;
 while(calls.filter(call=>call.p===path&&call.method==='GET').length<count&&Date.now()<deadline)
  await new Promise(resolve=>setImmediate(resolve));
 assert.equal(calls.filter(call=>call.p===path&&call.method==='GET').length,count,
  `the fixture server admitted ${count} GETs for ${path}`);
};
await waitForAdmission(`/approvals/${items[0].id}`,1);
const failed=page.waitForEvent('requestfailed',{predicate:request=>
 new URL(request.url()).pathname.endsWith(`/approvals/${items[0].id}`)
 && request.method()==='GET'});
await page.clock.fastForward(10000);
await page.waitForTimeout(40);
control.approvalDetailHold=null;
const later=page.waitForRequest(request=>
 new URL(request.url()).pathname.endsWith(`/approvals/${items[10].id}`));
const retry=page.waitForRequest(request=>
 new URL(request.url()).pathname.endsWith(`/approvals/${items[0].id}`));
const retryResponse=page.waitForResponse(response=>
 new URL(response.url()).pathname.endsWith(`/approvals/${items[0].id}`)
 && response.request().method()==='GET');
const nextList=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/approvals'));
await page.evaluate(()=>dispatchEvent(new Event('focus')));
await Promise.all([nextList,later,retry,retryResponse]);
const aborted=await failed;
assert.match(aborted.failure().errorText,/abort|cancel/i,'the ten-second deadline aborts the held exact GET');
await waitForAdmission(`/approvals/${items[0].id}`,2);
assert.equal(calls.filter(call=>call.p===`/approvals/${items[0].id}`).length,2,
 'the retry is admitted by the fixture server after the aborted first read');
assert.ok(calls.some(call=>call.p===`/approvals/${items[10].id}`),
 'later cards progress after a held request exceeds its abort deadline');
assert.equal(await page.locator('.approval-card').count(),13);
assert.equal(await page.locator('.approval-card h3').evaluateAll(nodes=>
 nodes.filter(node=>node.textContent==='Approval details unavailable').length),12);
assert.equal(await page.locator(`[data-approval-id="${sibling.id}"] button`).count(),2);
assert.equal(calls.filter(call=>call.p.endsWith('/decision')||call.p.startsWith('/auth/verify')).length,0);
release();
await page.evaluate(()=>app.destroy());
}));

for(const status of ['sending','unknown'])test(`generated mounted expiry survives cache eviction before fresh ${status}`,{timeout:60000},()=>fixture(async({page,control,calls})=>{
 await page.clock.install();
 const items=Array.from({length:101},(_,index)=>approvalRecord({
  id:`expired-${index}`,request_id:`expired-request-${index}`,expires_at:Date.now()/1000+2
 }));
 control.approvals=items;
 control.approvalDetails=Object.fromEntries(items.map((item,index)=>[item.id,{
  ...item,status:index===0?'pending':'expired',executable:false,choices:[]
 }]));
 await page.getByRole('button',{name:'First conversation',exact:true}).click();
 const cards=page.locator('.approval-card'),first=page.locator('[data-approval-id="expired-0"]');
 await page.waitForFunction(()=>document.querySelectorAll('.approval-card').length===101);
 await page.clock.fastForward(2500);
 await first.getByRole('heading',{name:'Expired',exact:true}).waitFor();
 control.approvals=[];

 const detailReads=()=>calls.filter(call=>call.method==='GET'&&call.p.startsWith('/approvals/')
  && /^expired-\d+$/.test(call.p.slice('/approvals/'.length)));
 for(let batch=0;batch<11;batch++){
  const start=batch===10?100:batch*10;
  const ids=Array.from({length:10},(_,offset)=>items[(start+offset)%items.length].id);
  control.approvalDetailStatus=batch===0?503:200;
  if(batch===10)control.approvalDetails['expired-0']={
   ...items[0],status,executable:false,choices:[]
  };
  const responses=ids.map(id=>page.waitForResponse(response=>
   new URL(response.url()).pathname.endsWith(`/approvals/${id}`)
   && response.request().method()==='GET'));
  await page.evaluate(()=>dispatchEvent(new Event('focus')));
  await Promise.all(responses);
  assert.equal(detailReads().length,(batch+1)*10,'each reconciliation reads at most one ten-detail batch');
 }
 await first.getByRole('heading',{name:status==='sending'?'Decision pending':'Decision status unknown',exact:true}).waitFor();
 assert.equal(await first.getByRole('button').count(),0,'a fresh transitional result remains non-actionable');
 assert.equal(await cards.count(),101,'all mounted approval cards retain identity');
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')||call.p.startsWith('/auth/verify')
  ||call.p.startsWith('/runs/')&&call.method==='POST').length,0,'rotation and revalidation never decide');
 await page.evaluate(()=>app.destroy());
}));

for(const count of [100,101])for(const status of ['sending','unknown'])for(const stalePending of [false,true])
test(`generated held initial detail preserves expiry provenance (${count}, ${status}, stale pending ${stalePending})`,{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 await page.clock.install();
 const items=Array.from({length:count},(_,index)=>approvalRecord({
  id:index===0?'approval-1':`expired-${index}`,request_id:index===0?'request-1':`expired-request-${index}`,
  expires_at:Date.now()/1000+2
 }));
 let releaseList,releaseDetail;
 control.notificationTarget=approvalTarget;control.approvals=items;
 control.approvalHold=new Promise(resolve=>{releaseList=resolve;});
 control.approvalDetailHold=new Promise(resolve=>{releaseDetail=resolve;});
 control.approvalDetail={...items[0],status:stalePending?'pending':status,
  executable:stalePending,choices:stalePending?['once','deny']:[]};
 const detailPath='/approvals/approval-1',detailReads=()=>calls.filter(call=>call.p===detailPath&&call.method==='GET').length;
 const requested=page.waitForRequest(request=>new URL(request.url()).pathname.endsWith(detailPath));
 await mount(page,'?notification=notice-target');
 await requested;
 assert.equal(detailReads(),1,'the initial target detail is held before the list mounts');
 releaseList();control.approvalHold=null;
 await page.waitForFunction(count=>document.querySelectorAll('.approval-card').length===count,count);
 const card=page.locator('[data-approval-id="approval-1"]');
 await page.clock.fastForward(2500);
 await card.getByRole('heading',{name:'Expired',exact:true}).waitFor();
 assert.equal(await page.locator('.approval-card h3').evaluateAll(nodes=>nodes.every(node=>node.textContent==='Expired')),true);
 assert.equal(await decisions(card).count(),0);
 assert.equal(detailReads(),1,'the regression exercises the initial fallback, not focus refresh');
 const initialResponse=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith(detailPath));
 releaseDetail();control.approvalDetailHold=null;
 await initialResponse;
 await page.waitForTimeout(100);
 if(stalePending){
  assert.equal(await card.getByRole('heading').innerText(),'Expired','held stale pending stays non-actionable');
  assert.equal(await decisions(card).count(),0);
  control.approvals=[];control.approvalDetail={...items[0],status,executable:false,choices:[]};
  const refreshed=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith(detailPath));
  await page.evaluate(()=>dispatchEvent(new Event('focus')));
  await refreshed;
  assert.equal(detailReads(),2,'later authenticated detail reuses retained local-expiry provenance');
 }
 await card.getByRole('heading',{name:status==='sending'?'Decision pending':'Decision status unknown',exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),0);
 assert.equal(await page.locator('.approval-card').count(),count);
 assert.equal(calls.filter(call=>call.p.endsWith('/decision')||call.p.startsWith('/auth/verify')
  ||call.p.startsWith('/runs/')&&call.method==='POST').length,0,'initial status reconciliation never decides or resubmits');
 await page.evaluate(()=>app.destroy());
}));

for(const status of ['sending','expired'])test(`a held ${status} detail cannot update a newer session after route teardown`,{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 control.notificationTarget=approvalTarget;control.approvals=[];
 control.approvalDetail=approvalRecord({status,executable:false,choices:[]});
 await mount(page,'?notification=notice-target');
 await page.getByRole('heading',{name:status==='sending'?'Decision pending':'Expired',exact:true}).waitFor();
 let release;control.approvalDetailHold=new Promise(resolve=>release=resolve);
 const detailPath='/approvals/approval-1',before=calls.filter(call=>call.p===detailPath && call.method==='GET').length;
 const listResponse=responseBatch(page,'/app-api/approvals',1);
 await page.evaluate(()=>dispatchEvent(new Event('focus')));
 await listResponse;
 await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
 assert.equal(calls.filter(call=>call.p===detailPath && call.method==='GET').length,before+1);
 const cancelled=page.waitForEvent('requestfailed',{predicate:request=>
  new URL(request.url()).pathname==='/hermes/app-api'+detailPath && request.method()==='GET'});
 await toSessions(page);
 await page.getByRole('button',{name:/Second conversation/}).click();
 await page.getByRole('heading',{name:'Second conversation'}).waitFor();
 const failed=await cancelled;
 assert.match(failed.failure().errorText,/abort|cancel/i,'route teardown cancels the actual detail GET');
 control.approvalDetailHold=null;release();
 await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
 assert.equal(await page.locator('.approval-card').count(),0,'a response from the closed chat cannot place an approval');
 assert.equal(calls.filter(call=>call.p==='/approvals/approval-1/decision').length,0);
 await page.evaluate(()=>app.destroy());
}));

test('approval controls retain pending and card-scoped errors across focus refresh',{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 const item=approvalRecord();control.notificationTarget=approvalTarget;control.approvals=[item];control.approvalDetail=item;
 await mount(page,'?notification=notice-target');await page.getByRole('button',{name:'Approve once'}).waitFor();
 await page.waitForTimeout(100);
 const preview=page.locator('.review-payload');
 // Sideways, because a command that is cut off in height is approved only from the reader.
 await preview.evaluate(node=>{node.style.width='60px';node.style.whiteSpace='pre';node.style.overflow='auto';node.scrollLeft=8;});
 const previewScroll=await preview.evaluate(node=>node.scrollLeft);assert.equal(previewScroll,8);
 const approve=page.getByRole('button',{name:'Approve once'}),cardElement=await page.locator('.approval-card').elementHandle();
 await holdPasskey(page);
 await approve.focus();
 await approve.click();
 await page.waitForFunction(()=>window.passkeyRequest?.started);
 const passkeyFocus=await cardElement.evaluate(node=>({connected:node.isConnected,active:document.activeElement===node}));
 assert.ok(passkeyFocus.connected && passkeyFocus.active,`passkey flow keeps focus in the approval card: ${JSON.stringify({passkeyFocus,calls:calls.map(call=>call.p)})}`);
 await page.evaluate(()=>dispatchEvent(new Event('focus')));await page.waitForTimeout(80);
 const focusAfterRefresh=await cardElement.evaluate(node=>({connected:node.isConnected,active:document.activeElement===node}));
 assert.ok(focusAfterRefresh.connected && focusAfterRefresh.active,`an unchanged refresh preserves keyboard focus: ${JSON.stringify(focusAfterRefresh)}`);
 assert.equal(await preview.evaluate(node=>node.scrollLeft),previewScroll,'an unchanged refresh preserves preview scroll');
 assert.equal(await page.getByRole('button',{name:'Approve once'}).isDisabled(),true,'focus refresh must not enable duplicate approval while passkey is pending');
 await page.evaluate(()=>cancelPasskey());
 await page.locator('.approval-card').getByText(/Passkey request cancelled or not allowed/).waitFor();
 assert.equal(await page.locator('.approval-card').getByRole('button',{name:'Approve once'}).isDisabled(),false,'a cancelled verification can be deliberately retried');

 let release;control.decisionHold=new Promise(resolve=>release=resolve);control.decisionStatus=503;
 await holdPasskey(page);
 await page.locator('.approval-card').getByRole('button',{name:'Deny'}).click();
 await page.waitForFunction(()=>window.passkeyRequest?.started);
 await page.evaluate(()=>finishPasskey());
 const decisionPath='/approvals/approval-1/decision',deadline=Date.now()+5000;
 while(!calls.some(call=>call.p===decisionPath) && Date.now()<deadline)await page.waitForTimeout(10);
 assert.ok(calls.some(call=>call.p===decisionPath),'verified deny request must reach the decision endpoint');
 await page.evaluate(()=>dispatchEvent(new Event('focus')));await page.waitForTimeout(80);
 assert.equal(await page.locator('.approval-card').getByRole('button',{name:'Deny'}).isDisabled(),true,'refresh must keep a submitted decision locked');
 release();await page.locator('.approval-card').getByText('Synthetic unavailable').waitFor();
 assert.equal(await page.locator('.approval-card').getByRole('button',{name:'Deny'}).count(),0,'an uncertain decision must not be resubmitted');
}));
test('approval acknowledgement wins over list removal and changed actions reject stale passkey results',{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 const item=approvalRecord();control.notificationTarget=approvalTarget;control.approvals=[item];control.approvalDetail=item;
 await mount(page,'?notification=notice-target');await page.getByRole('button',{name:'Deny'}).waitFor();
 let release;control.decisionHold=new Promise(resolve=>release=resolve);
 await holdPasskey(page);
 await page.getByRole('button',{name:'Deny'}).click();
 await page.waitForFunction(()=>window.passkeyRequest?.started);
 await page.evaluate(()=>finishPasskey());
 const decisionPath='/approvals/approval-1/decision',deadline=Date.now()+5000;
 while(!calls.some(call=>call.p===decisionPath) && Date.now()<deadline)await page.waitForTimeout(10);
 assert.ok(calls.some(call=>call.p===decisionPath),'verified deny request must reach the decision endpoint');
 control.approvals=[];await page.evaluate(()=>dispatchEvent(new Event('focus')));await page.waitForTimeout(80);
 release();await page.locator('.approval-card').getByRole('heading',{name:'Resolved'}).waitFor();
 assert.equal(calls.filter(call=>call.p==='/approvals/approval-1/decision').length,1);

 control.approvals=[item];control.approvalDetail=item;await mount(page,'?notification=notice-target');await page.getByRole('button',{name:'Approve once'}).waitFor();
 await holdPasskey(page);await page.getByRole('button',{name:'Approve once'}).click();await page.waitForFunction(()=>window.passkeyRequest?.started);
 control.approvals=[approvalRecord({command:'Changed synthetic command'})];
 await page.evaluate(()=>dispatchEvent(new Event('focus')));await page.locator('.approval-card').getByText('Changed synthetic command').waitFor();
 await page.evaluate(()=>finishPasskey());await page.waitForTimeout(80);
 assert.equal(calls.filter(call=>call.p==='/approvals/approval-1/decision').length,1,'changed action details must reject the stale passkey result');
}));
test('late approval lists and passkey results cannot cross a newer route or owner',{timeout:30000},()=>fixture(async({page,control,mount,calls})=>{
 let release;control.approvalHold=new Promise(resolve=>release=resolve);control.approvals=[approvalRecord()];
 await page.getByRole('button',{name:/First conversation/}).click();
 await page.getByRole('textbox',{name:'Message Hermes'}).waitFor();
 await toSessions(page);
 await page.getByRole('button',{name:/Second conversation/}).click();
 await page.getByRole('textbox',{name:'Message Hermes'}).waitFor();
 release();await page.waitForTimeout(80);
 assert.match(await page.locator('.conversation-head h1').innerText(),/Second conversation/);
 assert.equal(await page.locator('.approval-card').count(),0,'a prior session response cannot place its approval in a newer chat');

 control.notificationTarget=approvalTarget;control.approvals=[approvalRecord()];control.approvalDetail=control.approvals[0];
 await mount(page,'?notification=notice-target');await page.getByRole('button',{name:'Approve once'}).waitFor();
 await holdPasskey(page);await page.getByRole('button',{name:'Approve once'}).click();await page.waitForFunction(()=>window.passkeyRequest?.started);
 control.user='fixture-new-owner';control.approvals=[];
 await page.evaluate(()=>app.start());await page.waitForFunction(()=>app.state.user?.id==='fixture-new-owner');
 await page.evaluate(()=>finishPasskey());await page.waitForTimeout(80);
 assert.equal(calls.filter(call=>call.p==='/approvals/approval-1/decision').length,0,'a late verification cannot decide for a replacement owner');
}));
test('pending presence cannot renew during account revalidation or after a new owner',{timeout:30000},()=>fixture(async({page,control,calls})=>{
 await page.clock.install();
 let finishPresence,finishAuth;control.presenceHold=new Promise(r=>finishPresence=r);
 await page.getByRole('button',{name:/First conversation/}).click();await page.waitForTimeout(80);
 const presence=()=>calls.filter(c=>c.p==='/push/presence');assert.equal(presence().at(-1)?.body.visible,true);
 control.authHold=new Promise(r=>finishAuth=r);
 await page.evaluate(()=>{void app.start();});await page.waitForTimeout(80);
 assert.equal(presence().at(-1).body.visible,false,'revalidation must revoke old presence before awaiting new identity');
 assert.ok(presence().at(-1).body.sequence>presence()[0].body.sequence,'revoke overtakes in-flight show with monotonic sequence');
 const count=presence().length;await page.clock.fastForward(60000);await page.waitForTimeout(80);assert.equal(presence().length,count);
 control.user='fixture-new-owner';control.authHold=null;finishAuth();control.presenceHold=null;finishPresence();
 await page.waitForFunction(()=>app.state.user?.id==='fixture-new-owner');
 await page.evaluate(()=>dispatchEvent(new Event('focus')));await page.clock.fastForward(60000);await page.waitForTimeout(80);assert.equal(presence().length,count,'late responses cannot restore the previous account lease');
}));
test('two tab presence IDs are independent and pagehide logout never renew a lease',{timeout:30000},()=>fixture(async({page,context,mount,calls,control})=>{
 control.messagesDelay=1200; // Keep the old click-plus-60ms race reproducible.
 // A click dispatch does not await the owned conversation read or its presence POST.
 await presenceResponse(page,{session_id:'session-one',visible:true},()=>page.getByRole('button',{name:/First conversation/}).click());
 const presence=()=>calls.filter(c=>c.p==='/push/presence');const first=presence().find(c=>c.body.visible)?.body.client_id;assert.ok(first);
 const second=await context.newPage();await mount(second);await second.bringToFront();
 await presenceResponse(second,{session_id:'session-two',visible:true},()=>second.getByRole('button',{name:/Second conversation/}).click());
 const secondId=presence().find(c=>c.body.session_id==='session-two' && c.body.visible)?.body.client_id;assert.ok(secondId);assert.notEqual(first,secondId);
 await presenceResponse(second,{client_id:secondId,visible:false},()=>second.evaluate(()=>dispatchEvent(new Event('pagehide'))));
 assert.equal(presence().at(-1).body.client_id,secondId);assert.equal(presence().at(-1).body.visible,false);
 await presenceResponse(second,{client_id:secondId,visible:true},()=>second.evaluate(()=>dispatchEvent(new Event('pageshow'))));assert.equal(presence().at(-1).body.visible,true);
 await settings(second);await check(second,'Approvals',true);await second.getByRole('button',{name:'Sign out',exact:true}).click();await second.getByRole('button',{name:'Sign in with a passkey',exact:true}).waitFor();
 const count=presence().filter(c=>c.body.client_id===secondId).length;
 await second.evaluate(()=>{dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));});await second.waitForTimeout(60);
 assert.equal(presence().filter(c=>c.body.client_id===secondId).length,count);
 const logout=calls.findIndex(c=>c.p==='/auth/logout');assert.ok(logout>0);assert.ok(calls.slice(0,logout).some(c=>c.p==='/push/presence' && c.body.client_id===secondId && !c.body.visible));
 for(const id of [first,secondId]){const seq=presence().filter(c=>c.body.client_id===id).map(c=>c.body.sequence);assert.deepEqual(seq,[...seq].sort((a,b)=>a-b));assert.equal(new Set(seq).size,seq.length);}
}));
test('presence reload preserves tab high-water sequence while copied tabs and devices get separate identity',{timeout:30000},()=>fixture(async({page,context,mount,calls,control})=>{
 await page.getByRole('button',{name:/First conversation/}).click();await page.waitForTimeout(80);
 const presence=()=>calls.filter(c=>c.p==='/push/presence');const first=presence().at(-1).body;
 await page.reload();await mount(page);await page.getByRole('button',{name:/First conversation/}).click();await page.waitForTimeout(80);
 const resumed=presence().at(-1).body;assert.equal(resumed.client_id,first.client_id,'reload must reuse tab identity, not consume another server client slot');assert.ok(resumed.sequence>first.sequence);
 const storage=await page.evaluate(()=>Object.fromEntries(Object.keys(sessionStorage).map(k=>[k,sessionStorage.getItem(k)])));
 const cloned=await context.newPage();await cloned.goto(page.url());await cloned.evaluate(storage=>{for(const [k,v] of Object.entries(storage))sessionStorage.setItem(k,v);},storage);await mount(cloned);await cloned.bringToFront();
 await cloned.getByRole('button',{name:/Second conversation/}).click();await cloned.waitForTimeout(80);
 assert.notEqual(presence().at(-1).body.client_id,first.client_id,'a copied sessionStorage tab cannot share an active lease identity');
 await page.bringToFront();control.csrf='different-device-csrf';await page.evaluate(()=>app.start());await page.getByRole('button',{name:/First conversation/}).click();await page.waitForTimeout(80);
 assert.notEqual(presence().at(-1).body.client_id,first.client_id,'same account with a new authenticated device must not reuse the previous device scope');
 assert.equal(await page.evaluate(()=>Object.keys(localStorage).some(k=>k.includes('push-presence'))),false);
}));
test('hung presence is bounded to one abortable request and ten second teardown',{timeout:30000},()=>fixture(async({page,ui,control})=>{
 control.messagesDelay=1200; // Lease timing starts after conversation readiness, not click dispatch.
 await page.clock.install();
 await page.evaluate(()=>{
  const original=window.fetch;window.presenceTransport={active:0,max:0,requests:[],aborted:0};
  window.fetch=(url,options)=>{
   if(!String(url).endsWith('/push/presence'))return original(url,options);
   const state=presenceTransport;state.active++;state.max=Math.max(state.max,state.active);state.requests.push(JSON.parse(options.body));
   return new Promise((resolve,reject)=>{options.signal?.addEventListener('abort',()=>{state.active--;state.aborted++;reject(new DOMException('Aborted','AbortError'));},{once:true});});
  };
 });
 await page.evaluate(async ui=>{app.destroy();const {mountApp}=await import('./'+ui);const {createAPI}=await import('./api.'+ui.split('.')[1]+'.mjs');window.app=await mountApp(document,createAPI(),window);},ui);
 await page.getByRole('button',{name:/First conversation/}).click();
 // Wait for the intercepted transport to start before measuring its unchanged deadline.
 await page.waitForFunction(()=>presenceTransport.active===1);
 assert.equal(await page.evaluate(()=>presenceTransport.active),1);
 await page.clock.fastForward(10000);await page.waitForTimeout(40);
 assert.equal(await page.evaluate(()=>presenceTransport.active),0,'hung heartbeat is aborted at 10 seconds');
 await page.clock.fastForward(5000);await page.waitForTimeout(40);assert.equal(await page.evaluate(()=>presenceTransport.active),1);
 await page.evaluate(()=>dispatchEvent(new Event('blur')));assert.equal(await page.evaluate(()=>presenceTransport.requests.at(-1).visible),false);
 assert.equal(await page.evaluate(()=>presenceTransport.max),1,'superseded request is aborted before new visibility state dispatch');
 await settings(page);await check(page,'Approvals',true);await page.clock.fastForward(10000);assert.equal(await page.evaluate(()=>presenceTransport.active),0);
 await toSessions(page);await page.getByRole('button',{name:/First conversation/}).click();
 await page.evaluate(()=>dispatchEvent(new Event('focus')));
 await page.waitForFunction(()=>presenceTransport.active===1 && presenceTransport.requests.at(-1)?.visible===true);
 await page.evaluate(()=>app.destroy());
 assert.equal(await page.evaluate(()=>presenceTransport.requests.at(-1).visible),false);
 await page.clock.fastForward(10000);assert.equal(await page.evaluate(()=>presenceTransport.active),0);
 const count=await page.evaluate(()=>presenceTransport.requests.length);await page.clock.fastForward(60000);await page.evaluate(()=>dispatchEvent(new Event('focus')));assert.equal(await page.evaluate(()=>presenceTransport.requests.length),count);
 assert.equal(await page.evaluate(()=>presenceTransport.max),1);
}));
test('effective notification status requires browser permission and subscription without load prompts',{timeout:30000},()=>fixture(async({page,calls})=>{
 await device(page);
 for(const value of [{permission:'denied',subscribed:true},{permission:'granted',subscribed:false}]){
  await page.evaluate(value=>Object.assign(fixturePush,value),value);await settings(page);await checkMaster(page,false);
  assert.equal(await page.getByRole('checkbox').count(),0);
  assert.equal(await page.evaluate(()=>fixturePush.prompts),0);
 }
 await page.getByRole('switch',{name:'Notifications on this device',exact:true}).click();
 await page.getByText('Notifications enabled.',{exact:true}).waitFor();await checkMaster(page,true);
 assert.ok(calls.some(c=>c.p==='/push/subscriptions' && c.method==='POST'));
}));
async function presenceResponse(page,expected,action){
 const response=page.waitForResponse(response=>{
  const request=response.request();
  if(!response.url().endsWith('/push/presence') || request.method()!=='POST')return false;
  const body=request.postDataJSON();return Object.entries(expected).every(([key,value])=>body[key]===value);
 },{timeout:2500});
 await Promise.all([response,action()]);
}
async function device(page){
 await page.evaluate(()=>{
  if(window.fixturePush)return;
  window.fixturePush={permission:'granted',subscribed:true,prompts:0};
  Object.defineProperty(Notification,'permission',{configurable:true,get:()=>fixturePush.permission});
  Notification.requestPermission=async()=>{fixturePush.prompts++;return fixturePush.permission;};
  const subscription={endpoint:'https://push.fixture.test/synthetic',toJSON(){return {endpoint:this.endpoint,keys:{p256dh:'fixture',auth:'fixture'}};},async unsubscribe(){fixturePush.subscribed=false;return true;}};
  Object.defineProperty(navigator.serviceWorker,'ready',{configurable:true,value:Promise.resolve({pushManager:{async getSubscription(){return fixturePush.subscribed?subscription:null;},async subscribe(){fixturePush.subscribed=true;return subscription;}}})});
 });
}
// An expired request can only be asked for again. Any other control on it is a fault.
const decisions=card=>card.getByRole('button').filter({hasNotText:/^Ask again$/});
// A chat on a phone has no bottom tabs, so it is left with Back.
const toSessions=async page=>{const back=page.getByRole('button',{name:'Back to chats',exact:true});if(await back.isVisible())await back.click();else await page.getByRole('button',{name:'Sessions',exact:true}).click();};
const settings=async page=>{await device(page);const back=page.getByRole('button',{name:'Back to chats',exact:true});const open=page.getByRole('button',{name:'Settings',exact:true});if(await back.isVisible())await back.click();else if(!await open.isVisible())await page.getByRole('button',{name:'Sessions',exact:true}).click();await open.click();const row=page.locator('[data-section=notifications]');await row.waitFor();if(!await row.evaluate(node=>node.open))await row.locator(':scope > summary').click();};
const saveChoices=page=>page.getByRole('button',{name:'Save notification preferences',exact:true}).click();
const checkMaster=async(page,value)=>{const control=page.getByRole('switch',{name:'Notifications on this device',exact:true});await page.waitForFunction(()=>{const n=document.querySelector('[role=switch]');return n && !n.disabled;});assert.equal(await control.getAttribute('aria-checked'),String(value));return control;};
const check=async(page,name,value)=>{const box=page.getByRole('checkbox',{name,exact:true});await box.waitFor();assert.equal(await box.isChecked(),value);return box;};
test('device preferences expose independent explicitly saved controls without permission prompts',{timeout:30000},()=>fixture(async({page,calls,control})=>{
 await settings(page);await checkMaster(page,true);
 const labels={completion:'Request completions',approval:'Approvals',attention:'Action needed or failures',scheduled:'Scheduled updates',operational:'Serious server alerts'};
 for(const [key,label] of Object.entries(labels)){
  await (await check(page,label,true)).uncheck();await saveChoices(page);
  await page.getByText('Notification preferences saved.',{exact:true}).waitFor();
  assert.equal(control.preferences.categories[key],false);assert.equal(control.preferences.enabled,true);
 }
 await (await check(page,'Hide notification details',false)).check();await saveChoices(page);
 await page.getByText('Notification preferences saved.',{exact:true}).waitFor();
 assert.match(await page.locator('.push-preferences').innerText(),/Inbox.*WhatsApp.*unchanged/i);
 assert.match(await page.locator('.push-preferences').innerText(),/lock screen/i);
 await (await checkMaster(page,true)).click();await page.getByText('Notifications disabled.',{exact:true}).waitFor();
 assert.deepEqual(control.preferences,{revision:7,enabled:false,categories:Object.fromEntries(Object.keys(labels).map(k=>[k,false])),hide_details:true});
 assert.equal(await page.evaluate(()=>fixturePush.prompts),0);
 assert.ok(calls.filter(c=>c.method==='PUT').every(c=>c.csrf==='fixture-csrf' && Object.keys(c.body.categories).length===5));
 // Settings confirms the existing registration once before it claims delivery; preference saves never repeat it.
 assert.deepEqual(calls.filter(c=>c.p==='/push/subscriptions').map(c=>c.method),['POST']);
 assert.ok(calls.every(c=>c.p!=='/push/test'));
 assert.equal(await page.getByRole('switch').count(),1);assert.equal(await page.getByRole('checkbox').count(),0);
 assert.equal(await page.getByRole('button',{name:'Send test notification',exact:true}).isDisabled(),true);
}));
