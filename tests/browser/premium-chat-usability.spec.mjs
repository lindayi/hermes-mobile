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
