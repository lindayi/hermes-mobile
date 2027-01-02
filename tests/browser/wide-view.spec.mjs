// The wide view in real Chromium: sizes, separate scrolling, turning the iPad, and the keyboard.
import {generatedAssets} from './generated-assets.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {withoutValidatedPresence} from './push-fixture-contract.mjs';

const {chromium}=createRequire('/usr/local/lib/hermes-agent/package.json')('playwright');
const now=Math.floor(Date.now()/1000);
const run={id:'r',session_id:'s0',status:'running',input:'Go',created_at:now-60};
const words='A paragraph with enough words to wrap differently when the width of the chat changes on an iPad that is turned. ';

async function tablet(t,{width=1180,height=820,items=null}={}) {
  const temporary=await mkdtemp((process.env.TMPDIR || '/tmp')+'/w-');let server,browser;
  t.after(async()=>{await browser?.close();if(server){server.closeAllConnections();await new Promise(done=>server.close(done));}await rm(temporary,{recursive:true,force:true});});
  const assets=generatedAssets(temporary),state={calls:[],streams:0,errors:[]};
  server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture'),path=url.pathname;
    if(path.startsWith('/hermes/app-api/')){
      const api=path.slice('/hermes/app-api'.length);let raw='';for await(const chunk of req)raw+=chunk;
      if(api.endsWith('/events')){state.streams++;state.events=res;res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': open\n\n');return;}
      state.calls.push({path:api,method:req.method,body:raw?JSON.parse(raw):null,csrf:req.headers['x-csrf-token']});let data={items:[]};
      if(api==='/auth/me')data={user:{id:'owner',status:'ready'},csrf_token:'fixture'};
      if(api==='/sessions')data={deletion_available:true,total:30,items:Array.from({length:30},(_,i)=>({id:`s${i}`,title:`Session number ${i} with a title of a real length`,updated_at:now-i*9000,run_status:i?'completed':'running'}))};
      if(api==='/inbox')data={read_count:1,items:[{id:'n1',title:'Morning brief',body:'Body',read:true,created_at:now-90},{id:'n2',title:'Price watch',body:'Body',read:false,created_at:now-50}]};
      if(api.endsWith('/messages'))data=items?{items,offset:0,total:items.length,run:null,last_run:null}:{items:Array.from({length:24},(_,i)=>({id:i+1,role:i%2?'assistant':'user',content:i%2?Array.from({length:4},(_,k)=>`Mark ${i}-${k}. ${words.repeat(3)}`).join('\n\n'):`Question ${i}`,timestamp:now-9000+i*60})),offset:0,total:24,run:api.includes('/s0/')?run:null,last_run:null};
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(data));return;
    }
    const file=path.replace(/^\/hermes\//,'') || 'index.html';if(file.includes('..')){res.writeHead(400).end();return;}
    const type={html:'text/html',js:'text/javascript',mjs:'text/javascript',css:'text/css',svg:'image/svg+xml',webmanifest:'application/manifest+json'}[file.split('.').pop()] || 'application/octet-stream';
    try{const body=await readFile(join(assets,file));res.writeHead(200,{'Content-Type':type}).end(body);}catch{res.writeHead(404).end();}
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  browser=await chromium.launch({executablePath:process.env.HERMES_BROWSER || '/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage'],env:{...process.env,TMPDIR:temporary}});
  const page=await browser.newPage({viewport:{width,height},hasTouch:true,serviceWorkers:'block',reducedMotion:'reduce'});page.setDefaultTimeout(6000);page.on('pageerror',error=>state.errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/hermes/`);await page.locator('.session-row').first().waitFor();
  const h={page,state,named:name=>page.getByRole('button',{name,exact:true}),rect:selector=>page.locator(selector).first().evaluate(node=>{const {left,top,right,bottom,width}=node.getBoundingClientRect();return {left,top,right,bottom,width};}),
    top:selector=>page.locator(selector).first().evaluate(node=>node.scrollTop),scroll:(selector,value)=>page.locator(selector).first().evaluate((node,value)=>{node.scrollTop=value;},value),
    settle:()=>page.evaluate(()=>new Promise(done=>setTimeout(()=>requestAnimationFrame(()=>requestAnimationFrame(done)),250))),
    async chat(i=0){await page.locator(`.session-row[data-session-id=s${i}]`).click();await page.locator('.messages:not(.saved-view)').waitFor();await page.locator('.composer .photo-input').waitFor({state:'attached'});await h.settle();},
    // The paragraph at the top edge of the chat.
    reading:()=>page.locator('.messages').evaluate(node=>{const top=node.getBoundingClientRect().top;return [...node.querySelectorAll('.markdown p')].find(p=>p.getBoundingClientRect().bottom>top+1).textContent.slice(0,12);}),
    wide:()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)};
  return h;
}

for(const width of [900,1024,1280])test(`both sides fit and scroll by themselves at ${width} px`,{timeout:60000},async t=>{
  const h=await tablet(t,{width}),{page,state,named,rect}=h;assert.equal(await page.locator('.no-chat').isVisible(),true);await h.chat();
  for(const theme of ['light','dark']){
    await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;},theme);
    const side=await rect('.side'),tabs=await rect('.bottom-nav'),main=await rect('#main'),box=await rect('.composer');
    assert.equal(side.left,0);assert.equal(side.width,336);assert.deepEqual([tabs.left,tabs.right],[0,336]);assert.equal(main.left,336);assert.equal(main.right,width);assert.ok(side.bottom<=tabs.top+1);assert.equal(tabs.bottom,820);
    assert.ok(box.left>=336 && box.right<=width && box.bottom<=820);assert.equal(await named('Back to chats').count(),0);assert.equal(await h.wide(),0);
    for(const name of ['Sessions','Scheduled','New chat'])for(const control of await named(name).all()){const size=await control.boundingBox();assert.ok(size.width>=44 && size.height>=44,name);}
    // The open session is marked, and its words stay readable on that color.
    const look=await page.locator('.session-row[aria-current=true]').evaluate(row=>{
      const light=color=>{const [r,g,b]=color.match(/[\d.]+/g).map(Number).map(v=>v/255).map(v=>v<=.03928?v/12.92:((v+.055)/1.055)**2.4);return .2126*r+.7152*g+.0722*b;};
      const back=getComputedStyle(row).backgroundColor,other=getComputedStyle(document.querySelector('.session-row:not([aria-current])')).backgroundColor,ratio=node=>{const a=light(getComputedStyle(node).color),b=light(back);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);};
      return {differs:back!==other,title:ratio(row.querySelector('strong')),meta:ratio(row.querySelector('.session-meta'))};});
    assert.equal(look.differs,true);assert.ok(look.title>=4.5 && look.meta>=4.5,JSON.stringify({theme,look}));
  }
  await h.scroll('.messages',300);await h.scroll('.side',400);await h.settle();assert.equal(await h.top('.messages'),300);assert.equal(await h.top('.side'),400);
  await h.scroll('.messages',900);await h.settle();assert.equal(await h.top('.side'),400);assert.equal(await page.evaluate(()=>scrollY),0);assert.deepEqual(state.errors,[]);
});

test('Scheduled and Settings fit in the left column, and the chat does not move',{timeout:60000},async t=>{
  const h=await tablet(t),{page,state,named}=h;await h.chat();await h.scroll('.messages',500);await h.settle();
  await named('Scheduled').click();await page.locator('.page-tools').waitFor();
  const inside=async(selector,least)=>{const controls=await page.locator(selector).evaluateAll(nodes=>nodes.filter(node=>node.getClientRects().length).map(node=>{const {left,right,top,bottom}=node.getBoundingClientRect();return {name:node.textContent,left,right,top,bottom};}));assert.ok(controls.length>=least);for(const {name,left,right} of controls)assert.ok(left>=0 && right<=336-8,`${name}: ${left}-${right}`);return controls;};
  const bar=await inside('.page-tools button,.group-action',2);for(const [i,a] of bar.entries())for(const b of bar.slice(i+1))assert.ok(a.right<=b.left || b.right<=a.left || a.bottom<=b.top || b.bottom<=a.top,`${a.name} covers ${b.name}`);
  await named('Sessions').click();await named('Settings').click();await page.getByRole('heading',{name:'Settings'}).waitFor();await inside('.side button,.side select',3);
  assert.equal(await page.locator('.side').evaluate(node=>node.scrollWidth-node.clientWidth),0);assert.equal(await h.top('.messages'),500);assert.equal(state.streams,1);assert.deepEqual(state.errors,[]);
});

for(const [from,to] of [[[1180,820],[820,1180]],[[820,1180],[1180,820]]])test(`turning the iPad from ${from[0]} to ${to[0]} px keeps the paragraph, the draft and the run`,{timeout:60000},async t=>{
  const h=await tablet(t,{width:from[0],height:from[1]}),{page,state}=h;await h.chat();await page.getByRole('textbox',{name:'Message Hermes'}).fill('Keep me');
  await page.locator('.messages').evaluate(node=>{const p=[...node.querySelectorAll('.markdown p')].find(p=>p.textContent.startsWith('Mark 11-2'));node.scrollTop+=p.getBoundingClientRect().top-node.getBoundingClientRect().top+p.getBoundingClientRect().height*.4;});await h.settle();
  const before=await h.reading();assert.match(before,/^Mark 11-2/);
  for(const [width,height] of [to,from,to]){
    await page.setViewportSize({width,height});await h.settle();assert.equal(await h.reading(),before,`at ${width} px`);
    assert.equal(await page.locator('.side').count(),width>=900?1:0);assert.equal(await page.locator('.composer textarea').inputValue(),'Keep me');assert.equal(await h.wide(),0);
  }
  await page.locator('.messages').evaluate(node=>{node.scrollTop=node.scrollHeight;});await h.settle();await page.setViewportSize({width:from[0],height:from[1]});await h.settle();
  assert.ok(await page.locator('.messages').evaluate(node=>node.scrollHeight-node.clientHeight-node.scrollTop)<2,'a reader at the end stays there');
  assert.equal(state.streams,1);assert.deepEqual(withoutValidatedPresence(state.calls).filter(call=>!['GET','PUT'].includes(call.method)),[]);assert.deepEqual(state.errors,[]);
});

test('with the keyboard open the message box stays visible and the list keeps its place',{timeout:60000},async t=>{
  const h=await tablet(t),{page,state,rect}=h;await h.chat();await h.scroll('.side',300);await h.settle();
  await page.getByRole('textbox',{name:'Message Hermes'}).click();await page.setViewportSize({width:1180,height:410});await h.settle();
  assert.equal(await page.locator('#app').getAttribute('data-keyboard'),'open');const box=await rect('.composer'),head=await rect('.conversation-head'),messages=await rect('.messages');
  assert.ok(box.bottom<=410 && box.top>=messages.bottom-1);assert.ok(head.top>=0);assert.ok(messages.bottom-messages.top>=80);assert.equal(await h.top('.side'),300);assert.equal(await h.wide(),0);
  await page.setViewportSize({width:1180,height:820});await h.settle();assert.equal(await h.top('.side'),300);assert.deepEqual(state.errors,[]);
});

// A line break can change much more between 390 and 844 px than between the two iPad widths.
const long=(mark,end='')=>`${mark}. ${words.repeat(5)}${end}`;
const stepped=[{id:1,role:'user',content:'Question',timestamp:now-900},...Array.from({length:8},(_,i)=>({id:i+2,role:'assistant',content:[0,1,2].map(k=>long(`Step ${i}-${k}`)).join('\n\n'),tool_calls:[{id:`c${i}`,function:{name:'terminal',arguments:'{"command":"true"}'},status:'success'}],timestamp:now-800+i*10})),{id:20,role:'assistant',content:long('Answer'),timestamp:now-600}];
const formatted=[{id:1,role:'user',content:'Question',timestamp:now-900},{id:2,role:'assistant',content:Array.from({length:14},(_,i)=>long(`Mark ${i}-0`,'**The last words are strong.**')).join('\n\n'),timestamp:now-800}];
for(const [name,items,mark,part] of [['the steps of an open turn, under its floating line',stepped,'Step 4-1',.4],['a paragraph that ends with strong text',formatted,'Mark 7-0',.1]])test(`a new width keeps the reader in ${name}`,{timeout:60000},async t=>{
  for(const sizes of [[[390,844],[844,700]],[[844,700],[390,844]],[[1180,820],[820,1180]]]){
    const h=await tablet(t,{width:sizes[0][0],height:sizes[0][1],items}),{page,state}=h;await h.chat(1);
    if(items===stepped){const line=page.locator('.turn-fold button');await line.waitFor({state:'attached'});if(await line.getAttribute('aria-expanded')==='false')await line.evaluate(node=>node.click());await page.locator('.turn-kinds button').evaluate(node=>node.click());await h.settle();}
    await page.locator('.messages').evaluate((node,[mark,part])=>{const p=[...node.querySelectorAll('.markdown p')].find(p=>p.textContent.startsWith(mark)),box=p.getBoundingClientRect();node.scrollTop+=box.top-node.getBoundingClientRect().top+box.height*part;},[mark,part]);await h.settle();
    assert.ok((await h.reading()).startsWith(mark));if(items===stepped)assert.equal(await page.locator('.turn-fold[data-stuck]').count(),1,'the line floats');
    for(const [width,height] of [sizes[1],sizes[0]]){await page.setViewportSize({width,height});await h.settle();assert.ok((await h.reading()).startsWith(mark),`${sizes[0][0]} px first, now ${width} px: ${await h.reading()}`);}
    assert.deepEqual(state.errors,[]);
  }
});

test('a new width keeps the reader inside an open list of steps',{timeout:60000},async t=>{
  const items=[{id:1,role:'user',content:'Question',timestamp:now-900},{id:2,role:'assistant',content:Array.from({length:8},(_,i)=>long(`Before ${i}`)).join('\n\n'),timestamp:now-800},
    ...Array.from({length:24},(_,i)=>({id:i+3,role:'tool',name:'terminal',status:'success',summary:`Run: fixture ${i}`,content:'',timestamp:now-700+i})),{id:40,role:'user',content:'Next',timestamp:now-600},{id:41,role:'assistant',content:Array.from({length:8},(_,i)=>long(`After ${i}`)).join('\n\n'),timestamp:now-500}];
  for(const sizes of [[[390,844],[844,700]],[[1180,820],[820,1180]]]){
    const h=await tablet(t,{width:sizes[0][0],height:sizes[0][1],items}),{page,state}=h;await h.chat(1);
    const fold=page.locator('.turn-fold button').first();if(await fold.count() && await fold.getAttribute('aria-expanded')==='false'){await fold.evaluate(node=>node.click());await page.locator('.turn-kinds button').first().evaluate(node=>node.click());}
    const card=page.locator('.messages .tool-activity').first();await h.settle();
    const inside=()=>card.evaluate(node=>{const box=node.querySelector('.tool-rows').getBoundingClientRect(),top=node.closest('.messages').getBoundingClientRect().top;return (top-box.top)/box.height;});
    await card.evaluate(node=>{const box=node.querySelector('.tool-rows').getBoundingClientRect(),view=node.closest('.messages');view.scrollTop+=box.top-view.getBoundingClientRect().top+box.height*.4;});await h.settle();
    assert.ok(Math.abs(await inside()-.4)<.05);
    for(const [width,height] of [sizes[1],sizes[0]]){await page.setViewportSize({width,height});await h.settle();const part=await inside();assert.ok(Math.abs(part-.4)<.1,`${sizes[0][0]} px first, now ${width} px: ${part}`);}
    assert.deepEqual(state.errors,[]);
  }
});

test('an answer that grows below the reader does not move them when the width changes',{timeout:60000},async t=>{
  for(const sizes of [[[390,844],[844,700]],[[1180,820],[820,1180]]]){
    const h=await tablet(t,{width:sizes[0][0],height:sizes[0][1]}),{page,state}=h;let id=0;await h.chat();
    const emit=async(from,to)=>{state.events.write(`id: ${++id}\nevent: delta\ndata: ${JSON.stringify({text:Array.from({length:to-from},(_,i)=>`[${from+i}] ${words.repeat(2)}`).join('')})}\n\n`);await page.waitForFunction(last=>document.querySelector('.live-message .message-body')?.textContent.includes(`[${last}]`),to-1);await h.settle();};
    // The number before the first words at the top of the messages.
    const at=()=>page.locator('.messages').evaluate(node=>{const box=node.querySelector('.live-message .message-body').getBoundingClientRect(),point=document.caretRangeFromPoint(box.left+2,node.getBoundingClientRect().top+8),range=document.createRange();range.setStart(node.querySelector('.live-message .message-body'),0);range.setEnd(point.startContainer,point.startOffset);return Number([...range.toString().matchAll(/\[(\d+)\]/g)].at(-1)?.[1] ?? -1);});
    await emit(0,40);await page.locator('.messages').evaluate(node=>{const box=node.querySelector('.live-message .message-body').getBoundingClientRect();node.scrollTop+=box.top-node.getBoundingClientRect().top+box.height*.5;});await h.settle();
    const before=await at();assert.ok(before>15 && before<25,String(before));await emit(40,120);assert.equal(await at(),before);
    for(let turn=0;turn<4;turn++)for(const [width,height] of [sizes[1],sizes[0]]){await page.setViewportSize({width,height});await h.settle();assert.ok(Math.abs(await at()-before)<=1,`turn ${turn}, ${width} px: ${before} became ${await at()}`);}
    assert.equal(state.streams,1);assert.deepEqual(state.errors,[]);
  }
});
