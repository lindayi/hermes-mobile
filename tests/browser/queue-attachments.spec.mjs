// Queued photos and files in a real browser, with the real server and its real queue behind the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createInterface} from 'node:readline';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const {chromium}=createRequire('/usr/local/lib/hermes-agent/package.json')('playwright');
const root=fileURLToPath(new URL('../../',import.meta.url));
const frontend=process.env.HERMES_FRONTEND_DIR?process.env.HERMES_FRONTEND_DIR.replace(/\/$/,'')+'/':root+'frontend/';
const LONG='Synthetic household insurance comparison with every appendix and all of the footnotes, version twelve.pdf';
const TYPES={html:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',svg:'image/svg+xml'};

async function realServer() {
  const child=spawn(process.env.HERMES_TEST_PYTHON || root+'.venv/bin/python',['-B','tests/browser/queue_attachments_fixture.py'],{cwd:root,stdio:['pipe','pipe','pipe']});
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();let errors='',turn=Promise.resolve();
  child.stderr.on('data',chunk=>{errors+=chunk;});const closed=new Promise(resolve=>child.once('close',resolve));
  const next=async()=>{const line=await lines.next();if(line.done)assert.fail(`the server stopped (${await closed}): ${errors}`);return JSON.parse(line.value);};
  const ask=value=>{const answer=turn.then(()=>{child.stdin.write(JSON.stringify(value)+'\n');return next();});turn=answer.catch(()=>{});return answer;};
  await next();return {ask,async stop(){await turn;child.stdin.end();assert.equal(await closed,0,errors);}};
}

async function open(t,{width=390,height=844,theme='light'}={}) {
  const {ask,stop}=await realServer(),policy=(await readFile(root+'backend/app.py','utf8')).match(/^CSP="([^"]+)"$/m)[1];let over=false;
  const call=async(path,method='GET',headers={},body=Buffer.alloc(0))=>{const answer=await ask({method,path,headers,raw:body.toString('base64')});return {...answer,body:Buffer.from(answer.raw,'base64')};};
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture');
    if(url.pathname.startsWith('/hermes/app-api')){
      const path=(url.pathname+url.search).replace('/hermes/app-api',''),events=/^\/runs\/([^/]+)\/events/.exec(path);
      if(path.includes('/events')){
        res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': fixture\n\n');
        // The test transport cannot stream, so the end of a run is read from the real run.
        while(events && !over && !res.destroyed){
          const run=JSON.parse((await call(`/runs/${events[1]}`)).body);
          if(['completed','failed','cancelled'].includes(run.status)){res.end(`id: 99\nevent: done\ndata: ${JSON.stringify(run)}\n\n`);break;}
          await new Promise(resolve=>setTimeout(resolve,100));
        }
        return;
      }
      const body=[];for await(const chunk of req)body.push(chunk);
      const headers=Object.fromEntries(['idempotency-key','x-file-name','content-type'].filter(name=>req.headers[name]).map(name=>[name,req.headers[name]]));
      const answer=await call(path,req.method,headers,Buffer.concat(body));
      for(const name of ['content-length','set-cookie','transfer-encoding'])delete answer.headers[name];
      res.writeHead(answer.status,answer.headers);return res.end(answer.body);
    }
    const name=url.pathname.replace(/^\/hermes\//,'') || 'index.html';
    try{const data=await readFile(frontend+name);res.writeHead(200,{'Content-Type':TYPES[name.split('.').pop()] || 'application/octet-stream','Content-Security-Policy':policy});res.end(data);}
    catch{res.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({executablePath:process.env.HERMES_BROWSER || '/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  t.after(async()=>{over=true;await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await stop();});
  const context=await browser.newContext({viewport:{width,height},serviceWorkers:'block'}),page=await context.newPage();page.setDefaultTimeout(8000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));page.on('console',line=>{if(/Content Security|violates/.test(line.text()))errors.push(line.text());});
  t.after(()=>assert.deepEqual(errors,[]));
  const load=async()=>{
    await page.goto(`http://127.0.0.1:${server.address().port}/hermes/`);await page.evaluate(value=>{document.documentElement.dataset.theme=value;},theme);
    await page.getByRole('button',{name:'Queue fixture'}).first().click();await page.locator('.composer .photo-input').waitFor({state:'attached'});
  };
  await load();
  // A photo of a real size, so that the pictures in the list can be judged.
  const photo=Buffer.from((await page.evaluate(()=>{const canvas=document.createElement('canvas');canvas.width=400;canvas.height=300;const draw=canvas.getContext('2d');draw.fillStyle='#7fa7c9';draw.fillRect(0,0,400,300);draw.fillStyle='#5b7f4f';draw.fillRect(0,190,400,110);draw.fillStyle='#f2d478';draw.beginPath();draw.arc(300,80,40,0,7);draw.fill();return canvas.toDataURL('image/png');})).split(',')[1],'base64');
  const named=name=>page.getByRole('button',{name,exact:true}),box=page.getByRole('textbox',{name:'Message Hermes',exact:true}),files=list=>list.map(([name,buffer,mimeType='application/octet-stream'])=>({name,buffer:Buffer.from(buffer),mimeType}));
  return {page,ask,load,photo,named,box,files,rows:page.locator('.queue-list li'),editor:page.locator('.queue-editor'),
    pick:list=>page.locator('.composer .photo-input').setInputFiles(files(list)),
    async start(text='Start the synthetic work'){await box.fill(text);await named('Send message').click();await named('Choose how to send').waitFor();},
    async queue(text,count){if(text)await box.fill(text);await named('Choose how to send').click();await named('Queue').click();await page.waitForFunction(count=>document.querySelectorAll('.queue-list li').length===count && document.querySelector('.photo-status').hidden,count);},
    proof:name=>process.env.HERMES_PROOF_DIR?page.screenshot({path:join(process.env.HERMES_PROOF_DIR,`${name}-${width}-${theme}.png`)}):null};
}

// What the owner can see and press, measured in the page.
const measure=page=>page.evaluate(()=>{
  const light=color=>color.match(/[\d.]+/g).slice(0,3).map(value=>{value/=255;return value<=.04045?value/12.92:((value+.055)/1.055)**2.4;}).reduce((sum,value,index)=>sum+value*[.2126,.7152,.0722][index],0);
  const ratio=(a,b)=>(Math.max(light(a),light(b))+.05)/(Math.min(light(a),light(b))+.05),rect=node=>node.getBoundingClientRect();
  const list=document.querySelector('.queue-list'),composer=rect(document.querySelector('.composer')),panel=rect(document.querySelector('.message-queue'));
  return {wide:document.documentElement.scrollWidth-innerWidth,listWide:list.scrollWidth-list.clientWidth,panel:panel.height,
    boxInside:composer.top>=0 && composer.bottom<=innerHeight+.5,above:panel.bottom<=composer.top+.5,reading:rect(document.querySelector('.messages')).height,
    buttons:[...list.querySelectorAll('button')].map(node=>[rect(node).width,rect(node).height,rect(node).right<=innerWidth]),
    chips:[...list.querySelectorAll('.file-chip')].map(chip=>{const name=chip.querySelector('.file-name'),ending=rect(name.lastChild),box=rect(chip),size=chip.querySelector('.file-size');return {inside:box.left>=0 && box.right<=innerWidth,
      ending:!name.lastChild.textContent || ending.left>=box.left && ending.right<=box.right+.5,sizeInside:rect(size).right<=box.right+.5,contrast:Math.min(...[name,size].map(node=>ratio(getComputedStyle(node).color,getComputedStyle(chip).backgroundColor)))};}),
    pictures:[...list.querySelectorAll('.queue-files img')].map(image=>[rect(image).width,rect(image).height,image.naturalWidth])};
});

for(const [width,theme] of [[320,'light'],[320,'dark'],[390,'light'],[390,'dark'],[1180,'light']])test(`queued files and photos are shown, edited and sent once: ${width} ${theme}`,{timeout:120000},async t=>{
  const view=await open(t,{width,theme}),{page,ask,named,box,rows,editor,photo}=view,pdf=Buffer.from('%PDF-1.7 synthetic '.repeat(900));
  await view.start();
  await view.pick([[LONG,pdf],['garden.png',photo,'image/png'],['notes.csv','a,b\n1,2\n']]);await view.queue('Compare these with the plan from last week',1);
  assert.equal(await page.locator('.composer .photo-tray').isVisible(),false,'the box is empty again');
  await box.fill('And then write a short summary');await view.queue('',2);
  await page.waitForFunction(()=>document.querySelector('.queue-files img')?.naturalWidth===400);
  const seen=await measure(page);
  assert.ok(seen.wide<=0 && seen.listWide<=0,JSON.stringify(seen));assert.ok(seen.boxInside && seen.above,JSON.stringify(seen));assert.ok(seen.panel<=844*.35,`the list stays small: ${seen.panel}`);
  for(const [wide,high,inside] of seen.buttons)assert.ok(wide>=44 && high>=44 && inside);
  assert.equal(seen.chips.length,2);for(const chip of seen.chips)assert.ok(chip.inside && chip.ending && chip.sizeInside && chip.contrast>=4.5,JSON.stringify(chip));assert.deepEqual(seen.pictures,[[32,32,400]]);
  assert.equal(await rows.first().getByText(`${LONG}, 17 KB`).count(),1,'a screen reader hears the whole name');
  await view.proof('queue');

  // With the keyboard open there is still room to read and to write.
  if(width<900){
    await box.click();await page.setViewportSize({width,height:430});await page.waitForTimeout(300);
    const small=await measure(page);assert.ok(small.boxInside && small.above && small.reading>=60,JSON.stringify(small));await view.proof('queue-keyboard');
    // The short list shows the buttons of its first message whole.
    const hit=await page.locator('.queue-list').evaluate(list=>{const area=list.getBoundingClientRect();return [...list.querySelector('li').querySelectorAll('button')].map(node=>{const box=node.getBoundingClientRect();return box.top>=area.top-.5 && box.bottom<=area.bottom+1.5;});});
    assert.deepEqual(hit,[true,true],'Edit and Remove can be pressed beside an open keyboard');
    await page.setViewportSize({width,height:844});await page.waitForTimeout(200);
  }

  assert.equal(await named('Resume').count(),0,'the run goes on and nothing is paused');
  await named('Edit queued message 1').click();await page.waitForFunction(()=>document.querySelector('.queue-editor .photo-preview img')?.naturalWidth===400);
  const fits=()=>editor.evaluate(node=>{const all=[...node.querySelectorAll('button,textarea')].map(item=>item.getBoundingClientRect());return {wide:document.documentElement.scrollWidth-innerWidth,good:all.every(box=>box.height>=44 && box.width>=44 && box.left>=0 && box.right<=innerWidth && box.bottom<=innerHeight),words:node.querySelector('textarea').clientHeight,tray:node.querySelector('.photo-tray').scrollWidth-node.querySelector('.photo-tray').clientWidth};});
  const edit=await fits();assert.ok(edit.wide<=0 && edit.good && edit.tray<=0 && edit.words>=60,JSON.stringify(edit));await view.proof('editor');
  await named('Remove notes.csv').click();await editor.locator('.photo-input').setInputFiles(view.files([['second list.txt','synthetic']]));
  await editor.getByRole('textbox').fill('Compare these two');await named('Save').click();await editor.waitFor({state:'detached'});
  await rows.first().getByText('second list.txt, 9 bytes').waitFor({state:'attached'});
  assert.deepEqual((await ask({attachments:1})).attachments.map(item=>[item.name || item.kind,item.state]),[[LONG,'queued'],['photo','queued'],['notes.csv','releasing'],['second list.txt','queued']],'the cleanup takes what was removed');

  await ask({end:1});await page.locator('.user-message',{hasText:'Compare these two'}).waitFor();
  const message=page.locator('.user-message',{hasText:'Compare these two'}),shape=()=>message.evaluate(node=>[node.querySelector('.message-files').outerHTML,node.querySelector('.message-photos').outerHTML]);
  await message.locator('.message-photos img').waitFor();assert.equal(await message.count(),1);assert.equal(await rows.count(),1);
  const live=await shape();await view.proof('started');
  const {runs}=await ask({sent:1});assert.equal(runs.length,2);assert.match(runs[1].text,/^Compare these two\n\n\[Attached files\]\n1\. "Synthetic household[^\n]+\n2\. "second list\.txt"/);assert.equal(runs[1].photos,1);
  await ask({end:2});await page.waitForFunction(()=>document.querySelector('.message-queue').hidden);await view.load();await message.waitFor();
  assert.equal(await message.count(),1);assert.deepEqual(await shape(),live);assert.doesNotMatch(await page.locator('body').innerText(),/Attached files\]|attachments\/files/);
  await ask({end:3});
});

test('the editor works with the keyboard alone on a small screen, and four attachments leave room for words',{timeout:90000},async t=>{
  const view=await open(t,{width:320,height:568}),{page,named,editor,photo}=view;await view.start();
  await view.pick([[LONG,'one'],['two.txt','two'],['a.png',photo,'image/png'],['b.png',photo,'image/png']]);await view.queue('Words',1);
  await named('Edit queued message 1').focus();await page.keyboard.press('Enter');await editor.waitFor();
  const label=()=>page.evaluate(()=>document.activeElement.getAttribute('aria-label') || document.activeElement.textContent),order=[await label()];
  for(let i=0;i<8;i++){await page.keyboard.press('Tab');order.push(await label());}
  assert.deepEqual(order,['Queued message',`Remove ${LONG}`,'Remove two.txt','Remove photo 1','Remove photo 2','Add photos or files','Cancel','Save','Queued message']);
  const room=await editor.evaluate(node=>({words:node.querySelector('textarea').clientHeight,wide:document.documentElement.scrollWidth-innerWidth,save:[...node.querySelectorAll('.form-actions button')].every(item=>{const box=item.getBoundingClientRect();return box.bottom<=innerHeight && box.right<=innerWidth;})}));
  assert.ok(room.words>=60 && room.wide<=0 && room.save,JSON.stringify(room));await view.proof('editor-four');
  await page.setViewportSize({width:320,height:330});await page.waitForTimeout(200);
  const typing=await editor.evaluate(node=>({words:node.querySelector('textarea').clientHeight,save:[...node.querySelectorAll('.form-actions button')].every(item=>item.getBoundingClientRect().bottom<=innerHeight)}));
  assert.ok(typing.words>=44 && typing.save,JSON.stringify(typing));
  await page.keyboard.press('Escape');await editor.waitFor({state:'detached'});assert.equal(await label(),'Edit queued message 1');
});

for(const [width,theme] of [[320,'light'],[320,'dark'],[390,'light'],[390,'dark'],[1180,'light']])test(`without photo support the queue pauses at that message, says why and sends nothing: ${width} ${theme}`,{timeout:90000},async t=>{
  const view=await open(t,{width,theme}),{page,ask,named,rows,photo}=view;await view.start();
  await view.pick([['garden.png',photo,'image/png'],['notes.csv','a,b\n']]);await view.queue('What grows here?',1);await view.box.fill('And then write a short summary');await view.queue('',2);
  await ask({photos:false});await ask({end:1});
  await page.locator('.queue-head',{hasText:'Hermes cannot take photos now'}).waitFor();assert.equal((await ask({sent:1})).runs.length,1);
  const seen=await measure(page);assert.ok(seen.wide<=0 && seen.boxInside && seen.above,JSON.stringify(seen));await view.proof('paused-photos');
  await named('Edit queued message 1').click();await named('Remove photo 1').click();await named('Save').click();await view.editor.waitFor({state:'detached'});
  // The pause was for that photo only, so saving without it starts the message.
  await page.locator('.user-message',{hasText:'What grows here?'}).waitFor();
  const {runs}=await ask({sent:1});assert.equal(runs.length,2);assert.equal(runs[1].photos,0);assert.match(runs[1].text,/"notes\.csv"/);assert.equal(await rows.count(),1);
  await ask({end:2});
});
