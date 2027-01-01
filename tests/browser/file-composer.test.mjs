// Files in the message box and in sent messages. Real UI, synthetic server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';
import {fileSize,nameParts} from '../../frontend/attached-files.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const settle=async()=>{for(let i=0;i<4;i++)await tick();};
const problem=(status,code='')=>Object.assign(new Error('Synthetic refusal'),{status,code});
const MIB=1024*1024;
const idOf=number=>String(number).padStart(32,'0');

async function open({history=[],run=null,steering=false,post=body=>({id:'r1',session_id:'s1',input:body.input,idempotency_key:body.idempotency_key,status:'completed',created_at:100}),upload,storage={},home=null,bytes}={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document;
  const s={uploads:[],posts:[],deletes:[],queued:[],steered:[],stored:new Map(),history,urls:new Set()};
  win.EventSource=class {addEventListener(){}close(){}};
  if(home){
    s.shared=[];s.reads=[];
    for(const [name,value] of Object.entries({standalone:true,maxTouchPoints:5,canShare:data=>data.files.length===1,share:async data=>{s.shared.push(data.files[0]);await home.share?.(s.shared.length);},...home.navigator}))
      Object.defineProperty(win.navigator,name,{configurable:true,value});
  }
  win.URL.createObjectURL=file=>{const url=`blob:${file.name}#${s.urls.size}`;s.urls.add(url);return url;};win.URL.revokeObjectURL=url=>s.urls.delete(url);
  for(const [key,value] of Object.entries(storage))win.sessionStorage.setItem(key,value);
  // The same key is the same upload, as on the real server.
  const store=(kind,options)=>{
    const key=options.headers['Idempotency-Key'],name=options.headers['X-File-Name'];
    if(!s.stored.has(key))s.stored.set(key,{id:idOf(s.stored.size+1),kind,status:'pending',size:options.rawBody.size,...(name===undefined?{}:{name:decodeURIComponent(name)})});
    return {...s.stored.get(key)};
  };
  const app=await mountApp(doc,{clear(){},async request(path,options={}){
    if(path==='/auth/me')return {user:{id:'u',status:'ready'}};
    if(options.blob){s.reads.push({path,signal:options.signal});return bytes?bytes(s.reads.length,options.signal):new win.Blob(['%PDF synthetic']);}
    if(path.startsWith('/sessions?'))return {items:[{id:'s1',title:'Chat one'}],total:1};
    if(path.includes('/messages'))return {items:s.history,run};
    if(path.endsWith('/controls'))return {steering,attempts:[]};
    if(path.endsWith('/steer')){s.steered.push(options.body);return {status:'accepted_unconfirmed',...options.body};}
    if(options.method==='DELETE'){s.deletes.push(path);return {released:true};}
    const route=/^\/sessions\/s1\/(files|attachments)$/.exec(path)?.[1];
    if(route){
      s.uploads.push({route,headers:{...options.headers},file:options.rawBody});
      const metadata=store(route==='files'?'file':'photo',options);
      return upload?upload(metadata,s.uploads.length):metadata;
    }
    if(path==='/runs'){
      s.posts.push(options.body);const reply=await post(options.body,s.posts.length);
      const attachments=(options.body.attachments || []).map(id=>({...[...s.stored.values()].find(item=>item.id===id),status:'bound'}));
      return {...reply,...(attachments.length?{attachments,attachment_ids:options.body.attachments}:{})};
    }
    if(path.startsWith('/runs/'))return run || {id:'r1',session_id:'s1',status:'completed'};
    if(path.includes('/queue') && options.method==='POST')s.queued.push(options.body);
    return {items:[]};
  }},win);
  const named=name=>[...doc.querySelectorAll('button,a')].find(el=>(el.getAttribute('aria-label') || el.textContent.trim())===name && !el.closest('[hidden]'));
  const h={...s,s,doc,win,named,box:()=>doc.querySelector('textarea[name=message]'),
    click(name){const el=named(name);assert.ok(el,name);el.click();return el;},
    type(text){const el=h.box();el.value=text;el.dispatchEvent(new win.Event('input',{bubbles:true}));},
    file:(name,body='synthetic',type='')=>new win.File([body],name,{type}),
    pick(...files){const input=doc.querySelector('.photo-input');Object.defineProperty(input,'files',{configurable:true,value:files});input.dispatchEvent(new win.Event('change'));},
    chips:(where='.photo-tray')=>[...doc.querySelectorAll(`${where} .file-chip`)].map(node=>node.querySelector('.file-name').title),
    previews:()=>doc.querySelectorAll('.photo-tray .photo-preview').length,
    status:()=>{const node=doc.querySelector('.photo-status');return node.hidden?'':node.textContent;},
    journal:()=>win.sessionStorage.getItem('hermes:u:attempt:s1'),
    async enter(){doc.querySelector('.session-row').click();await settle();},async leave(){h.click('Sessions');await tick();},
    end(){app.destroy();win.close();}};
  await h.enter();return h;
}
const using=(name,options,run)=>test(name,async()=>{const h=await open(options);try{await run(h);}finally{h.end();}});

test('a name is cut in the middle, so its ending stays',()=>{
  for(const [name,tail] of [['quarterly-figures-final.pdf','inal.pdf'],['archive.tar.gz','.tar.gz'],['a long name without an ending','n ending'],
    ['.a-long-hidden-settings-file','ngs-file'],['report.averyveryverylongending','ngending'],['Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467} at the lake.jpeg','lake.jpeg']]){
    const [start,end]=nameParts(name);assert.equal(start+end,name);assert.equal(end,tail);
  }
  for(const name of ['a.pdf','README','report.pdf'])assert.deepEqual(nameParts(name),[name,'']);
  // A combined emoji is one letter and is never cut in two.
  const family='\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
  assert.equal(nameParts(`${family.repeat(20)}.txt`)[1],`${family.repeat(4)}.txt`);
});

test('a size is short and never zero for a file with content',()=>{
  assert.deepEqual([1,2,1023,1024,1500,820*1024,1023.9*1024,1.44*MIB,25*MIB].map(fileSize),
    ['1 byte','2 bytes','1023 bytes','1 KB','1 KB','820 KB','1.0 MB','1.4 MB','25.0 MB']);
  for(const value of [null,undefined,-1,NaN,'12'])assert.equal(fileSize(value),'');
});

using('the plus button takes photos and any file',{},async h=>{
  const button=h.named('Add photos or files'),input=h.doc.querySelector('.photo-input');
  assert.equal(button,h.doc.querySelector('.composer-bottom').firstElementChild,'it keeps its place');
  assert.equal(button.title,'Add up to four photos or files');
  assert.equal(input.hasAttribute('accept'),false);assert.equal(input.multiple,true);assert.equal(input.getAttribute('aria-label'),'Add photos or files');
});

using('a file goes to its own route with its name, and the message names it',{},async h=>{
  const name='r\u00e9sum\u00e9 "final" \u{1F4C8}.pdf';
  h.pick(h.file(name,'x'.repeat(3000)),h.file('a.png','png','image/png'),h.file('page.html','<b>','text/html'),h.file('b.webp','webp'));
  assert.deepEqual(h.chips(),[name,'page.html']);assert.equal(h.previews(),2);
  assert.match(h.doc.querySelector('.file-chip').textContent,/3 KB/);
  assert.ok(h.named(`Remove ${name}`));assert.ok(h.named('Remove photo 1'));assert.ok(h.named('Remove photo 2'),'photos are counted without the files');
  h.type('Check these');h.click('Send message');
  assert.deepEqual(h.chips('.user-message'),[name,'page.html'],'the message has them at once');assert.deepEqual(h.chips(),[]);
  await settle();
  assert.deepEqual(h.uploads.map(item=>item.route),['files','attachments','files','attachments']);
  assert.deepEqual(h.uploads.map(item=>item.headers['X-File-Name']),[encodeURIComponent(name),undefined,'page.html',undefined]);
  assert.equal(new Set(h.uploads.map(item=>item.headers['Idempotency-Key'])).size,4);
  assert.deepEqual(h.posts.map(({idempotency_key:_,...body})=>body),[{session_id:'s1',input:'Check these',attachments:[1,2,3,4].map(idOf)}],'nothing but the IDs goes with the run');
  const links=[...h.doc.querySelectorAll('.user-message a.file-chip')];
  assert.deepEqual(links.map(link=>link.getAttribute('href')),[1,3].map(number=>`/hermes/app-api/sessions/s1/files/${idOf(number)}`));
  assert.ok(links.every(link=>link.hasAttribute('download') && !link.target));
  assert.equal(links[0].getAttribute('aria-label'),`Download ${name}, 3 KB`);
  assert.equal(h.doc.querySelectorAll('.user-message .message-photos img').length,2);
  assert.equal(h.status(),'');assert.equal(h.journal(),null);assert.deepEqual(h.deletes,[]);assert.equal(h.s.urls.size,0);
});

using('a message with files only has a short text of its own',{},async h=>{
  h.pick(h.file('a.zip'));h.click('Send message');await settle();
  h.pick(h.file('a.zip'),h.file('a.png','png','image/png'));h.click('Send message');await settle();
  h.pick(h.file('a.png','png','image/png'));h.click('Send message');await settle();
  assert.deepEqual(h.posts.map(body=>body.input),['Please look at the attached file(s).','Please look at the attached file(s).','Please describe the attached image(s), including any visible text.']);
});

using('a fifth attachment is refused, whatever its kind',{},async h=>{
  h.pick(h.file('a.png','png','image/png'),h.file('b.png','png','image/png'),h.file('c.txt'),h.file('d.txt'));
  assert.equal(h.previews(),2);assert.equal(h.chips().length,2);
  for(const extra of [h.file('e.txt'),h.file('e.png','png','image/png')]){
    h.pick(extra);assert.equal(h.status(),'Choose no more than four photos and files for each message.');
    assert.equal(h.previews(),2);assert.deepEqual(h.chips(),['c.txt','d.txt']);
  }
  h.click('Remove c.txt');await tick();assert.deepEqual(h.chips(),['d.txt']);
  h.pick(h.file('e.txt'));assert.deepEqual(h.chips(),['d.txt','e.txt']);assert.equal(h.status(),'');
});

using('an empty file and a file that is too large are named and not added',{},async h=>{
  const large=h.file('video.mov');Object.defineProperty(large,'size',{value:25*MIB+1});
  const fits=h.file('fits.bin');Object.defineProperty(fits,'size',{value:25*MIB});
  h.pick(large,h.file('empty.txt',''),fits);
  assert.deepEqual(h.chips(),['fits.bin']);
  assert.equal(h.status(),'video.mov was not added. A file can be 25 MiB at most. empty.txt was not added. It is empty.');
  assert.equal(h.uploads.length,0);
});

using('a lost upload reply keeps text and files, and the retry uses the same key',
  {upload(metadata,count){if(count===2)throw new Error('Reply lost');return metadata;}},async h=>{
  h.pick(h.file('a.txt'),h.file('b.txt'));h.type('Keep me');h.click('Send message');await settle();
  assert.equal(h.posts.length,0);assert.equal(h.box().value,'Keep me');assert.deepEqual(h.chips(),['a.txt','b.txt']);
  assert.match(h.status(),/^Message was not sent\. Your text and attachments are retained\./);assert.equal(h.journal(),null);
  h.click('Send message');await settle();
  assert.equal(h.uploads.length,3,'the first file is not sent again');
  assert.equal(h.uploads[1].headers['Idempotency-Key'],h.uploads[2].headers['Idempotency-Key']);
  assert.equal(h.s.stored.size,2);assert.deepEqual(h.posts.map(body=>body.attachments),[[idOf(1),idOf(2)]]);
});

for(const status of [413,507])using(`a ${status} answer to an upload keeps text and files`,{upload(){throw problem(status);}},async h=>{
  h.pick(h.file('a.txt'));h.type('Keep me');h.click('Send message');await settle();
  assert.equal(h.posts.length,0);assert.equal(h.box().value,'Keep me');assert.deepEqual(h.chips(),['a.txt']);assert.match(h.status(),/Synthetic refusal/);
  assert.equal(h.doc.querySelectorAll('.messages .user-message').length,0);
});

using('a refused run gives the files back, ready to be removed',{post(){throw problem(503,'photos_disabled_before_admission');}},async h=>{
  h.pick(h.file('a.txt'));h.type('Keep me');h.click('Send message');await settle();
  assert.deepEqual(h.chips(),['a.txt']);assert.equal(h.box().value,'Keep me');
  h.click('Remove a.txt');await tick();
  assert.deepEqual(h.chips(),[]);assert.deepEqual(h.deletes,[`/sessions/s1/files/${idOf(1)}`]);
});

test('an uncertain message keeps its files after a reload, and is repeated unchanged',async()=>{
  const first=await open({post(){throw new Error('Reply lost');}});let saved,body;
  try{
    first.pick(first.file('notes.txt','x'.repeat(2048)),first.file('a.png','png','image/png'));first.type('Once');first.click('Send message');await settle();
    assert.match(first.status(),/outcome is uncertain\. Your text and attachments are retained/);assert.equal(first.named('Remove notes.txt').disabled,true);
    first.pick(first.file('new.txt'));first.click('Send message');await settle();
    assert.match(first.status(),/Retry the original text and attachments unchanged/);assert.equal(first.posts.length,1);
    saved=first.journal();body=first.posts[0];
    await first.leave();assert.deepEqual(first.deletes,[]);await first.enter();assert.deepEqual(first.chips(),['notes.txt']);
  }finally{first.end();}
  const second=await open({storage:{'hermes:u:attempt:s1':saved,'hermes:u:draft:s1':'Once'}});
  try{
    assert.deepEqual(second.chips(),['notes.txt']);assert.equal(second.previews(),1);assert.match(second.doc.querySelector('.photo-tray .file-chip').textContent,/2 KB/);
    assert.deepEqual(second.chips('.user-message'),['notes.txt']);assert.equal(second.named('Remove notes.txt').disabled,true);
    second.click('Send message');await settle();
    assert.deepEqual(second.posts,[body]);assert.equal(second.uploads.length,0);assert.equal(second.journal(),null);
  }finally{second.end();}
});

test('leaving during an upload releases it, and the files are still there',async()=>{
  let finish;const h=await open({upload:metadata=>new Promise(resolve=>{finish=()=>resolve(metadata);})});
  try{
    h.pick(h.file('a.txt'));h.type('Later');h.click('Send message');await tick();assert.match(h.status(),/Uploading file 1 of 1/);
    await h.leave();finish();await settle();
    assert.deepEqual(h.deletes,[`/sessions/s1/files/${idOf(1)}`]);assert.equal(h.posts.length,0);
    await h.enter();assert.deepEqual(h.chips(),['a.txt']);assert.equal(h.box().value,'Later');
    h.click('Send message');await tick();finish();await settle();
    assert.notEqual(h.uploads[0].headers['Idempotency-Key'],h.uploads[1].headers['Idempotency-Key']);assert.deepEqual(h.posts[0].attachments,[idOf(2)]);
  }finally{h.end();}
});

using('during a run a file is not sent as guidance, and a failed upload queues nothing',{run:{id:'r9',session_id:'s1',status:'running',input:'First',created_at:1},steering:true,upload(){throw problem(507);}},async h=>{
  h.pick(h.file('a.txt'));h.type('Look');h.click('Choose how to send');
  const guide=h.named('Guide'),why=h.doc.getElementById(guide.getAttribute('aria-describedby'));
  assert.equal(guide.disabled,true);assert.equal(why.textContent,'Only text can be sent to this run');
  h.click('Queue');await tick();
  assert.match(h.status(),/^Message was not queued\. Your text and attachments are kept\./);
  assert.deepEqual(h.chips(),['a.txt']);assert.equal(h.box().value,'Look');
  h.click('Remove a.txt');await tick();h.click('Choose how to send');
  assert.equal(h.named('Guide').disabled,false,'text alone can be sent again');
  assert.deepEqual([h.queued,h.steered,h.posts],[[],[],[]]);
});

const saved=(attachments,extra={})=>({id:1,role:'user',content:'Saved text',run_id:'r1',timestamp:1,attachments,...extra});
using('a saved message shows its files as downloads, and an expired one by name',{history:[
  saved([{id:idOf(7),kind:'photo',status:'bound'},{id:idOf(8),kind:'file',name:'<img src=x onerror=alert(1)>.html',size:10,status:'bound'},{id:idOf(9),kind:'file',name:'old.zip',status:'expired'}],{session_id:'earlier/part'}),
  {...saved([{id:'../../etc',kind:'file',name:'bad.txt',size:1,status:'bound'},{id:idOf(6),kind:'file',size:2,status:'bound'}]),id:2,run_id:'r2'}]},async h=>{
  const [first,second]=h.doc.querySelectorAll('.messages .user-message');
  assert.equal(first.querySelectorAll('.message-photos img').length,1,'only the photo is a picture');
  const [live,expired]=first.querySelectorAll('.file-chip');
  assert.equal(live.getAttribute('href'),`/hermes/app-api/sessions/earlier%2Fpart/files/${idOf(8)}`);
  assert.equal(live.querySelector('.file-name').title,'<img src=x onerror=alert(1)>.html');
  assert.equal(expired.tagName,'DIV');assert.match(expired.textContent,/old\.zip/);assert.match(expired.textContent,/Expired/);
  const [bad,unnamed]=second.querySelectorAll('.file-chip');
  assert.equal(bad.hasAttribute('href'),false);assert.equal(unnamed.getAttribute('aria-label'),'Download File, 2 bytes');
});

// An iPhone app on the Home Screen has one window. A link to a file replaces it, with no way back.
const two=[saved([{id:idOf(7),kind:'file',name:'report.pdf',size:14,status:'bound'},{id:idOf(8),kind:'file',name:'notes.txt',size:3,status:'bound'}])];
const noticed=h=>{const node=h.doc.querySelector('.notice');return node.hidden?'':node.textContent;};
const named=(name,message='')=>Object.assign(new Error(message || name),{name});
const atHome=(name,options,run)=>using(`Home Screen app: ${name}`,{history:two,home:{},...options},run);

atHome('a tap gives the file to the share sheet and never follows a link',{},async h=>{
  assert.equal(h.doc.querySelectorAll('.message-files a,.message-files [href]').length,0,'a long press finds no link either');
  const chip=h.click('Open report.pdf, 14 bytes');assert.equal(chip.tagName,'BUTTON');
  assert.match(noticed(h),/Getting report\.pdf/);await settle();
  assert.deepEqual(h.s.reads.map(item=>item.path),[`/sessions/s1/files/${idOf(7)}`]);
  assert.deepEqual(h.s.shared.map(file=>[file.name,file.size]),[['report.pdf',14]]);
  assert.equal(noticed(h),'');
});
atHome('closing the share sheet is not an error, and the file opens again',{home:{share(){throw named('AbortError');}}},async h=>{
  h.click('Open report.pdf, 14 bytes');await settle();assert.equal(noticed(h),'');
  h.click('Open report.pdf, 14 bytes');await settle();assert.equal(h.s.shared.length,2);
});
atHome('a file that took too long asks for a second tap and is not read again',{home:{share(count){if(count===1)throw named('NotAllowedError');}}},async h=>{
  h.click('Open report.pdf, 14 bytes');await settle();
  assert.match(noticed(h),/report\.pdf is ready\. Tap it again/);assert.doesNotMatch(noticed(h),/[Pp]asskey/);
  h.click('Open report.pdf, 14 bytes');assert.equal(h.s.shared.length,2,'at once, while the tap still counts');await settle();
  assert.equal(h.s.reads.length,1);assert.equal(noticed(h),'');
});
let held;
atHome('a second tap while it loads reads nothing twice, and another file takes over',{bytes:(count,signal)=>count===1?new Promise((resolve,reject)=>{held=resolve;signal.addEventListener('abort',()=>reject(named('AbortError')));}):'x'},async h=>{
  h.click('Open report.pdf, 14 bytes');h.click('Open report.pdf, 14 bytes');await tick();assert.equal(h.s.reads.length,1);
  h.click('Open notes.txt, 3 bytes');await settle();
  assert.equal(h.s.reads[0].signal.aborted,true);assert.deepEqual(h.s.shared.map(file=>file.name),['notes.txt']);assert.equal(noticed(h),'');
});
atHome('leaving the chat stops it, and no sheet opens later',{bytes:()=>new Promise(resolve=>{held=resolve;})},async h=>{
  h.click('Open report.pdf, 14 bytes');await tick();await h.leave();
  assert.equal(h.s.reads[0].signal.aborted,true);assert.equal(noticed(h),'');
  held('late');await settle();assert.equal(h.s.shared.length,0);assert.equal(noticed(h),'');
});
for(const [what,options,words] of [
  ['an expired file',{bytes(){throw problem(404);}},/Synthetic refusal/],
  ['a lost connection',{bytes(){throw Object.assign(new Error('Cannot connect to Hermes.'),{status:0});}},/Cannot connect/],
  ['a failed share',{home:{share(){throw named('DataError');}}},/report\.pdf could not be opened/],
  ['a device that shares no files',{home:{navigator:{canShare:()=>false}}},/cannot open files from this app.*Safari/],
  ['an old device without sharing',{home:{navigator:{canShare:undefined,share:undefined}}},/cannot open files from this app.*Safari/],
])atHome(`${what} gets a plain message`,options,async h=>{
  h.click('Open report.pdf, 14 bytes');await settle();
  assert.match(noticed(h),words);assert.equal(h.doc.querySelector('.notice').classList.contains('error'),true);assert.ok(h.box(),'the chat stays open');
});
atHome('an ended session asks for a sign-in',{bytes(){throw problem(401);}},async h=>{
  h.click('Open report.pdf, 14 bytes');await settle();assert.match(noticed(h),/session expired/);assert.equal(h.box(),null);
});
test('Home Screen app: a chat shown from memory keeps its files in place, but they wait for the fresh view',async()=>{
  const {createChatMemory}=await import('../../frontend/chat-memory.mjs');
  const h=await open({history:two,home:{}});
  try{
    const memory=createChatMemory(h.doc);memory.keep('u','s1',h.doc.querySelector('.messages'));
    const chips=[...memory.view('u','s1').querySelectorAll('button.file-chip')];
    assert.equal(chips.length,2);assert.ok(chips.every(chip=>chip.disabled));
  }finally{h.end();}
});
for(const [what,navigator] of [['a browser tab on a phone',{standalone:false}],['an installed app on a computer',{maxTouchPoints:0}]])
  using(`${what} keeps the normal download`,{history:two,home:{navigator}},async h=>{
    assert.equal(h.doc.querySelectorAll('.message-files a[download]').length,2);assert.equal(h.doc.querySelectorAll('.message-files button').length,0);
  });

using('Activity does not show the path of a file that the agent opens',{history:[
  {id:1,role:'user',content:'Read it',timestamp:1},
  {id:2,role:'assistant',content:'',timestamp:2,tool_calls:[['read_file',{path:`/state/attachments/files/${'0a1b2c3d'.repeat(4)}.pdf`}],['terminal',{command:`du -h /state/attachments/files/${'0a1b2c3d'.repeat(4)}.pdf`}]]
    .map(([name,args],index)=>({id:`c${index}`,function:{name,arguments:JSON.stringify(args)}}))},
  {id:3,role:'assistant',content:'Done',timestamp:3}]},async h=>{
  assert.deepEqual([...h.doc.querySelectorAll('.tool-line')].map(node=>node.textContent),['Read a file (result not known)','Ran a command (result not known)']);
  assert.doesNotMatch(h.doc.querySelector('.messages').textContent,/attachments|0a1b2c3d/);
});

test('a sent message and the same message from history look equal',async()=>{
  const h=await open();
  try{
    h.pick(h.file('a.txt'),h.file('b.png','png','image/png'));h.type('Saved text');h.click('Send message');await settle();
    const live=[...h.doc.querySelectorAll('.user-message :is(.message-photos,.message-files)')].map(node=>node.outerHTML);assert.equal(live.length,2);
    h.s.history.push(saved([...h.s.stored.values()].map(item=>({...item,status:'bound'})),{session_id:'s1'}));
    await h.leave();await h.enter();
    assert.deepEqual([...h.doc.querySelectorAll('.user-message :is(.message-photos,.message-files)')].map(node=>node.outerHTML),live);
  }finally{h.end();}
});

using('a HEIC picture that the browser cannot read goes as a file',{},async h=>{
  h.pick(h.file('IMG_1.HEIC'),h.file('two','x','image/heif'));assert.deepEqual(h.chips(),['IMG_1.HEIC','two']);assert.equal(h.status(),'');
  h.click('Send message');await settle();
  assert.deepEqual(h.uploads.map(item=>[item.route,item.headers['X-File-Name']]),[['files','IMG_1.HEIC'],['files','two']]);assert.equal(h.s.urls.size,0);
});

for(const early of [false,true])test(`a HEIC picture that the browser can read goes as a JPEG photo${early?', also when Send comes first':''}`,async()=>{
  const h=await open();let decode;
  try{
    h.win.createImageBitmap=()=>new Promise(resolve=>{decode=()=>resolve({width:4096,height:1024,close(){}});});
    const sizes=[];h.win.HTMLCanvasElement.prototype.getContext=function(){return {drawImage:(...args)=>sizes.push(args.slice(1))};};
    h.win.HTMLCanvasElement.prototype.toBlob=function(done,type){done(new h.win.Blob(['jpeg'],{type}));};
    h.pick(h.file('IMG_1.heic','heic','image/heic'),h.file('a.txt'));
    if(!early){decode();await tick();assert.equal(h.previews(),1);assert.deepEqual(h.chips(),['a.txt']);}
    h.type('Look');h.click('Send message');await tick();
    if(early){assert.equal(h.uploads.length,0,'the upload waits for the picture');decode();}
    await settle();
    assert.deepEqual(h.uploads.map(item=>[item.route,item.file.name,item.file.type]),[['attachments','IMG_1.jpg','image/jpeg'],['files','a.txt','']]);
    assert.deepEqual(sizes,[[0,0,2048,512]]);assert.deepEqual(h.posts[0].attachments,[idOf(1),idOf(2)]);assert.equal(h.s.urls.size,0);
  }finally{h.end();}
});
