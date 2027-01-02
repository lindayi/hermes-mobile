// Phone-width checks for sending, jumping and folding. Synthetic server only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {generatedAssets} from './generated-assets.mjs';
const {chromium}=createRequire('/usr/local/lib/hermes-agent/package.json')('playwright');
const types={html:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',svg:'image/svg+xml',png:'image/png',webmanifest:'application/manifest+json'};
const history=Array.from({length:14},(_,i)=>({id:i+1,role:i%2?'assistant':'user',content:`Earlier message ${i}\nsecond line\nthird line`,timestamp:100+i}));

async function phone(t,{snapshot,approvals=[],reducedMotion='no-preference'}={}) {
  const temporary=await mkdtemp(join(tmpdir(),'hmuse-')),state={snapshot:snapshot || {items:history,offset:0,total:14,run:null},approvals,posts:[],events:null,reply:null};let id=0,browser;
  const assets=generatedAssets(temporary);
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture'),json=(value,status=200)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
    if(url.pathname.startsWith('/hermes/app-api/')){
      const path=url.pathname.slice('/hermes/app-api'.length);
      if(path==='/auth/me')return json({user:{id:'owner',status:'ready'},csrf_token:'fixture'});
      if(path==='/sessions')return json({items:[{id:'s',title:'Usability chat'}],total:1});
      if(path==='/sessions/s/messages')return json(state.snapshot);
      if(path==='/approvals')return json({items:state.approvals,complete:true});
      if(path.startsWith('/approvals/'))return json(state.approvals.find(item=>path.endsWith('/'+item.id)) || {},state.approvals.length?200:404);
      if(path==='/runs' && req.method==='POST'){let body='';for await(const chunk of req)body+=chunk;state.posts.push(JSON.parse(body));state.reply=(value,status)=>json(value,status);return;}
      if(path.endsWith('/events')){state.events=res;res.writeHead(200,{'Content-Type':'text/event-stream'}).write(': connected\n\n');return;}
      return json({items:[]});
    }
    try{const relative=url.pathname==='/hermes/'?'index.html':url.pathname.slice('/hermes/'.length);assert.ok(!relative.includes('..'));
      const body=await readFile(join(assets,relative));res.writeHead(200,{'Content-Type':types[relative.split('.').pop()] || 'application/octet-stream'}).end(body);}
    catch{res.writeHead(404).end();}
  });
  t.after(async()=>{await browser?.close();server.closeAllConnections();server.close();await rm(temporary,{recursive:true,force:true});});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  browser=await chromium.launch({executablePath:process.env.HERMES_BROWSER || '/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage'],env:{...process.env,TMPDIR:temporary}});
  const page=await browser.newPage({viewport:{width:390,height:780},reducedMotion}),errors=[];page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(8000);
  await page.goto(`http://127.0.0.1:${server.address().port}/hermes/`);
  await page.getByRole('button',{name:/Usability chat/}).click();await page.locator('.messages').waitFor();
  const until=async check=>{for(let i=0;i<200 && !check();i++)await page.waitForTimeout(20);assert.ok(check(),String(check));};
  if(state.snapshot.run)await until(()=>state.events);
  return {page,state,errors,until,box:page.getByRole('textbox',{name:'Message Hermes',exact:true}),
    async emit(name,data){await until(()=>state.events);state.events.write(`id: ${++id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`);},
    scroll:()=>page.locator('.messages').evaluate(node=>({top:node.scrollTop,left:node.scrollHeight-node.scrollTop-node.clientHeight})),
    // A reader's own scroll, not a programmatic jump.
    async wheel(by){const box=await page.locator('.messages').boundingBox();await page.mouse.move(box.x+box.width/2,box.y+40);await page.mouse.wheel(0,by);await page.waitForTimeout(150);},
    proof:name=>process.env.HERMES_PROOF_DIR?page.screenshot({path:join(process.env.HERMES_PROOF_DIR,name)}):null};
}

test('a sent message is on screen before the reply, and the reply does not move a reader who left',{timeout:60000},async t=>{
  const {page,state,errors,until,box,scroll,wheel,proof}=await phone(t);
  await box.fill('Hello there');await page.getByRole('button',{name:'Send message'}).click();
  const sent=page.locator('.user-message',{hasText:'Hello there'});await sent.waitFor();
  await until(()=>state.reply);
  assert.equal(await box.inputValue(),'');assert.equal((await scroll()).left<=1,true,'sending shows the new message');
  assert.equal(await sent.evaluate(node=>{const a=node.getBoundingClientRect(),b=node.closest('.messages').getBoundingClientRect();return a.top>=b.top && a.bottom<=b.bottom+1;}),true);
  await proof('sending.png');
  await box.fill('Next thought');await wheel(-600);const before=await scroll();assert.ok(before.left>300);
  state.reply({id:'r',session_id:'s',status:'running',input:'Hello there',idempotency_key:state.posts[0].idempotency_key,created_at:200});
  await page.locator('.live-message').waitFor({state:'attached'});await page.waitForTimeout(100);
  assert.equal((await scroll()).top,before.top,'the reader stays');assert.equal(await sent.count(),1);assert.equal(await page.locator('.send-state').count(),0);
  assert.equal(await box.inputValue(),'Next thought');assert.deepEqual(errors,[]);
});

test('an uncertain message says so and offers a reachable retry',{timeout:60000},async t=>{
  const {page,state,errors,until,box,proof}=await phone(t);
  await box.fill('Did this arrive?');await page.getByRole('button',{name:'Send message'}).click();await until(()=>state.reply);
  state.reply({detail:'Synthetic timeout'},504);
  const retry=page.getByRole('button',{name:'Retry this message'});await retry.waitFor();
  const size=await retry.boundingBox();assert.ok(size.width>=44 && size.height>=44);
  await page.getByText('Not confirmed. This message may already have been sent.').waitFor();await page.waitForTimeout(100);await proof('uncertain.png');
  assert.equal(await retry.evaluate(node=>node.getBoundingClientRect().bottom<=node.closest('.messages').getBoundingClientRect().bottom+1),true,'the status lines do not cover the retry');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  state.reply=null;await retry.click();await until(()=>state.reply);assert.deepEqual(state.posts[1],state.posts[0]);
  state.reply({id:'r',session_id:'s',status:'completed',input:'Did this arrive?',output:'Yes.',created_at:200,updated_at:201});
  await page.locator('.live-message .message-body',{hasText:'Yes.'}).waitFor();
  assert.equal(await page.locator('.user-message',{hasText:'Did this arrive?'}).count(),1);assert.equal(await box.inputValue(),'');assert.deepEqual(errors,[]);
});

for(const reducedMotion of ['no-preference','reduce'])test(`the jump button floats above the composer and goes to the latest message (motion: ${reducedMotion})`,{timeout:60000},async t=>{
  const run={id:'r',session_id:'s',status:'running',input:'Go',created_at:200};
  const {page,errors,emit,scroll,wheel,proof}=await phone(t,{snapshot:{items:history,offset:0,total:14,run},reducedMotion});
  const jump=page.locator('.jump-latest'),layout=()=>page.evaluate(()=>['.messages','.composer'].map(selector=>{const box=document.querySelector(selector)?.getBoundingClientRect();return box && [box.top,box.height];}));
  await page.locator('.live-message').waitFor({state:'attached'});assert.equal(await jump.isVisible(),false);
  const before=await layout();await wheel(-900);await jump.waitFor();assert.deepEqual(await layout(),before,'nothing shifts');
  await emit('commentary',{id:'a',text:'A new step',observed_at:201});await emit('delta',{text:'A new answer',observed_at:202});
  const named=page.getByRole('button',{name:'Jump to latest, 2 new messages'});await named.waitFor();
  const at=await scroll(),box=await named.boundingBox(),composer=await page.locator('.composer').boundingBox();
  assert.ok(box.height>=44 && box.width>=44 && box.x>=0 && box.x+box.width<=390);assert.ok(box.y+box.height<=composer.y,'the composer stays clear');
  await proof('jump.png');
  await emit('delta',{text:' that keeps growing. '.repeat(40),observed_at:203});await page.waitForTimeout(100);assert.equal((await scroll()).top,at.top,'new text does not move the reader');
  await named.click();await jump.waitFor({state:'hidden'});assert.ok((await scroll()).left<=1);
  await emit('delta',{text:' And still follows. '.repeat(40),observed_at:204});await page.waitForTimeout(100);assert.ok((await scroll()).left<=1,'the reader follows again');
  assert.deepEqual(errors,[]);
});

test('a pending approval off screen is named by the button, which goes to its decision',{timeout:60000},async t=>{
  const run={id:'r',session_id:'s',status:'running',input:'Go',created_at:200};
  const approval={id:'a',run_id:'r',request_id:'native-a',session_id:'s',run_session_id:'s',status:'pending',title:'Run a command',command:'echo fixture',target:'fixture',expires_at:4000000000,executable:true,choices:['once','deny']};
  const {page,state,errors,emit,wheel,proof}=await phone(t,{snapshot:{items:history,offset:0,total:14,run}});
  await page.locator('.live-message').waitFor({state:'attached'});await wheel(-900);state.approvals=[approval];await emit('approval',approval);
  const jump=page.getByRole('button',{name:'Approval needed'});await jump.waitFor();await page.waitForTimeout(100);await proof('approval-needed.png');
  await jump.click();const approve=page.locator('.approval-card button.primary');
  const clear=await approve.evaluate(node=>{const box=node.getBoundingClientRect();return node.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));});
  assert.equal(clear,true,'the decision is on screen and not covered');assert.equal(await jump.count(),0);
  // It also names a decision above a reader who is at the bottom.
  await emit('delta',{text:'Meanwhile. '.repeat(600),observed_at:210});await wheel(9000);await jump.waitFor();assert.equal(await jump.getAttribute('data-kind'),'approval');
  await jump.click();assert.equal(await approve.evaluate(node=>{const box=node.getBoundingClientRect();return node.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));}),true);
  // With the card on screen the button is only about the latest message again.
  state.approvals=[];await wheel(-900);await emit('done',{status:'completed',output:'Done.',updated_at:300});await page.waitForTimeout(300);
  assert.match(await page.locator('.jump-latest').getAttribute('aria-label'),/^Jump to latest/);assert.deepEqual(errors,[]);
});

test('the jump button stays above the composer with the on-screen keyboard open',{timeout:60000},async t=>{
  const {page,errors,box,scroll,wheel,proof}=await phone(t);
  await box.click();await page.setViewportSize({width:390,height:430});await page.waitForFunction(()=>document.documentElement.dataset.keyboard==='open' || document.querySelector('[data-keyboard=open]'));
  await wheel(-900);const jump=page.locator('.jump-latest');await jump.waitFor();
  const button=await jump.boundingBox(),composer=await page.locator('.composer').boundingBox();
  assert.ok(button.y+button.height<=composer.y && button.y>=0);await proof('jump-keyboard.png');
  await jump.click();assert.ok((await scroll()).left<=1);assert.equal(await box.evaluate(node=>document.activeElement===node),true,'the keyboard stays open');
  assert.equal(await page.locator('[data-keyboard=open]').count(),1);assert.deepEqual(errors,[]);
});

const live={id:'r',session_id:'s',status:'running',input:'Go',created_at:200};
const steps=async(emit,count=6)=>{for(let i=0;i<count;i++){await emit('commentary',{id:`c${i}`,text:`Progress note ${i}. `.repeat(12),observed_at:201+i*2});await emit('tool',{tool:'terminal',tool_call_id:String(i),status:'completed',observed_at:202+i*2});}};
const topOf=node=>node.getBoundingClientRect().top;

test('a finished turn folds into one line that opens, stays reachable and closes in place',{timeout:60000},async t=>{
  const {page,errors,emit,scroll,wheel,proof}=await phone(t,{snapshot:{items:history,offset:0,total:14,run:live}});
  await page.locator('.live-message').waitFor({state:'attached'});await steps(emit);await emit('delta',{text:'The answer',observed_at:260});
  assert.equal(await page.locator('.turn-fold').count(),0,'a running turn is open');
  await emit('done',{status:'completed',output:'The **answer** is ready.',updated_at:263});
  const line=page.getByRole('button',{name:/^Worked for 1m 3s/});await line.waitFor();await page.waitForTimeout(100);
  assert.equal(await line.getAttribute('aria-expanded'),'false');assert.ok((await line.boundingBox()).height>=44);
  assert.equal(await page.locator('.live-message .activity-summary:visible,.live-message .tool-activity:visible,.run-line:visible').count(),0);
  const order=await page.evaluate(()=>['.turn-fold button','.live-message .message-body'].map(selector=>document.querySelector(selector).getBoundingClientRect().top));
  assert.ok(order[0]<order[1]);assert.ok((await scroll()).left<=1,'a reader at the bottom sees the answer');await proof('fold.png');
  const before=await line.evaluate(topOf);await line.click();assert.equal(await line.getAttribute('aria-expanded'),'true');
  assert.equal(Math.round(await line.evaluate(topOf)),Math.round(before),'the line stays under the finger');const each=page.locator('.turn-kinds button');await each.click();assert.equal(await page.locator('.live-message .activity-summary:visible').count(),6);
  await proof('fold-open.png');await wheel(700);
  const view=await page.locator('.messages').evaluate(topOf);assert.ok(Math.abs(await line.evaluate(topOf)-view)<=1,'the open line stays reachable among its steps');
  assert.equal(await line.evaluate(node=>{const box=node.getBoundingClientRect();return node.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));}),true);assert.equal(await page.locator('.jump-latest').getAttribute('aria-label'),'Jump to latest','opened steps are not new messages');await proof('fold-stuck.png');
  await line.click();assert.equal(await line.getAttribute('aria-expanded'),'false');assert.ok(await line.evaluate(node=>{const a=node.getBoundingClientRect(),b=node.closest('.messages').getBoundingClientRect();return a.top>=b.top-1 && a.bottom<=b.bottom+1;}));
  await line.focus();await page.keyboard.press('Enter');assert.equal(await line.getAttribute('aria-expanded'),'true','a keyboard opens it too');
  assert.equal(await page.evaluate(()=>document.querySelector('.messages').scrollWidth>document.querySelector('.messages').clientWidth),false);assert.deepEqual(errors,[]);
});

test('finishing never folds steps under a reader or moves one who is elsewhere',{timeout:60000},async t=>{
  for(const place of ['steps','above']){
    const {page,errors,emit,wheel}=await phone(t,{snapshot:{items:history,offset:0,total:14,run:live}});
    await page.locator('.live-message').waitFor({state:'attached'});await steps(emit);await page.waitForTimeout(100);
    await wheel(place==='steps'?-150:-3000);
    // Which earlier message is in view depends on how tall the ones around it are.
    const seen=await page.locator('.user-message').evaluateAll(nodes=>nodes.findIndex(node=>{const a=node.getBoundingClientRect(),b=node.closest('.messages').getBoundingClientRect();return a.top>=b.top && a.bottom<=b.bottom;}));
    const watched=place==='steps'?page.locator('.live-message .activity-summary').last():page.locator('.user-message').nth(seen);
    if(place==='above')assert.ok(seen>=0,'an earlier message is in view');
    assert.equal(await watched.evaluate(node=>{const a=node.getBoundingClientRect(),b=node.closest('.messages').getBoundingClientRect();return a.bottom>b.top && a.top<b.bottom;}),true,'the reader is looking here');
    const before=await watched.evaluate(topOf);await emit('done',{status:'completed',output:'Done. '.repeat(200),updated_at:263});
    const line=page.locator('.turn-fold button');await line.waitFor({state:'attached'});await page.waitForTimeout(100);
    assert.equal(await line.getAttribute('aria-expanded'),String(place==='steps'),place);assert.ok(Math.abs(await watched.evaluate(topOf)-before)<=1,`${place}: the reader stays`);
    assert.deepEqual(errors,[]);await page.close();
  }
});

test('a reader at the last steps keeps their line when earlier ones open above it, or a new one arrives',{timeout:60000},async t=>{
  for(const change of ['finish','new step','finish near the end']){
    const {page,errors,emit,wheel}=await phone(t,{snapshot:{items:history,offset:0,total:14,run:live}});
    await page.locator('.live-message').waitFor({state:'attached'});
    for(let i=0;i<12;i++)await emit('tool',{tool:'terminal',tool_call_id:String(i),status:'completed',summary:`terminal: job ${i}`,observed_at:201+i});
    await emit('delta',{text:'Words that stream. '.repeat(60),observed_at:230});await page.waitForTimeout(100);await wheel(-150);
    const watched=page.locator('.live-message .tool-preview').nth(11),seen=()=>watched.evaluate(node=>{const a=node.getBoundingClientRect(),b=node.closest('.messages').getBoundingClientRect();return a.bottom>b.top && a.top<b.bottom;});
    if(!await seen()){await watched.evaluate(node=>{const view=node.closest('.messages');view.scrollTop+=node.getBoundingClientRect().top-view.getBoundingClientRect().top-120;});await page.waitForTimeout(100);}
    assert.equal(await seen(),true,'the reader is looking here');
    if(change==='finish near the end'){await page.locator('.messages').evaluate(node=>{node.scrollTop=node.scrollHeight-node.clientHeight-125;});await page.waitForTimeout(100);}
    const before=await watched.evaluate(topOf);
    if(change!=='new step'){await emit('done',{status:'completed',output:'Done. '.repeat(300),updated_at:263});await page.locator('.turn-fold button').waitFor({state:'attached'});}
    else await emit('tool',{tool:'terminal',tool_call_id:'next',status:'running',summary:'terminal: next job',observed_at:240});
    await page.waitForTimeout(100);assert.ok(Math.abs(await watched.evaluate(topOf)-before)<=1,`${change}: moved ${await watched.evaluate(topOf)-before}`);
    assert.deepEqual(errors,[]);await page.close();
  }
});

test('a step or note that the reader looks at or selected is not put behind the earlier steps',{timeout:60000},async t=>{
  for(const what of ['step','note','selected step']){
    const {page,errors,emit}=await phone(t,{snapshot:{items:history,offset:0,total:14,run:live}});
    const job=i=>emit('tool',{tool:'terminal',tool_call_id:String(i),status:'completed',summary:`terminal: job ${i}`,observed_at:210+i}),shown=()=>page.locator('.live-message .tool-preview:visible').count();
    await page.locator('.live-message').waitFor({state:'attached'});for(let i=0;i<4;i++)await job(i);await emit('commentary',{id:'first',text:'The first note.',observed_at:216});for(let i=7;i<10;i++)await job(i);
    await emit('delta',{text:'Words that stream. '.repeat(150),observed_at:230});await page.waitForTimeout(100);assert.equal(await shown(),3);
    const watched=what==='note'?page.locator('.live-message .activity-summary').first():page.locator('.live-message .tool-preview').nth(4);
    await watched.evaluate((node,select)=>{const view=node.closest('.messages');view.scrollTop+=node.getBoundingClientRect().top-view.getBoundingClientRect().top-120;if(select)getSelection().selectAllChildren(node);},what==='selected step');await page.waitForTimeout(100);
    const before=await watched.evaluate(topOf);assert.equal(await watched.isVisible(),true);
    await emit('commentary',{id:'second',text:'The second note.',observed_at:240});for(let i=20;i<24;i++)await job(i);await page.waitForTimeout(100);
    assert.equal(await watched.isVisible(),true,`${what} stays`);assert.ok(Math.abs(await watched.evaluate(topOf)-before)<=1,`${what} moved ${await watched.evaluate(topOf)-before}`);
    if(what==='selected step')assert.match(await page.evaluate(()=>getSelection().toString()),/job 7/);
    await page.evaluate(()=>{getSelection().removeAllRanges();const view=document.querySelector('.messages');view.scrollTop=view.scrollHeight;});await page.waitForTimeout(100);await job(30);await page.waitForTimeout(100);
    assert.equal(await shown(),3,'back at the end, only the last steps show');assert.deepEqual(errors,[]);await page.close();
  }
});

test('a hidden note always has a line that opens it, and a late completion behind that line moves nothing',{timeout:60000},async t=>{
  const at=(page,node,offset=0)=>node.evaluate((node,offset)=>{const view=node.closest('.messages');view.scrollTop+=node.getBoundingClientRect().top-view.getBoundingClientRect().top+offset;},offset).then(()=>page.waitForTimeout(100));
  for(const what of ['note','completion']){
    const {page,errors,emit}=await phone(t,{snapshot:{items:history,offset:0,total:14,run:live}});
    const job=(i,status='completed')=>emit('tool',{tool:'terminal',tool_call_id:String(i),status,summary:`terminal: job ${i}`,observed_at:210+i}),note=(id,text)=>emit('commentary',{id,text,observed_at:240});
    await page.locator('.live-message').waitFor({state:'attached'});
    if(what==='note'){
      await note('first','The first note.');for(let i=0;i<3;i++)await job(i);await note('second','The second note.');
      await emit('delta',{text:'Words that stream. '.repeat(150),observed_at:230});await page.waitForTimeout(100);
      await at(page,page.locator('.live-message .tool-preview').first());await job(3);await page.waitForTimeout(100);
      const hidden=await page.locator('.live-message .activity-summary').evaluateAll(nodes=>nodes.filter(node=>!node.getClientRects().length).length),line=page.locator('.live-message .steps-earlier:visible');
      if(hidden){assert.equal(await line.count(),1,`${hidden} hidden notes need a line`);await line.click();}
      assert.equal(await page.getByText('The first note.').isVisible(),true);
    }else{
      await job(0,'running');for(let i=1;i<8;i++)await job(i);await emit('delta',{text:'Words that stream. '.repeat(150),observed_at:230});await page.waitForTimeout(100);
      const first=page.locator('.live-message .tool-preview').first(),watched=page.locator('.live-message .tool-preview').nth(6);assert.equal(await first.isVisible(),false);
      await at(page,watched,-120);const before=await watched.evaluate(topOf);await job(0);await page.waitForTimeout(100);
      assert.equal(await first.isVisible(),false,'it stays behind the line');assert.ok(Math.abs(await watched.evaluate(topOf)-before)<=1,`moved ${await watched.evaluate(topOf)-before}`);
    }
    assert.deepEqual(errors,[]);await page.close();
  }
});

test('a reader already in the answer keeps their line when the steps above fold',{timeout:60000},async t=>{
  const {page,errors,emit,wheel}=await phone(t,{snapshot:{items:history,offset:0,total:14,run:live}});
  await page.locator('.live-message').waitFor({state:'attached'});await steps(emit,3);const text=Array.from({length:60},(_,i)=>`Line ${i} of the answer.`).join('\n\n');
  await emit('delta',{text,observed_at:250});await page.waitForTimeout(100);await wheel(-500);
  const output=page.locator('.live-message .message-body');assert.ok(await output.evaluate(node=>node.getBoundingClientRect().top<node.closest('.messages').getBoundingClientRect().top),'the steps are above the view');
  await emit('done',{status:'completed',output:text,updated_at:263});const line=page.locator('.turn-fold button');await line.waitFor({state:'attached'});await page.waitForTimeout(100);
  assert.equal(await line.getAttribute('aria-expanded'),'false');
  assert.ok(await output.evaluate(node=>{const a=node.getBoundingClientRect(),b=node.closest('.messages').getBoundingClientRect();return a.top<b.top && a.bottom>b.top+100;}),'still inside the answer');assert.deepEqual(errors,[]);
});
