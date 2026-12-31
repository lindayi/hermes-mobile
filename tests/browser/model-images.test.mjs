// Images from the model. Real UI, synthetic server and pictures.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const waitFor=async(check,message)=>{for(let i=0;i<60 && !check();i++)await tick();assert.ok(check(),message);};
const base64=bytes=>Buffer.from(bytes).toString('base64');
const PNG=`data:image/png;base64,${base64([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,13,0x49,0x48,0x44,0x52,0,0,0,1])}`;
const JPEG=`data:image/jpeg;base64,${base64([0xff,0xd8,0xff,0xe0,0,16,0x4a,0x46,0x49,0x46,0,1])}`;
const GIF=`data:image/gif;base64,${base64(Buffer.from('GIF89a synthetic pixels'))}`;
const WEBP=`data:image/webp;base64,${base64(Buffer.from('RIFF1234WEBPVP8 synthetic'))}`;
const ANSWER='Here is the **chart**.\n\nMEDIA:/home/person/private_folder/chart one.png\n\nAnd again: MEDIA:/tmp/second.webp.';

async function open(snapshot) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,streams=[],copied=[];
  win.EventSource=class {constructor(){this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){}};
  Object.defineProperty(win.navigator,'clipboard',{configurable:true,value:{writeText:async text=>{copied.push(text);}}});
  const app=await mountApp(doc,{clear(){},async request(path){
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'}],total:1};
    if(path.startsWith('/sessions/s/messages'))return {offset:0,total:2,...snapshot};
    return {items:[]};
  }},win);
  doc.querySelector('.session-row').click();await waitFor(()=>doc.querySelector('.messages') && (!snapshot.run || doc.querySelector('.live-message')),'chat opens');await tick();
  let id=100;
  return {doc,win,copied,images:()=>[...doc.querySelectorAll('.messages img')],body:()=>doc.querySelector('.assistant-message .markdown'),
    async copy(){doc.querySelector('.assistant-message [aria-label="Copy message"]').click();await tick();return copied.at(-1);},
    async emit(name,data){streams.at(-1).on[name]({data:JSON.stringify(data),lastEventId:String(++id)});await tick();},
    key(target,key){target.dispatchEvent(new win.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));},
    end(){app.destroy();win.close();}};
}
const saved=(content,extra={})=>open({items:[{id:1,role:'user',content:'Draw'},{id:2,role:'assistant',content,...extra}],run:null});

test('both sides find the same paths',async()=>{
  const {mediaPaths}=await import('../../frontend/model-images.mjs');
  const cases=JSON.parse(readFileSync(new URL('../fixtures/media_references.json',import.meta.url),'utf8'));
  assert.deepEqual(cases.map(item=>mediaPaths(item.text)),cases.map(item=>item.paths));
});

test('a long run of spaces is read once',async()=>{
  const {mediaPaths}=await import('../../frontend/model-images.mjs'),started=performance.now();
  assert.deepEqual(mediaPaths(`MEDIA:/a${' '.repeat(1000000)}`),['/a']);assert.deepEqual(mediaPaths(`MEDIA:/a${' \t'.repeat(500000)}/b.png`),['/a']);
  assert.ok(performance.now()-started<1000);
});

test('a named image is shown from an address without its path',async()=>{
  const h=await saved(ANSWER);try{
    assert.deepEqual(h.images().map(node=>node.getAttribute('src')),['/hermes/app-api/sessions/s/messages/2/images/0','/hermes/app-api/sessions/s/messages/2/images/1']);
    assert.doesNotMatch(h.doc.querySelector('.messages').innerHTML,/private_folder|MEDIA:|second\.webp/);
    assert.equal(h.body().textContent,'Here is the chart.And again: .');
    for(const image of h.images()){assert.ok(image.alt);assert.equal(image.getAttribute('loading'),'lazy');assert.ok(image.closest('button.model-image').getAttribute('aria-label'));}
    assert.equal(await h.copy(),'Here is the **chart**.\n\n[Image]\n\nAnd again: [Image].');
  }finally{h.end();}
});

test('a finished live answer shows what the reopened chat shows',async()=>{
  const reopened=await saved(ANSWER),expected=reopened.body().innerHTML,copy=await reopened.copy();reopened.end();
  const h=await open({items:[],run:{id:'r1',session_id:'s',status:'running',input:'Draw',created_at:100}});try{
    await h.emit('delta',{text:ANSWER,observed_at:110});assert.equal(h.images().length,0,'nothing loads before the answer is saved');
    await h.emit('done',{status:'completed',output:ANSWER,updated_at:140});
    const output=h.doc.querySelector('.live-message .message-body');
    assert.equal(output.innerHTML.replaceAll('/messages/journal%3Ar1%3Aassistant/','/messages/2/'),expected);
    h.doc.querySelector('.live-message [aria-label="Copy message"]').click();await tick();assert.equal(h.copied.at(-1),copy);
  }finally{h.end();}
});

test('an image that cannot be loaded becomes a short note',async()=>{
  const h=await saved(ANSWER);try{
    h.images()[0].dispatchEvent(new h.win.Event('error'));
    assert.equal(h.images().length,1);const note=h.doc.querySelector('.model-image-note');
    assert.equal(note.textContent,'This image is not available.');assert.doesNotMatch(h.body().innerHTML,/private_folder/);
  }finally{h.end();}
});

test('code keeps its text and only an answer shows images',async()=>{
  const text='Use `MEDIA:/tmp/a.png` like this:\n\n```\nMEDIA:/tmp/a.png\n```\n\n- item\n\n  ~~~\n  ![x](data:image/png;base64,AAAA)\n  ~~~\n\nMEDIA:/tmp/a.png';
  const h=await saved(text);try{
    assert.equal(h.images().length,1);assert.equal(h.images()[0].getAttribute('src'),'/hermes/app-api/sessions/s/messages/2/images/0');
    assert.deepEqual([...h.doc.querySelectorAll('.markdown code')].map(node=>node.textContent),['MEDIA:/tmp/a.png','MEDIA:/tmp/a.png','![x](data:image/png;base64,AAAA)']);
    assert.equal(await h.copy(),text.replace(/MEDIA:\/tmp\/a\.png$/,'[Image]'));
  }finally{h.end();}
  const user=await open({items:[{id:1,role:'user',content:`MEDIA:/tmp/a.png ![x](${PNG})`}],run:null});try{
    assert.equal(user.images().length,0);assert.match(user.doc.querySelector('.user-message').textContent,/MEDIA:\/tmp\/a\.png/);
  }finally{user.end();}
});

test('the Markdown form of a named image keeps its label',async()=>{
  const h=await saved('![Sales by month](MEDIA:/tmp/sales.png) and **MEDIA:/tmp/b_c_d.png**\n\n| Plot |\n|---|\n| MEDIA:/tmp/cell.png |');try{
    assert.deepEqual(h.images().map(node=>node.alt),['Sales by month','Image from Hermes','Image from Hermes']);
    assert.ok(h.doc.querySelector('strong .model-image') && h.doc.querySelector('td .model-image'));assert.doesNotMatch(h.body().textContent,/MEDIA|!\[/);
    assert.match(await h.copy(),/^\[Image: Sales by month\] and \*\*\[Image\]\*\*/);
  }finally{h.end();}
});

test('embedded pictures of the four types are shown; other types and sizes are not',async()=>{
  const h=await saved([PNG,JPEG,GIF,WEBP].map((url,i)=>`![Picture ${i}](${url})`).join('\n\n'));try{
    assert.deepEqual(h.images().map(node=>node.getAttribute('src')),[PNG,JPEG,GIF,WEBP]);assert.equal(h.images()[1].alt,'Picture 1');
    assert.equal(await h.copy(),[0,1,2,3].map(i=>`[Image: Picture ${i}]`).join('\n\n'));
  }finally{h.end();}
  const svg=`data:image/svg+xml;base64,${base64(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))}`;
  const refused=[svg,'data:image/svg+xml,%3Csvg%3E',svg.replace('svg+xml','png'),`${PNG}${'AAAA'.repeat(800000)}`,'data:image/png,plain',PNG.replace('png','bmp'),PNG+'!'];
  const bad=await saved(refused.map(url=>`![x](${url})`).join('\n\n'));try{
    assert.equal(bad.images().length,0);assert.equal(bad.doc.querySelectorAll('.model-image-note').length,refused.length);
    assert.equal(bad.doc.querySelectorAll('.messages svg:not(.ui-icon)').length,0);assert.doesNotMatch(bad.body().textContent,/base64|data:/);
  }finally{bad.end();}
});

test('a remote image stays a link, so opening a chat contacts nobody',async()=>{
  const h=await saved('![Logo](https://example.com/logo.png) ![](https://example.com/two.png) <img src="https://example.com/x.png">');try{
    assert.equal(h.images().length,0);const links=[...h.body().querySelectorAll('a')];
    assert.deepEqual(links.slice(0,2).map(node=>[node.textContent,node.getAttribute('href')]),[['Logo','https://example.com/logo.png'],['https://example.com/two.png','https://example.com/two.png']]);
    assert.ok(links.every(node=>node.rel==='noopener noreferrer'));assert.equal(h.body().textContent.startsWith('Logo'),true);
  }finally{h.end();}
});

test('a tap opens the full-size view, and closing it gives focus back',async()=>{
  const h=await saved('![Sales](MEDIA:/tmp/sales.png)');try{
    const image=()=>h.doc.querySelector('.model-image'),view=()=>h.doc.querySelector('.image-view'),shell=h.doc.querySelector('.app-shell');
    image().focus();image().click();assert.ok(view());assert.equal(view().getAttribute('role'),'dialog');assert.equal(view().getAttribute('aria-modal'),'true');
    assert.equal(view().getAttribute('aria-label'),'Sales');assert.equal(view().querySelector('img').getAttribute('src'),h.images()[0].getAttribute('src'));
    const close=view().querySelector('button');assert.equal(close.getAttribute('aria-label'),'Close image');assert.equal(h.doc.activeElement,close);assert.ok(shell.hasAttribute('inert'));
    h.key(close,'Tab');assert.equal(h.doc.activeElement,close);
    h.key(close,'Escape');assert.equal(view(),null);assert.equal(h.doc.activeElement,image());assert.equal(shell.hasAttribute('inert'),false);
    image().click();view().querySelector('button').click();assert.equal(view(),null);assert.equal(h.doc.activeElement,image());
    image().click();view().querySelector('img').dispatchEvent(new h.win.Event('error'));assert.match(view().textContent,/not available/);
    h.doc.querySelector('[data-view=scheduled]').click();await tick();assert.equal(view(),null,'leaving the chat closes it');assert.equal(shell.hasAttribute('inert'),false);
  }finally{h.end();}
});

test('an answer that is only a picture still folds its steps',async()=>{
  const h=await open({items:[{id:1,role:'user',content:'Draw',timestamp:10},{id:2,role:'tool',name:'terminal',content:'done',timestamp:20},{id:3,role:'assistant',content:'MEDIA:/tmp/a.png',timestamp:30}],run:null});
  try{assert.equal(h.doc.querySelectorAll('.turn-fold').length,1);assert.equal(h.images().length,1);}finally{h.end();}
});

test('hostile answers stay quick',async()=>{
  const {renderMarkdown}=await import('../../frontend/markdown.mjs'),{messageImages,mediaPaths}=await import('../../frontend/model-images.mjs');
  const doc=new JSDOM('').window.document;
  for(const text of ['MEDIA:/'.repeat(60000),'MEDIA:/a '+'b '.repeat(200000),'!['.repeat(100000),'![x](data:image/png;base64,'.repeat(20000),'[![a]('.repeat(40000),'media:'.repeat(60000)]){
    const started=performance.now();renderMarkdown(doc,text,messageImages(text,{address:String,show:()=>doc.createElement('i')}));mediaPaths(text);
    assert.ok(performance.now()-started<3000,`${text.slice(0,20)} took ${Math.round(performance.now()-started)}ms`);
  }
});
