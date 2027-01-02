import {artifactURL} from './artifacts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {withoutValidatedPresence} from './push-fixture-contract.mjs';
import {createServer} from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const {chromium}=createRequire('/usr/local/lib/hermes-agent/package.json')('playwright');
const dir=process.env.HERMES_FRONTEND_DIR?process.env.HERMES_FRONTEND_DIR.replace(/\/$/,'')+'/':fileURLToPath(new URL('../../frontend/',import.meta.url));
async function fixture(check){
 const saved=[{role:'user',content:'Older turn'},...Array.from({length:12},(_,i)=>({role:'assistant',content:`Older paragraph ${i}. `+'Recorded fixture text. '.repeat(15)})),{role:'user',content:'Latest turn'},...Array.from({length:28},(_,i)=>({role:'tool',name:`tool${i}`,status:i===0?'failed':i===26?'running':'success',summary:`Recorded detail ${i}`}))];
 const run={id:'r',session_id:'s',status:'running',input:'Latest turn',output:''},clients=new Set();let seq=0,writes=0;
 const json=(res,obj)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(obj));};
 const server=createServer(async(req,res)=>{const url=new URL(req.url,'http://fixture'),p=url.pathname.replace('/hermes/app-api','');
  if(req.method==='POST' && url.pathname==='/hermes/app-api/push/presence'){let raw='';for await(const chunk of req)raw+=chunk;withoutValidatedPresence([{p,method:req.method,body:JSON.parse(raw),csrf:req.headers['x-csrf-token']}]);}
  else if(req.method!=='GET')writes++;
  if(url.pathname.startsWith('/hermes/app-api/')){
   if(p==='/auth/me')return json(res,{user:{id:'fixture',status:'ready'},csrf_token:'fixture'});
   if(p==='/sessions')return json(res,{items:[{id:'s',title:'Activity fixture'}],total:1});
   if(p==='/sessions/s/messages')return json(res,{items:saved,run,total:saved.length,offset:0});
   if(p==='/runs/r')return json(res,run);
   if(p==='/runs/r/events'){res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});res.write('retry: 1000\n\n');clients.add(res);res.on('close',()=>clients.delete(res));return;}
   return json(res,{items:[]});
  }
  const rel=url.pathname.replace(/^\/hermes\//,'')||'index.html';if(rel.includes('..'))return res.writeHead(400).end();
  try{res.writeHead(200,{'Content-Type':({html:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',svg:'image/svg+xml'})[rel.split('.').pop()]||'application/octet-stream'});res.end(await readFile(dir+rel));}catch{res.end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{browser=await chromium.launch({executablePath:process.env.HERMES_BROWSER||'/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});const context=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:'block'}),page=await context.newPage(),errors=[];page.setDefaultTimeout(5000);page.on('pageerror',e=>errors.push(e.message));await page.goto(`http://127.0.0.1:${server.address().port}/hermes/`);await page.getByRole('button',{name:'Activity fixture',exact:true}).click();await page.locator('.messages .tool-activity:not([hidden])').waitFor();await page.waitForFunction(()=>!!document.querySelector('.live-message'));
  const emit=(name,data)=>{const event=`id: ${++seq}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`;for(const c of clients)c.write(event);};
  await check({page,emit});assert.deepEqual(errors,[]);assert.equal(writes,0,'read-only browser fixture never submits a run or mutation');
 }finally{await browser?.close();for(const c of clients)c.end();server.closeAllConnections();await new Promise(r=>server.close(r));}
}
const settle=page=>page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
test('earlier steps open and close in place by pointer and keyboard, and never move a reader',{timeout:45000},async()=>fixture(async({page,emit})=>{
 const earlier=page.locator('.messages > .steps-earlier'),rows=page.locator('.messages > .tool-activity .tool-preview:visible'),messages=page.locator('.messages'),top=()=>earlier.evaluate(el=>el.getBoundingClientRect().top);
 for(const width of [320,390])for(const activation of ['pointer','Enter','Space']){
  await page.setViewportSize({width,height:844});await earlier.evaluate(el=>el.scrollIntoView({block:'center'}));await settle(page);
  assert.equal(await rows.count(),3);assert.equal(await earlier.textContent(),'25 earlier steps');assert.ok((await earlier.boundingBox()).height>=44);
  for(const [expanded,count] of [['true',28],['false',3]]){
   const before=await top();await earlier.focus();if(activation==='pointer')await earlier.click();else await page.keyboard.press(activation);await settle(page);
   assert.equal(await earlier.getAttribute('aria-expanded'),expanded);assert.equal(await rows.count(),count);assert.ok(Math.abs(await top()-before)<2,'the line stays under the finger');
  }
 }
 await messages.evaluate(el=>{el.scrollTop=0;el.dispatchEvent(new Event('scroll'));});emit('tool',{name:'live1',tool_call_id:'one',status:'running',summary:'Live older-reader guard'});await page.locator('.live-message .tool-preview').waitFor({state:'attached'});await settle(page);assert.equal(await messages.evaluate(el=>el.scrollTop),0,'automatic updates preserve older reader');
 await mkdir(artifactURL(),{recursive:true});await page.screenshot({path:fileURLToPath(artifactURL('activity-card-tall-mobile.png'))});
}));
test('a long command never hides how the step ended, and a short one keeps it on the same line',{timeout:45000},async()=>fixture(async({page,emit})=>{
 const long='printf fixture && '.repeat(18),states={failed:'(did not work)',cancelled:'(stopped)',unknown:'(result not known)'};
 for(const [status,note] of Object.entries(states))for(const [size,detail] of [['long',long],['short','ls']]){emit('tool',{name:'terminal',tool_call_id:status+size,status:'running',summary:`terminal: ${detail}`});emit('tool',{name:'terminal',tool_call_id:status+size,status});}
 await page.waitForFunction(()=>document.querySelectorAll('.live-message .tool-preview').length>=6);await page.locator('.live-message .steps-earlier').evaluate(node=>node.click());
 for(const width of [320,390,1280]){
  await page.setViewportSize({width,height:844});await settle(page);
  const lines=await page.locator('.live-message .tool-line').evaluateAll(nodes=>nodes.map(node=>{
   const walker=document.createTreeWalker(node,4),range=document.createRange();let text;while(walker.nextNode())if(walker.currentNode.data.includes('('))text=walker.currentNode;
   if(!text)return {words:node.textContent.slice(0,40)};
   range.selectNodeContents(text);const note=range.getBoundingClientRect();let box=node.getBoundingClientRect(),clip=box.bottom;
   for(let parent=text.parentElement;parent && !parent.matches('.tool-preview');parent=parent.parentElement)if(getComputedStyle(parent).overflowY==='hidden')clip=Math.min(clip,parent.getBoundingClientRect().bottom);
   return {words:text.data.trim(),seen:note.height>0 && note.bottom<=clip+1,height:box.height,line:parseFloat(getComputedStyle(node).lineHeight)};
  }));
  assert.equal(lines.length,6);assert.deepEqual(lines.filter(line=>!line.seen),[],`${width}px`);
  assert.ok(lines.every(line=>line.height<=line.line*4+1),JSON.stringify(lines));assert.ok(lines.filter((line,i)=>i%2).every(line=>line.height<=line.line+1),'a short step is one line');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 }
}));
test('a saved note has the size and spacing of a live note',{timeout:45000},async()=>fixture(async({page,emit})=>{
 emit('commentary',{id:'n',text:'A live note'});await page.locator('.live-message .activity-summary').waitFor({state:'attached'});
 const [live,saved]=await page.evaluate(()=>{
  const look=node=>{const text=node.querySelector('.markdown'),style=getComputedStyle(text),box=node.getBoundingClientRect(),inner=text.getBoundingClientRect();return {size:style.fontSize,color:style.color,above:Math.round(inner.top-box.top),below:Math.round(box.bottom-inner.bottom),margin:getComputedStyle(node).marginTop};};
  const note=document.querySelector('.live-message .activity-summary'),copy=document.createElement('article');
  copy.className='message assistant-message';copy.dataset.turnStep='true';copy.innerHTML='<div class="message-author"><span class="sr-only">Hermes</span></div><div class="markdown"><p>A saved note</p></div>';
  document.querySelector('.messages').append(copy);const result=[look(note),look(copy)];copy.remove();return result;
 });
 assert.deepEqual(saved,live);
}));
// A step's result is quiet: words carry it. Red is for a run that failed.
const colors={light:{verb:'rgb(93, 97, 102)',what:'rgb(26, 28, 31)'},dark:{verb:'rgb(160, 164, 169)',what:'rgb(236, 237, 237)'}};
function contrast(a,b){const luminance=s=>{const c=s.match(/\d+/g).slice(0,3).map(n=>{const v=Number(n)/255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;});return c[0]*.2126+c[1]*.7152+c[2]*.0722;};const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);}
test('steps are quiet plain text with readable contrast, and their outcome is in words',{timeout:45000},async()=>fixture(async({page,emit})=>{
 const live=page.locator('.live-message .tool-activity');
 emit('tool',{name:'failedTool',tool_call_id:'f',status:'failed',summary:'Failure fixture'});emit('tool',{name:'ongoingTool',tool_call_id:'o',status:'running',summary:'Ongoing fixture'});emit('tool',{name:'latestTool',tool_call_id:'l',status:'success',summary:'Latest fixture'});await page.waitForFunction(()=>document.querySelectorAll('.live-message .tool-preview').length===3);
 assert.deepEqual(await live.locator('.tool-line').allTextContents(),['failedTool Failure fixture (did not work)','ongoingTool Ongoing fixture','latestTool Latest fixture']);assert.equal(await page.locator('.run-step').textContent(),'ongoingTool Ongoing fixture');
 for(const theme of ['light','dark'])for(const width of [320,390,1280]){
  await page.evaluate(t=>document.documentElement.dataset.theme=t,theme);await page.setViewportSize({width,height:844});await page.waitForFunction(wide=>Boolean(document.querySelector('.side'))===wide,width>=900);
  assert.equal(await live.evaluate(el=>getComputedStyle(el).borderTopWidth),'0px','no box around the steps');
  const bg=await live.evaluate(el=>{for(;el;el=el.parentElement){const color=getComputedStyle(el).backgroundColor;if(color!=='rgba(0, 0, 0, 0)')return color;}});
  for(const status of ['success','failed','running']){
   const row=live.locator(`.tool-preview[data-status=${status}]`);
   for(const [selector,name] of [['.tool-line','verb'],['.tool-summary','what']]){assert.equal(await row.locator(selector).evaluate(el=>getComputedStyle(el).color),colors[theme][name],`${theme} ${status} ${selector}`);assert.ok(contrast(colors[theme][name],bg)>=4.5,`${theme} ${name} contrast`);}
   assert.equal(await row.locator('.tool-status-symbol svg').count(),1,'outcome has a visible symbol');
  }
  const stop=await page.getByRole('button',{name:'Stop run'}).boundingBox();assert.ok(stop.width>=44 && stop.height>=44,'touch target retained');assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'no horizontal overflow');
  await mkdir(artifactURL(),{recursive:true});await page.screenshot({path:fileURLToPath(artifactURL(`activity-card-${width}-${theme}.png`))});
 }
 emit('tool',{name:'ongoingTool',tool_call_id:'o',status:'success'});await page.waitForFunction(()=>document.querySelector('.run-step').textContent==='Working');assert.equal(await live.locator('.tool-preview').count(),3);assert.equal(await page.locator('.conversation-status').getAttribute('data-state'),'running');
}));
