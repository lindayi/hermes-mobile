// Files in a real browser, with the real server behind the page and the content policy of the app.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const {chromium}=createRequire('/usr/local/lib/hermes-agent/package.json')('playwright');
const root=fileURLToPath(new URL('../../',import.meta.url));
const frontend=process.env.HERMES_FRONTEND_DIR?process.env.HERMES_FRONTEND_DIR.replace(/\/$/,'')+'/':root+'frontend/';
const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGNQSFgARAwLEhSACAAfjgSBXOAMLAAAAABJRU5ErkJggg==','base64');
const LONG='Synthetic household insurance comparison with every appendix and all of the footnotes, version twelve.pdf';
const TYPES={html:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',svg:'image/svg+xml'};

async function realServer() {
  const child=spawn(process.env.HERMES_TEST_PYTHON || root+'.venv/bin/python',['-B','tests/browser/file_composer_fixture.py'],{cwd:root,stdio:['pipe','pipe','pipe']});
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();let errors='',turn=Promise.resolve();
  child.stderr.on('data',chunk=>{errors+=chunk;});const closed=new Promise(resolve=>child.once('close',resolve));
  const next=async()=>{const line=await lines.next();if(line.done)assert.fail(`the server stopped (${await closed}): ${errors}`);return JSON.parse(line.value);};
  const ask=value=>{const answer=turn.then(()=>{child.stdin.write(JSON.stringify(value)+'\n');return next();});turn=answer.catch(()=>{});return answer;};
  await next();return {ask,async stop(){await turn;child.stdin.end();assert.equal(await closed,0,errors);}};
}

async function open(t,{width=390,theme='light',home=false}={}) {
  const {ask,stop}=await realServer(),policy=(await readFile(root+'backend/app.py','utf8')).match(/^CSP="([^"]+)"$/m)[1];
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture');
    if(url.pathname.startsWith('/hermes/app-api')){
      const path=(url.pathname+url.search).replace('/hermes/app-api','');
      if(path.endsWith('/events')){res.writeHead(200,{'Content-Type':'text/event-stream'});return res.end(': fixture\n\n');}
      const body=[];for await(const chunk of req)body.push(chunk);
      const headers=Object.fromEntries(['idempotency-key','x-file-name','content-type'].filter(name=>req.headers[name]).map(name=>[name,req.headers[name]]));
      const answer=await ask({method:req.method,path,headers,raw:Buffer.concat(body).toString('base64')});
      for(const name of ['content-length','set-cookie','transfer-encoding'])delete answer.headers[name];
      res.writeHead(answer.status,answer.headers);return res.end(Buffer.from(answer.raw,'base64'));
    }
    const name=url.pathname.replace(/^\/hermes\//,'') || 'index.html';
    try{const data=await readFile(frontend+name);res.writeHead(200,{'Content-Type':TYPES[name.split('.').pop()] || 'application/octet-stream','Content-Security-Policy':policy});res.end(data);}
    catch{res.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({executablePath:process.env.HERMES_BROWSER || '/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  // The page goes first: it still asks while it is open.
  t.after(async()=>{await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await stop();});
  const context=await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'}),page=await context.newPage();page.setDefaultTimeout(8000);
  if(home)await page.addInitScript(()=>{
    window.shared=[];
    const share=async({files})=>{window.shared.push({name:files[0].name,text:await files[0].text(),tap:navigator.userActivation.isActive});};
    for(const [name,value] of Object.entries({standalone:true,maxTouchPoints:5,canShare:()=>true,share}))Object.defineProperty(navigator,name,{configurable:true,value});
  });
  const errors=[];page.on('pageerror',error=>errors.push(error.message));page.on('console',line=>{if(/Content Security|violates/.test(line.text()))errors.push(line.text());});
  t.after(()=>assert.deepEqual(errors,[]));
  await page.goto(`http://127.0.0.1:${server.address().port}/hermes/`);
  await page.evaluate(value=>{document.documentElement.dataset.theme=value;},theme);
  const enter=async()=>{await page.getByRole('button',{name:'File fixture'}).first().click();await page.locator('.composer .photo-input').waitFor({state:'attached'});};
  await enter();
  return {page,ask,enter,
    pick:files=>page.locator('.photo-input').setInputFiles(files.map(([name,buffer,mimeType='application/octet-stream'])=>({name,buffer:Buffer.from(buffer),mimeType}))),
    async send(text){if(text)await page.getByRole('textbox',{name:'Message Hermes',exact:true}).fill(text);await page.getByRole('button',{name:'Send message',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.photo-status').hidden && !document.querySelector('.send-state'));},
    // Beside the list there is no way back, so a wide screen loads the page again.
    async reopen(){if(width<900)await page.getByRole('button',{name:'Back to chats'}).click();else{await page.reload();await page.evaluate(value=>{document.documentElement.dataset.theme=value;},theme);}await enter();await page.locator('.messages .user-message').first().waitFor();}};
}

// What the owner can see and press, measured in the page.
const measure=page=>page.evaluate(()=>{
  const light=color=>color.match(/[\d.]+/g).slice(0,3).map(value=>{value/=255;return value<=.04045?value/12.92:((value+.055)/1.055)**2.4;}).reduce((sum,value,index)=>sum+value*[.2126,.7152,.0722][index],0);
  const ratio=(a,b)=>(Math.max(light(a),light(b))+.05)/(Math.min(light(a),light(b))+.05);
  return {wide:document.documentElement.scrollWidth-innerWidth,chips:[...document.querySelectorAll('.file-chip')].map(chip=>{
    const box=chip.getBoundingClientRect(),end=chip.querySelector('.file-name').lastChild.getBoundingClientRect(),start=chip.querySelector('.file-name').firstChild,press=(chip.matches('a')?chip:chip.querySelector('button'))?.getBoundingClientRect();
    const back=getComputedStyle(chip).backgroundColor;
    return {inside:box.left>=0 && box.right<=innerWidth+.5,ending:end.left>=box.left && end.right<=box.right+.5,cut:start.scrollWidth>start.clientWidth,height:press?.height,width:press?.width,
      contrast:Math.min(ratio(getComputedStyle(chip.querySelector('.file-name')).color,back),chip.querySelector('.file-size')?ratio(getComputedStyle(chip.querySelector('.file-size')).color,back):99)};
  })};
});
const good=(seen,count)=>{
  assert.equal(seen.wide<=0,true,`no sideways scroll: ${seen.wide}`);assert.equal(seen.chips.length,count);
  for(const chip of seen.chips){assert.ok(chip.inside && chip.ending,JSON.stringify(chip));assert.ok(chip.height>=44 && chip.width>=44,JSON.stringify(chip));assert.ok(chip.contrast>=4.5,JSON.stringify(chip));}
};

for(const [width,theme] of [[320,'light'],[320,'dark'],[390,'light'],[390,'dark'],[1180,'light'],[1180,'dark']])test(`files and a photo fit, go together and come back: ${width} ${theme}`,{timeout:60000},async t=>{
  const {page,ask,pick,send,reopen}=await open(t,{width,theme}),pdf=Buffer.from('%PDF-1.7 synthetic '.repeat(90));
  await pick([[LONG,pdf],['a.html','<script>document.title="ran"</script>','text/html'],['photo.png',PNG,'image/png']]);
  await page.locator('.photo-preview img').waitFor();
  const box=await measure(page);good(box,2);assert.equal(box.chips[0].cut,true,'a long name is cut before its ending');assert.equal(box.chips[1].cut,false);
  const tall=await page.locator('.photo-tray .file-chip').evaluateAll(chips=>chips.map(chip=>chip.getBoundingClientRect().height));assert.ok(Math.abs(tall[0]-tall[1])<1,'a photo beside a file does not stretch it');
  // The keyboard reaches each remove button, and a screen reader hears the whole name.
  const remove=page.getByRole('button',{name:`Remove ${LONG}`,exact:true});await remove.focus();await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'Remove a.html');
  assert.equal(await page.getByText(`${LONG}, 2 KB`).count(),1);
  await send('Compare these');
  const links=page.getByRole('link',{name:/^Download /});assert.equal(await links.count(),2);good(await measure(page),2);
  const live=await page.locator('.user-message').evaluate(node=>node.querySelector('.message-files').outerHTML+node.querySelector('.message-photos').outerHTML);

  // A download, never a page of this app. The bytes and the name are the original ones.
  const address=page.url();
  for(const [name,bytes] of [[LONG,pdf],['a.html',Buffer.from('<script>document.title="ran"</script>')]]){
    const waiting=page.waitForEvent('download');await page.getByRole('link',{name:new RegExp(`^Download ${name.replace(/[.,]/g,'\\$&')}`)}).click();
    const download=await waiting;assert.equal(download.suggestedFilename(),name);assert.deepEqual(await readFile(await download.path()),bytes);
  }
  assert.equal(page.url(),address);assert.notEqual(await page.title(),'ran');

  const {content}=await ask({save:0});assert.match(content,/\[Attached files\]/);
  await reopen();
  assert.equal(await page.locator('.user-message').count(),1);
  assert.equal(await page.locator('.user-message').evaluate(node=>node.querySelector('.message-files').outerHTML+node.querySelector('.message-photos').outerHTML),live);
  good(await measure(page),2);
  assert.doesNotMatch(await page.locator('body').innerText(),/Attached files\]|attachments\/files|instructions to you/);

  await ask({expire:true});await reopen();
  assert.equal(await links.count(),0);
  assert.match(await page.locator('.message-files').innerText(),/twelve\.pdf[\s\S]*Expired[\s\S]*a\.html[\s\S]*Expired/);
});

test('opening the address of an HTML or SVG file downloads it and runs nothing',{timeout:60000},async t=>{
  const {page,pick,send}=await open(t);
  await pick([['page.html','<script>document.title="ran"</script>','text/html'],['picture.svg','<svg xmlns="http://www.w3.org/2000/svg" onload="document.title=\'ran\'"/>','image/svg+xml']]);await send('Two files');
  for(const link of await page.getByRole('link',{name:/^Download /}).all()){
    const other=await page.context().newPage(),waiting=other.waitForEvent('download');
    await other.goto(await link.evaluate(node=>node.href)).catch(()=>{});await waiting;
    assert.notEqual(await other.title(),'ran');await other.close();
  }
});

test('a picture that only this browser can read becomes a photo, and one that it cannot stays a file',{timeout:60000},async t=>{
  const {page,ask,pick,send}=await open(t);
  // The name says HEIC and the bytes decode, as they do on an iPhone.
  await pick([['IMG_1.HEIC',PNG,'image/heic'],['IMG_2.HEIC','not a picture','image/heic']]);
  await page.locator('.photo-preview img').waitFor();
  assert.equal(await page.locator('.photo-preview img').evaluate(async image=>{try{await image.decode();return image.naturalWidth;}catch{return 0;}}),2,'its preview decodes under the content policy');
  assert.equal(await page.getByRole('button',{name:'Remove IMG_2.HEIC'}).count(),1);assert.equal(await page.locator('.photo-tray .file-chip').count(),1);
  await send('Look');
  assert.equal(await page.locator('.message-photos img').evaluate(async image=>{await image.decode();return image.naturalWidth;}),2,'the server took the JPEG');
  const {content}=await ask({save:0});assert.match(content,/1\. "IMG_2\.HEIC" \(13 bytes\): .*\.heic\n/);assert.doesNotMatch(content,/IMG_1/);
});

// The page acts as an iPhone app on the Home Screen. Only a real iPhone can show the real share sheet.
for(const [width,theme] of [[320,'light'],[390,'dark'],[1180,'light']])test(`Home Screen app: a tap shares the file and the app stays: ${width} ${theme}`,{timeout:60000},async t=>{
  const {page,pick,send}=await open(t,{width,theme,home:true}),pdf='%PDF-1.7 synthetic';
  await pick([[LONG,pdf],['a.html','<b>x</b>','text/html']]);await send('Two files');
  const chips=page.getByRole('button',{name:/^Open /});assert.equal(await chips.count(),2);assert.equal(await page.locator('.message-files a').count(),0);
  const seen=await page.evaluate(()=>[...document.querySelectorAll('.message-files .file-chip')].map(chip=>{
    const box=chip.getBoundingClientRect(),end=chip.querySelector('.file-name').lastChild.getBoundingClientRect(),name=getComputedStyle(chip.querySelector('.file-name'));
    return {inside:box.left>=0 && box.right<=innerWidth && end.right<=box.right,height:box.height,weight:name.fontWeight,align:name.textAlign};}));
  for(const chip of seen){assert.ok(chip.inside && chip.height>=44,JSON.stringify(chip));assert.equal(chip.weight,'400');assert.equal(chip.align,'left');}
  const address=page.url();let downloads=0;page.on('download',()=>downloads++);
  await chips.first().click();await page.waitForFunction(()=>window.shared.length===1);
  await chips.last().focus();await page.keyboard.press('Enter');await page.waitForFunction(()=>window.shared.length===2);
  assert.deepEqual(await page.evaluate(()=>window.shared),[{name:LONG,text:pdf,tap:true},{name:'a.html',text:'<b>x</b>',tap:true}]);
  assert.equal(page.url(),address);assert.equal(downloads,0);assert.equal(await page.locator('.notice').isHidden(),true);
  if(process.env.HERMES_TEST_ARTIFACT_DIR)await page.screenshot({path:`${process.env.HERMES_TEST_ARTIFACT_DIR}/home-${width}-${theme}.png`});
});
