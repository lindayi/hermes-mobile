// Phone-width checks of the queue list in a real browser. Synthetic server only.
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
const run={id:'r',session_id:'s',status:'running',input:'Go',created_at:200};
const long='A longer queued message that cannot fit on one line of a phone and is cut with an ellipsis';

async function phone(t,{status='running',steering=true,items=[],paused=null,run:active=true,models=false}={}) {
  const temporary=await mkdtemp(join(tmpdir(),'hmqueue-')),state={items,paused,revision:items.length?5:0,number:items.length,sent:null,calls:[],events:null,run:active?{...run,status}:null,history};let browser,id=0;
  const assets=generatedAssets(temporary);
  const view=extra=>({items:state.items,paused:state.paused,waiting:null,sent:state.sent,revision:state.revision,limit:20,...extra});
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture'),json=(value,code=200)=>res.writeHead(code,{'Content-Type':'application/json'}).end(JSON.stringify(value));
    if(url.pathname.startsWith('/hermes/app-api/')){
      const path=url.pathname.slice('/hermes/app-api'.length);let body='';for await(const chunk of req)body+=chunk;body=body?JSON.parse(body):null;
      if(req.method!=='GET' && path.includes('/queue'))state.calls.push([req.method,path,body]);
      if(path==='/auth/me')return json({user:{id:'owner',status:'ready'},csrf_token:'fixture'});
      if(path==='/sessions')return json({items:[{id:'s',title:'Queue chat'}],total:1});
      if(path==='/sessions/s/messages')return json({items:state.history,offset:0,total:state.history.length,run:state.run,last_run:null});
      if(path==='/sessions/s/telemetry')return json({model:'synthetic-model',provider:'maker',context:{used_tokens:1200,limit_tokens:200000,source:'last_request'}});
      if(models && path.endsWith('/model-options'))return json({available:true,default:{model:'default',provider:'maker'},models:['default','A model with a long name'].map(name=>({id:name,provider:'maker',label:name,reasoning_efforts:['low','high']}))});
      if(path.endsWith('/controls'))return json({steering,attempts:[]});
      if(path.endsWith('/events')){state.events=res;res.writeHead(200,{'Content-Type':'text/event-stream'}).write(': connected\n\n');return;}
      if(path.startsWith('/sessions/s/queue')){
        const [item,action]=path.slice('/sessions/s/queue'.length).split('/').filter(Boolean),found=state.items.find(value=>value.id===item);
        if(req.method==='GET')return json(view());
        state.revision++;
        if(!item)state.items=[...state.items,{id:`q${++state.number}`,input:body.input,selection:body.selection || null,idempotency_key:body.idempotency_key,revision:1,state:'queued',created_at:1}];
        else if(item==='resume')state.paused=null;
        else if(req.method==='DELETE')state.items=state.items.filter(value=>value!==found);
        else if(action==='next'){state.items=[found,...state.items.filter(value=>value!==found)];return json(view({notice:'This message is now first. It starts when the current run finishes.'}));}
        else{found.input=body.input;found.revision++;}
        return json(view(),req.method==='POST' && !item?201:200);
      }
      return json({items:[]});
    }
    try{const relative=url.pathname==='/hermes/'?'index.html':url.pathname.slice('/hermes/'.length);assert.ok(!relative.includes('..'));
      const file=await readFile(join(assets,relative));res.writeHead(200,{'Content-Type':types[relative.split('.').pop()] || 'application/octet-stream'}).end(file);}
    catch{res.writeHead(404).end();}
  });
  t.after(async()=>{await browser?.close();server.closeAllConnections();server.close();await rm(temporary,{recursive:true,force:true});});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  browser=await chromium.launch({executablePath:process.env.HERMES_BROWSER || '/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage'],env:{...process.env,TMPDIR:temporary}});
  const page=await browser.newPage({viewport:{width:390,height:780}}),errors=[];page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(8000);
  await page.goto(`http://127.0.0.1:${server.address().port}/hermes/`);
  await page.getByRole('button',{name:/Queue chat/}).click();await page.locator('.messages').waitFor();
  if(state.run)await page.locator('.live-message').waitFor({state:'attached'});
  return {page,state,errors,box:page.getByRole('textbox',{name:'Message Hermes',exact:true}),named:name=>page.getByRole('button',{name,exact:true}),
    async emit(name,data){for(let i=0;i<200 && !state.events;i++)await page.waitForTimeout(20);state.events.write(`id: ${++id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`);},
    // During a run Send asks how to send.
    async choose(name){await page.getByRole('button',{name:'Choose how to send',exact:true}).click();const choice=page.getByRole('group',{name:'How to send'}).getByRole('button',{name,exact:true});await choice.waitFor();return choice;},
    async keyboard(){await page.setViewportSize({width:390,height:430});await page.waitForFunction(()=>document.querySelector('[data-keyboard=open]') || document.documentElement.dataset.keyboard==='open');},
    rect:selector=>page.locator(selector).evaluate(node=>{const {x,y,width,height}=node.getBoundingClientRect();return [x,y,width,height].map(Math.round);}),
    left:()=>page.locator('.messages').evaluate(node=>node.scrollHeight-node.scrollTop-node.clientHeight),
    // Every button is big enough, inside the screen, and is what a finger there would hit.
    reachable:locator=>locator.evaluate(node=>{const box=node.getBoundingClientRect();return box.width>=44 && box.height>=44 && box.x>=0 && box.right<=innerWidth && box.y>=0 && box.bottom<=innerHeight && node.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));}),
    proof:name=>process.env.HERMES_PROOF_DIR?page.screenshot({path:join(process.env.HERMES_PROOF_DIR,name)}):null};
}
const queued=count=>Array.from({length:count},(_,i)=>({id:`q${i+1}`,input:i?`Queued message ${i+1}`:long,selection:i===1?{model:'synthetic-fast',provider:'maker',reasoning_effort:'low'}:null,idempotency_key:`k${i}`,revision:1,state:'queued',created_at:1}));
const fixed=['.composer','.composer-bottom','.composer-bottom .send','.composer textarea'];

test('Send asks how to send without moving anything, and the list opens above a composer that stays put',{timeout:60000},async t=>{
  const {page,state,errors,box,named,rect,left,reachable,choose,proof}=await phone(t);await named('Choose how to send').waitFor();
  const layout=async()=>Object.fromEntries(await Promise.all(fixed.map(async selector=>[selector,await rect(selector)])));
  await box.click();await box.fill('A');await box.fill('');const before=await layout();await box.fill('And then write the summary');
  assert.equal(await reachable(named('Choose how to send')),true);assert.equal(await reachable(named('Stop run')),true);
  const queue=await choose('Queue');assert.equal(await reachable(queue),true);assert.equal(await reachable(named('Guide')),true);assert.deepEqual(await layout(),before,'nothing shifts');
  assert.equal(await box.evaluate(node=>document.activeElement===node),true,'the keyboard stays open');assert.equal(state.calls.length,0);
  await proof('send-choices.png');await queue.click();
  const panel=page.locator('.message-queue');await panel.getByText('And then write the summary').waitFor();assert.equal(await page.locator('.send-choices').isVisible(),false);
  assert.deepEqual(await layout(),before,'the composer stays where it was');assert.equal(await box.inputValue(),'');assert.ok(await left()<=1,'a reader at the bottom stays there');
  const [,top,,height]=await rect('.message-queue');assert.ok(top+height<=before['.composer'][1]);
  for(const name of ['Edit queued message 1','Remove queued message 1'])assert.equal(await reachable(named(name)),true,name);assert.equal(await named('Move to top, queued message 1').count(),0);
  await proof('queue-one.png');assert.equal(state.calls.length,1);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);assert.deepEqual(errors,[]);
});

for(const width of [320,390])test(`the model, the effort, Send and its choices fit at ${width} px`,{timeout:60000},async t=>{
  const {page,errors,box,named,rect,reachable,choose,proof}=await phone(t,{models:true,items:queued(2)});await page.setViewportSize({width,height:780});
  await page.getByRole('combobox',{name:'Model'}).waitFor();await box.click();await page.getByRole('combobox',{name:'Model'}).selectOption({index:1});await box.fill('Next');
  const [,,,height]=await rect('.composer-bottom .send'),bar=await rect('.composer-bottom');assert.equal(bar[3],height,'one line');
  const places=await page.locator('.composer-bottom').evaluate(node=>[...node.querySelectorAll('button,select')].filter(item=>item.getClientRects().length).map(item=>{const {left,right}=item.getBoundingClientRect();return {left,right};}).sort((a,b)=>a.left-b.left));
  assert.ok(places.length>=3);places.forEach((place,i)=>{assert.ok(place.left>=0 && place.right<=width);if(i)assert.ok(place.left>=places[i-1].right-1,'no overlap');});
  assert.equal(await reachable(named('Move to top, queued message 2')),true);
  const queue=await choose('Queue');for(const choice of [queue,named('Guide'),named('Choose how to send')])assert.equal(await reachable(choice),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await proof(`send-choices-${width}.png`);assert.deepEqual(errors,[]);
});

test('while an approval is waiting only Queue can be chosen, and Send stays put',{timeout:60000},async t=>{
  const {page,errors,box,named,rect,reachable,choose,proof}=await phone(t,{status:'waiting_for_approval'});
  await box.click();await box.fill('Next');const send=await rect('.composer-bottom .send'),queue=await choose('Queue');
  assert.equal(await reachable(queue),true);assert.equal(await named('Guide').isDisabled(),true);assert.match(await named('Guide').textContent(),/Answer the approval first/);
  // The reason must be readable, so only the name of the choice is dimmed.
  const look=await named('Guide').evaluate(node=>{const why=node.querySelector('span');return {opacity:getComputedStyle(node).opacity,weight:getComputedStyle(why).fontWeight,same:getComputedStyle(why).color===getComputedStyle(document.querySelector('.send-choices button span')).color};});
  assert.deepEqual(look,{opacity:'1',weight:'400',same:true});
  assert.deepEqual(await rect('.composer-bottom .send'),send);await proof('send-choices-approval.png');assert.deepEqual(errors,[]);
});

test('with a keyboard the choice opens on Queue, and Escape returns to Send without sending',{timeout:60000},async t=>{
  const {page,state,errors,box,named}=await phone(t);await box.fill('Next');await named('Choose how to send').focus();await page.keyboard.press('Enter');
  const label=()=>page.evaluate(()=>document.activeElement.getAttribute('aria-label'));assert.equal(await label(),'Queue');
  await page.keyboard.press('Escape');assert.equal(await label(),'Choose how to send');assert.equal(await page.locator('.send-choices').isVisible(),false);
  await page.keyboard.press('Enter');await page.keyboard.press('Enter');await page.locator('.queue-text',{hasText:'Next'}).waitFor();assert.equal(state.calls.length,1);assert.deepEqual(errors,[]);
});

test('an approval that arrives while Guide has the focus moves it to Queue, and Escape still returns to Send',{timeout:60000},async t=>{
  const {page,state,errors,box,named,emit}=await phone(t);await box.fill('Next');await named('Choose how to send').focus();await page.keyboard.press('Enter');await page.keyboard.press('Tab');
  const label=()=>page.evaluate(()=>document.activeElement.getAttribute('aria-label'));assert.equal(await label(),'Guide');
  await emit('approval',{id:'a'});await page.waitForFunction(()=>document.querySelector('.send').dataset.state==='waiting_for_approval');assert.equal(await label(),'Queue');
  await page.keyboard.press('Escape');assert.equal(await label(),'Choose how to send');assert.equal(state.calls.length,0);assert.deepEqual(errors,[]);
});

test('a full queue scrolls inside itself and a pause can be resumed',{timeout:60000},async t=>{
  const {page,state,errors,named,rect,reachable,proof}=await phone(t,{run:false,items:queued(20),paused:{code:'failed',reason:'Paused because the last run failed.',item_id:null}});
  await named('Resume queued messages').waitFor();const [,,,height]=await rect('.message-queue');assert.ok(height<=250,`the list is ${height}px high`);
  assert.ok((await rect('.messages'))[3]>=200,'the chat keeps most of the screen');
  const last=named('Remove queued message 20');await last.scrollIntoViewIfNeeded();assert.equal(await reachable(last),true);
  await page.locator('.queue-list').evaluate(node=>{node.scrollTop=0;});await proof('queue-paused.png');
  assert.equal(await reachable(named('Resume queued messages')),true);await named('Resume queued messages').click();await named('Resume queued messages').waitFor({state:'detached'});
  assert.deepEqual(state.calls.map(([method,path])=>`${method} ${path}`),['POST /sessions/s/queue/resume']);assert.deepEqual(errors,[]);
});

test('with the on-screen keyboard open the list leaves the composer and the chat usable',{timeout:60000},async t=>{
  const {page,state,errors,box,named,rect,reachable,keyboard,choose,proof}=await phone(t,{items:queued(3)});
  await named('Edit queued message 1').waitFor();await box.click();await keyboard();await box.fill('One more');
  const [,top,,height]=await rect('.message-queue'),[,composer,,tall]=await rect('.composer');
  assert.ok(top+height<=composer && composer+tall<=430,'no overlap and nothing below the keyboard edge');assert.ok((await rect('.messages'))[3]>=80);
  for(const name of ['Choose how to send','Edit queued message 1','Remove queued message 1'])assert.equal(await reachable(named(name)),true,name);
  await proof('queue-keyboard.png');
  const queue=await choose('Queue');for(const choice of [queue,named('Guide')])assert.equal(await reachable(choice),true);await proof('send-choices-keyboard.png');
  await queue.click();await page.locator('.queue-text',{hasText:'One more'}).waitFor({state:'attached'});
  const second=named('Move to top, queued message 2');await second.scrollIntoViewIfNeeded();assert.equal(await reachable(second),true);await second.click();await page.locator('.queue-head',{hasText:'now first'}).waitFor();
  assert.equal(await box.evaluate(node=>document.activeElement===node),true,'the keyboard stays open');assert.equal(await page.locator('[data-keyboard=open]').count(),1);
  assert.ok((await rect('.composer'))[1]+(await rect('.composer'))[3]<=430);await proof('queue-keyboard-note.png');
  await page.locator('.queue-list').evaluate(node=>{node.scrollTop=0;});await named('Edit queued message 1').click();const editor=page.getByRole('textbox',{name:'Queued message',exact:true});assert.equal(await editor.inputValue(),'Queued message 2');
  assert.equal(await reachable(named('Save')),true);assert.equal(await reachable(named('Cancel')),true);await proof('queue-edit.png');
  await editor.fill('Changed');await named('Save').click();await page.locator('.queue-text',{hasText:'Changed'}).waitFor();
  assert.equal(await page.locator('.queue-editor').count(),0);assert.equal(state.items[0].input,'Changed');assert.deepEqual(errors,[]);
});

test('with a keyboard the focus follows the message, then goes to its neighbour',{timeout:60000},async t=>{
  const {page,errors,named,box}=await phone(t,{items:queued(3)});await named('Edit queued message 1').waitFor();
  const focused=()=>page.evaluate(()=>document.activeElement.getAttribute('aria-label')),press=async(name,expected)=>{
    await named(name).focus();await page.keyboard.press('Enter');await page.waitForFunction(label=>document.activeElement?.getAttribute('aria-label')===label,expected);assert.equal(await focused(),expected);};
  await press('Move to top, queued message 3','Edit queued message 1');assert.match(await page.locator('.queue-list li').first().textContent(),/Queued message 3/);
  await press('Remove queued message 3','Remove queued message 2');await press('Remove queued message 1','Remove queued message 1');
  await press('Remove queued message 1','Message Hermes');assert.equal(await box.evaluate(node=>node===document.activeElement),true);assert.deepEqual(errors,[]);
});

test('an item that starts moves from the list into the chat once',{timeout:60000},async t=>{
  const {page,state,errors,emit,left,proof}=await phone(t,{items:queued(2)});await page.locator('.message-queue').waitFor();await emit('delta',{text:'Working',observed_at:210});
  // The server starts the first item as soon as the run completes, before this page knows.
  const first=state.items[0],stream=state.events;state.items=state.items.slice(1);state.revision++;state.run={...run,id:'r2',input:first.input,created_at:300};state.sent={id:first.id,run_id:'r2',idempotency_key:first.idempotency_key};
  state.history=[...history,{id:15,role:'user',content:'Go',run_id:'r',timestamp:200},{id:16,role:'assistant',content:'Done.',timestamp:250}];
  const message=page.locator('.user-message',{hasText:'A longer queued message'});assert.equal(await message.count(),0);
  await emit('done',{status:'completed',output:'Done.',updated_at:250});await message.waitFor();
  for(let i=0;i<200 && state.events===stream;i++)await page.waitForTimeout(20);assert.notEqual(state.events,stream,'the new run is followed');
  await emit('delta',{text:'Second answer',observed_at:310});await page.locator('.live-message',{hasText:'Second answer'}).waitFor();
  assert.equal(await message.count(),1);assert.equal(await page.locator('.queue-list li').count(),1);
  const order=await page.locator('.messages').evaluate(node=>[...node.querySelectorAll(':scope > .user-message,:scope > .live-message')].slice(-4).map(item=>item.className.includes('live')?'answer':'question'));
  assert.deepEqual(order,['question','answer','question','answer']);assert.ok(await left()<=1);await page.waitForTimeout(100);await proof('queue-start.png');assert.deepEqual(errors,[]);
});
