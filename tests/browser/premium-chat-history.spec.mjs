// Phone-width checks for pictures, saved views, older and outside messages.
// Synthetic server, chats and pictures only, with the live page's image rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deflateSync,crc32} from 'node:zlib';
import {createRequire} from 'node:module';
import {generatedAssets} from './generated-assets.mjs';
const {chromium}=createRequire('/usr/local/lib/hermes-agent/package.json')('playwright');
const types={html:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',svg:'image/svg+xml',png:'image/png',webmanifest:'application/manifest+json'};
const CSP="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'";

// Bars of one colour each, so a screenshot shows whether the whole picture is there.
function picture(width,height) {
  const part=(name,data)=>{const body=Buffer.concat([Buffer.from(name),data]),out=Buffer.alloc(body.length+8);out.writeUInt32BE(data.length,0);body.copy(out,4);out.writeUInt32BE(crc32(body),body.length+4);return out;};
  const head=Buffer.alloc(13);head.writeUInt32BE(width,0);head.writeUInt32BE(height,4);head[8]=8;head[9]=2;
  const colours=[[31,119,180],[255,127,14],[44,160,44],[214,39,40],[148,103,189]],rows=[];
  for(let y=0;y<height;y++){const row=Buffer.alloc(1+width*3,245);row[0]=0;
    for(let x=0;x<width;x++){const bar=Math.floor(x*5/width),inside=x*5%width>width*.15 && y>height*(.7-bar*.15);if(inside)row.set(colours[bar],1+x*3);}rows.push(row);}
  return Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),part('IHDR',head),part('IDAT',deflateSync(Buffer.concat(rows))),part('IEND',Buffer.alloc(0))]);
}
const chat=(count,from=1)=>Array.from({length:count},(_,i)=>({id:from+i,role:i%2?'assistant':'user',content:`Message number ${from+i}\nsecond line\nthird line`,timestamp:1000+(from+i)*10}));

async function phone(t,{rows=chat(14),images={}}={}) {
  const temporary=await mkdtemp(join(tmpdir(),'hmpch-')),state={rows,images,run:null,requests:[],hold:null,fail:null,events:null,extra:{}};let browser,id=0;
  const assets=generatedAssets(temporary);
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture'),json=(value,status=200)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));
    if(url.pathname.startsWith('/hermes/app-api/')){
      const path=url.pathname.slice('/hermes/app-api'.length);state.requests.push(path+url.search);
      if(path==='/auth/me')return json({user:{id:'owner',status:'ready'},csrf_token:'fixture'});
      if(path==='/sessions')return json({items:[{id:'s',title:'History chat'},{id:'other',title:'Other chat'}],total:2});
      if(path==='/sessions/s/messages'){
        if(state.hold)await state.hold;
        if(state.fail)return json({detail:'Synthetic failure'},state.fail);
        if(state.failOlder && !url.searchParams.has('latest'))return json({detail:'Synthetic failure'},state.failOlder);
        const total=state.rows.length,limit=Number(url.searchParams.get('limit') || 100),offset=url.searchParams.get('latest')==='true'?Math.max(0,total-limit):Number(url.searchParams.get('offset') || 0);
        return json({items:state.rows.slice(offset,offset+limit),offset,total,run:state.run,...state.extra});
      }
      const image=/^\/sessions\/s\/messages\/([^/]+)\/images\/(\d+)$/.exec(path);
      if(image){const found=state.images[`${decodeURIComponent(image[1])}/${image[2]}`];return found?setTimeout(()=>res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'no-store'}).end(found),state.imageDelay || 0):json({detail:'Image not available.'},404);}
      if(path.endsWith('/events')){state.events=res;res.writeHead(200,{'Content-Type':'text/event-stream'}).write(': connected\n\n');return;}
      return json({items:[]});
    }
    try{const relative=url.pathname==='/hermes/'?'index.html':url.pathname.slice('/hermes/'.length);assert.ok(!relative.includes('..'));
      const body=await readFile(join(assets,relative));res.writeHead(200,{'Content-Type':types[relative.split('.').pop()] || 'application/octet-stream','Content-Security-Policy':CSP}).end(body);}
    catch{res.writeHead(404).end();}
  });
  t.after(async()=>{await browser?.close();server.closeAllConnections();server.close();await rm(temporary,{recursive:true,force:true});});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  browser=await chromium.launch({executablePath:process.env.HERMES_BROWSER || '/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage'],env:{...process.env,TMPDIR:temporary}});
  const page=await browser.newPage({viewport:{width:390,height:780}}),errors=[],outside=[];page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(8000);
  page.on('request',request=>{if(!/^(http:\/\/127\.0\.0\.1|data:)/.test(request.url()))outside.push(request.url());});
  page.on('console',message=>{if(/Content Security Policy/.test(message.text()))errors.push(message.text());});
  await page.goto(`http://127.0.0.1:${server.address().port}/hermes/`);
  const open=async()=>{await page.getByRole('button',{name:/History chat/}).click();await page.locator('.messages').waitFor();};
  await open();
  const until=async check=>{for(let i=0;i<200 && !check();i++)await page.waitForTimeout(20);assert.ok(check(),String(check));};
  if(state.run)await until(()=>state.events);
  const messages=page.locator('.messages');
  return {page,state,errors,outside,open,until,messages,box:page.getByRole('textbox',{name:'Message Hermes',exact:true}),
    asked:pattern=>state.requests.filter(path=>pattern.test(path)),
    scroll:()=>messages.evaluate(node=>({top:node.scrollTop,left:node.scrollHeight-node.scrollTop-node.clientHeight,wide:node.scrollWidth>node.clientWidth})),
    top:text=>page.locator('.message',{hasText:text}).first().evaluate(node=>node.getBoundingClientRect().top),
    async leave(){await page.getByRole('button',{name:'Back to chats'}).click();await page.getByRole('button',{name:/History chat/}).waitFor();},
    async emit(name,data){await until(()=>state.events);state.events.write(`id: ${++id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`);},
    async wheel(by){const box=await messages.boundingBox();await page.mouse.move(box.x+box.width/2,box.y+40);await page.mouse.wheel(0,by);await page.waitForTimeout(150);},
    proof:name=>process.env.HERMES_PROOF_DIR?page.screenshot({path:join(process.env.HERMES_PROOF_DIR,name)}):null};
}

test('a picture shows in the answer, opens full size and never moves the reader',{timeout:60000},async t=>{
  const rows=[...chat(12),{id:13,role:'user',content:'Draw the sales chart',timestamp:1200},{id:14,role:'assistant',content:'Here is the chart.\n\nMEDIA:/home/person/reports/sales chart.png\n\nSales went up every month.',timestamp:1210}];
  const h=await phone(t,{rows,images:{'14/0':picture(900,600)}}),{page,errors,outside,scroll,proof}=h,image=page.locator('.model-image img');
  await page.waitForFunction(()=>document.querySelector('.model-image img')?.naturalWidth===900);
  assert.ok((await scroll()).left<=1,'the reader is still at the bottom after it loads');assert.equal((await scroll()).wide,false);
  const box=await image.boundingBox();assert.ok(box.x>=0 && box.x+box.width<=390 && box.height>100);
  assert.equal(await page.locator('.messages').evaluate(node=>/reports|MEDIA:/.test(node.innerHTML)),false);await proof('image-inline.png');
  await page.locator('.model-image').click();const view=page.getByRole('dialog'),close=page.getByRole('button',{name:'Close image'});await view.waitFor();
  await page.waitForFunction(()=>document.querySelector('.image-view img').naturalWidth===900);await proof('image-full.png');
  const size=await close.boundingBox(),large=await view.locator('img').boundingBox();assert.ok(size.width>=44 && size.height>=44);
  assert.ok(large.width>box.width && large.x>=0 && large.x+large.width<=390 && large.y>=size.y+size.height && large.y+large.height<=780,JSON.stringify({large,box,size}));
  assert.equal(await close.evaluate(node=>node===document.activeElement),true);await page.keyboard.press('Escape');assert.equal(await view.count(),0);
  assert.equal(await page.locator('.model-image').evaluate(node=>node===document.activeElement),true);
  await page.locator('.model-image').click();await close.click();assert.equal(await view.count(),0);assert.deepEqual(errors,[]);assert.deepEqual(outside,[]);
});

test('pictures that load late or fail above the reader move nothing',{timeout:60000},async t=>{
  const long=Array.from({length:30},(_,i)=>`Paragraph ${i} of the answer.`).join('\n\n');
  const rows=[...chat(6),{id:7,role:'user',content:'Draw',timestamp:1200},{id:8,role:'assistant',content:`MEDIA:/tmp/late.png\n\nMEDIA:/tmp/missing.png\n\n${long}`,timestamp:1210}];
  const {page,state,errors,wheel,until,asked}=await phone(t,{rows,images:{'8/0':picture(300,500)}});state.imageDelay=600;
  await wheel(-900);const line=page.getByText('Paragraph 12 of the answer.'),before=await line.evaluate(node=>node.getBoundingClientRect().top);
  await until(()=>asked(/images\/1/).length);await page.locator('.model-image-note').waitFor({state:'attached'});await page.waitForFunction(()=>document.querySelector('.model-image img')?.naturalWidth===300);
  assert.equal(await page.locator('.model-image-note').textContent(),'This image is not available.');
  assert.ok(Math.abs(await line.evaluate(node=>node.getBoundingClientRect().top)-before)<=1);assert.deepEqual(errors,[]);
});

test('a reopened chat is on screen at once and the update keeps the place, the draft and the open parts',{timeout:60000},async t=>{
  const tool={id:900,role:'tool',kind:'context_compression',name:'Context compression',content:'A saved summary',status:'completed',timestamp:1091},rows=chat(150);rows.splice(-7,0,tool);
  const h=await phone(t,{rows}),{page,state,errors,open,leave,wheel,scroll,box,top}=h;
  const pause=()=>{let release;state.hold=new Promise(resolve=>{release=resolve;});return ()=>{state.hold=null;release();};};
  await leave();let release=pause();await open();const saved=page.locator('.saved-view');
  assert.equal(await saved.count(),1);assert.ok((await scroll()).left<=1);assert.equal(await page.getByText('Message number 150').isVisible(),true);
  await wheel(-900);await box.fill('A draft');await box.focus();await page.locator('.process-history').evaluate(node=>{node.open=true;});const place=await top('Message number 144');assert.ok((await scroll()).left>500);
  state.rows=[...rows,...chat(6,151)];release();await saved.waitFor({state:'detached'});await page.waitForTimeout(150);
  assert.ok(Math.abs(await top('Message number 144')-place)<=1,`moved ${await top('Message number 144')-place}`);
  assert.equal(await page.locator('.message').count(),99,'the newest hundred rows, one of them a tool');assert.equal(await page.locator('.process-history').getAttribute('open'),'','what the reader opened stays open');assert.equal(await box.inputValue(),'A draft');assert.equal(await box.evaluate(node=>node===document.activeElement),true);
  // The reader had an older page on screen, and that page is not in the first reply.
  await wheel(-90000);await page.getByText('Message number 3',{exact:false}).first().waitFor({state:'attached'});
  await leave();release=pause();await open();await wheel(-90000);const old=await page.locator('.saved-view .message').first().evaluate(node=>({text:node.querySelector('.markdown').textContent,top:node.getBoundingClientRect().top}));
  assert.match(old.text,/Message number 1\n/);release();await saved.waitFor({state:'detached'});await page.waitForTimeout(150);
  assert.ok(Math.abs(await page.locator('.message',{hasText:/Message number 1\n/}).evaluate(node=>node.getBoundingClientRect().top)-old.top)<=1,'still at the oldest message');
  // A reader at the bottom sees what is new.
  await wheel(90000);await leave();state.rows=[...state.rows,...chat(2,157)];await open();await saved.waitFor({state:'detached'});await page.waitForTimeout(150);
  assert.ok((await scroll()).left<=1);assert.equal(await page.getByText('Message number 158').isVisible(),true);assert.deepEqual(errors,[]);
});

test('older messages load as the reader nears the top, and the line being read stays put',{timeout:60000},async t=>{
  const {page,state,errors,wheel,scroll,asked,proof}=await phone(t,{rows:chat(260)}),older=()=>asked(/\/messages\?limit=/).length;
  await page.waitForTimeout(300);assert.equal(older(),0,'opening loads one page');
  let release;state.hold=new Promise(resolve=>{release=resolve;});
  for(let i=0;i<120 && !older();i++)await wheel((await scroll()).top>1500?-600:-150);
  assert.equal(older(),1);assert.ok((await scroll()).top>0,'before the reader reaches the end');await wheel(-120);await wheel(-120);assert.equal(older(),1,'one request at a time');
  const line=await page.locator('.messages').evaluate(node=>{const view=node.getBoundingClientRect(),first=[...node.querySelectorAll('.message')].find(item=>item.getBoundingClientRect().bottom>view.top+80);first.id='watched';return first.getBoundingClientRect().top;});
  await proof('older-before.png');
  const quiet=await page.locator('.older-messages').evaluate(node=>{const style=getComputedStyle(node),box=node.getBoundingClientRect();return {text:node.textContent,border:style.borderTopWidth,back:style.backgroundColor,tall:box.height>=44,wide:box.width<=innerWidth};});
  assert.deepEqual(quiet,{text:'Loading older messages…',border:'0px',back:'rgba(0, 0, 0, 0)',tall:true,wide:true});state.hold=null;release();await page.waitForFunction(()=>document.querySelectorAll('.message').length===200);
  assert.ok(Math.abs(await page.locator('#watched').evaluate(node=>node.getBoundingClientRect().top)-line)<=1);await proof('older-after.png');
  for(let i=0;i<120 && await page.getByRole('button',{name:'Load older messages'}).count();i++)await wheel(-900);
  await wheel(-90000);assert.equal(await page.locator('.message').count(),260);assert.equal(older(),2);
  assert.deepEqual(await page.locator('.message .markdown').evaluateAll(nodes=>nodes.map(node=>Number(/number (\d+)/.exec(node.textContent)[1]))),Array.from({length:260},(_,i)=>i+1),'in order, each once');
  assert.deepEqual(errors,[]);
});

test('a chat that fits on the screen loads nothing older by itself',{timeout:60000},async t=>{
  const rows=[{id:1,role:'user',content:'Do a lot of work',timestamp:1000},...Array.from({length:120},(_,i)=>({id:i+2,role:'tool',name:'terminal',content:'ok',status:'completed',timestamp:1001+i})),{id:200,role:'assistant',content:'All done.',timestamp:1200}];
  const {page,errors,asked,scroll,proof}=await phone(t,{rows});await page.getByText('All done.').waitFor();await page.waitForTimeout(400);
  assert.equal((await scroll()).top,0);assert.equal(asked(/\/messages\?limit=/).length,0);await proof('older-idle.png');
  await page.getByRole('button',{name:'Load older messages'}).click();await page.getByText('Do a lot of work').waitFor();assert.deepEqual(errors,[]);
});

test('the older messages line keeps its height while it loads, also with large text',{timeout:60000},async t=>{
  const {page,state,errors}=await phone(t,{rows:chat(1000)}),line=page.locator('.older-messages');await page.setViewportSize({width:320,height:700});
  const measure=()=>line.evaluate(node=>({height:node.getBoundingClientRect().height,next:document.querySelector('.messages .message').getBoundingClientRect().top-node.getBoundingClientRect().top,fits:node.scrollWidth<=node.clientWidth}));
  for(const size of [16,20,24,28,32,36,40]){
    await page.evaluate(value=>{document.documentElement.style.fontSize=`${value}px`;},size);await line.scrollIntoViewIfNeeded();const before=await measure();
    let release;state.hold=new Promise(resolve=>{release=resolve;});await line.click();await page.getByText('Loading older messages…').waitFor();
    assert.deepEqual(await measure(),before,`${size}px text`);assert.equal(before.fits,true);state.hold=null;release();await page.getByText('Load older messages',{exact:true}).waitFor();
  }
  assert.deepEqual(errors,[]);
});

test('messages from elsewhere join the open chat without moving the reader',{timeout:60000},async t=>{
  const {page,state,errors,wheel,scroll,top,until,proof}=await phone(t,{rows:chat(40)}),returned=()=>page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await wheel(-900);const place=await top('Message number 34');state.rows=[...state.rows,...chat(4,41)];await returned();
  await page.getByText('Message number 44').waitFor({state:'attached'});await page.waitForTimeout(150);
  assert.ok(Math.abs(await top('Message number 34')-place)<=1);const jump=page.locator('.jump-latest');assert.equal(await jump.textContent(),'4 new');await proof('outside.png');
  await jump.click();assert.ok((await scroll()).left<=1);state.rows=[...state.rows,...chat(2,45)];await returned();await page.getByText('Message number 46').waitFor();await page.waitForTimeout(100);assert.ok((await scroll()).left<=1,'a reader at the bottom follows');
  // A turn sent from here, then one from elsewhere.
  state.run={id:'r',session_id:'s',status:'running',input:'Ask here',created_at:1470};await page.reload();await page.getByRole('button',{name:/History chat/}).click();await page.locator('.live-message').waitFor({state:'attached'});await until(()=>state.events);
  state.events.write(`id: 1\nevent: done\ndata: ${JSON.stringify({status:'completed',output:'Answer here',updated_at:1475})}\n\n`);await page.locator('.live-message[data-history-final=true]').waitFor();
  state.run=null;state.rows=[...state.rows,{id:60,role:'user',content:'Ask here',timestamp:1470,run_id:'r'},{id:61,role:'assistant',content:'Answer here',timestamp:1475},...chat(2,71)];
  await returned();await page.getByText('Message number 72').waitFor();assert.equal(await page.getByText('Answer here').count(),1);assert.equal(await page.getByText('Ask here').count(),1);
  state.extra={continued_in:'other'};await returned();const bar=page.locator('.continued-view');await bar.waitFor();await page.waitForTimeout(100);assert.ok((await scroll()).left<=1);await proof('continued.png');assert.deepEqual(errors,[]);
});

test('a reader far up keeps their place when the older messages fail to load on reopening',{timeout:60000},async t=>{
  const {page,state,errors,open,leave,wheel,until}=await phone(t,{rows:chat(150)}),saved=page.locator('.saved-view'),first=page.locator('.message',{hasText:/Message number 1\n/});
  await wheel(-90000);await first.waitFor({state:'attached'});await leave();
  let release;state.hold=new Promise(resolve=>{release=resolve;});await open();await wheel(-90000);const place=await first.evaluate(node=>node.getBoundingClientRect().top);
  state.failOlder=503;state.hold=null;release();const note=page.locator('.stale-view');await note.waitFor();
  assert.ok(Math.abs(await first.evaluate(node=>node.getBoundingClientRect().top)-place)<=1,'still reading the same line');
  state.rows=[...state.rows,...chat(2,151)];state.failOlder=null;await page.getByRole('button',{name:'Retry opening session'}).click();await saved.waitFor({state:'detached'});await page.waitForTimeout(150);
  assert.ok(Math.abs(await first.evaluate(node=>node.getBoundingClientRect().top)-place)<=1,'and after the update');
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await page.getByText('Message number 152').waitFor({state:'attached'});assert.deepEqual(errors,[]);
});
test('a failed update says the view may be out of date and stays readable',{timeout:60000},async t=>{
  const {page,state,errors,open,leave,scroll,proof}=await phone(t,{rows:chat(30)});
  await leave();state.fail=503;await open();const note=page.locator('.stale-view');await note.waitFor();
  assert.match(await note.textContent(),/may be out of date/);assert.ok((await scroll()).left<=1);assert.equal((await scroll()).wide,false);await proof('stale.png');
  const again=page.getByRole('button',{name:'Retry opening session'});assert.ok((await again.boundingBox()).height>=44);
  state.fail=null;await again.click();await note.waitFor({state:'detached'});assert.equal(await page.getByRole('button',{name:'Send message'}).isEnabled(),true);assert.deepEqual(errors,[]);
});
