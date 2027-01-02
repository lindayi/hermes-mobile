// Older messages load near the top. Real UI, synthetic server and scroll sizes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,20));
const failure=status=>Object.assign(new Error('Synthetic failure'),{status});
const HEIGHT=20,VIEW=500;

async function open(count) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document;
  const rows=Array.from({length:count},(_,i)=>({id:i+1,role:i%2?'assistant':'user',content:`Saved ${i+1}`,timestamp:100+i})),server={asked:[],hold:null,fail:null};
  const app=await mountApp(doc,{clear(){},async request(path){
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'}],total:1};
    if(path.startsWith('/sessions/s/messages')){
      const query=new URL(path,'https://x').searchParams,limit=Number(query.get('limit') || 100);
      if(query.get('latest')==='true')return {items:rows.slice(-limit),offset:Math.max(0,count-limit),total:count,run:null};
      server.asked.push(Number(query.get('offset')));if(server.hold)await server.hold;if(server.fail)throw failure(server.fail);
      const offset=Number(query.get('offset'));return {items:rows.slice(offset,offset+limit),offset,total:count};
    }
    return {items:[]};
  }},win);
  doc.querySelector('.session-row').click();await tick();await tick();
  const messages=doc.querySelector('.messages'),size={top:0,view:VIEW};
  const height=()=>messages.querySelectorAll('.message').length*HEIGHT;
  Object.defineProperty(messages,'scrollHeight',{configurable:true,get:()=>Math.max(size.view,height())});
  Object.defineProperty(messages,'clientHeight',{configurable:true,get:()=>size.view});
  Object.defineProperty(messages,'scrollTop',{configurable:true,get:()=>size.top,set(value){size.top=Math.max(0,Math.min(value,height()-size.view));}});
  const h={doc,win,messages,size,server,button:()=>[...doc.querySelectorAll('button')].find(node=>node.textContent==='Load older messages'),
    count:()=>messages.querySelectorAll('.message').length,note:()=>doc.querySelector('.older-note'),
    pause(){let release;server.hold=new Promise(resolve=>{release=resolve;});return ()=>{server.hold=null;release();};},
    async moved(top){size.top=top;messages.dispatchEvent(new win.Event('scroll'));await tick();},
    async wheel(top){messages.dispatchEvent(new win.Event('wheel'));await h.moved(top);},
    end(){app.destroy();win.close();}};
  await h.moved(height()-VIEW);return h;
}

test('nearing the top loads one page at a time and keeps the reading position',async()=>{
  const h=await open(350);try{
    assert.equal(h.count(),100);await h.wheel(1100);assert.deepEqual(h.server.asked,[],'still far from the top');
    const release=h.pause();await h.wheel(900);assert.deepEqual(h.server.asked,[150],'two screens before the top');await h.wheel(400);await h.wheel(300);await h.wheel(200);assert.deepEqual(h.server.asked,[150],'one request');
    release();await tick();assert.equal(h.count(),200);assert.equal(h.size.top,200+100*HEIGHT,'the same message is on screen');
    await tick();assert.deepEqual(h.server.asked,[150],'and nothing more until the reader comes near again');
    await h.wheel(300);await tick();await h.wheel(300);await tick();assert.deepEqual(h.server.asked,[150,50,0]);
    assert.equal(h.count(),350);assert.equal(h.button(),undefined);await h.wheel(100);await h.wheel(0);assert.equal(h.server.asked.length,3,'nothing older is left');
  }finally{h.end();}
});

test('a chat that was only opened, resized or moved by the app loads nothing',async()=>{
  const h=await open(130);try{
    await h.moved(100);await h.moved(0);assert.deepEqual(h.server.asked,[],'no reader has scrolled');
    // A tap can make the app move the chat, for example to show what it opened.
    const message=h.messages.querySelector('.message');for(const name of ['touchstart','pointerdown','click'])message.dispatchEvent(new h.win.Event(name,{bubbles:true}));
    await h.moved(1600);await h.moved(100);assert.deepEqual(h.server.asked,[],'a tap is not scrolling');
    await h.wheel(1500);await h.wheel(1600);assert.deepEqual(h.server.asked,[],'scrolling down is not a request');
    h.messages.dispatchEvent(new h.win.Event('wheel'));h.size.view=1900;await h.moved(100);assert.deepEqual(h.server.asked,[],'a taller window lowers the position by itself');
    assert.ok(h.button(),'the button is still there');h.button().click();await tick();assert.deepEqual(h.server.asked,[30-30]);assert.equal(h.count(),130);
  }finally{h.end();}
});

test('a short window also starts two of its own screens before the top',async()=>{
  const h=await open(350);try{
    h.size.view=250;await h.moved(1700);await h.wheel(700);assert.deepEqual(h.server.asked,[]);await h.wheel(450);assert.deepEqual(h.server.asked,[150]);
  }finally{h.end();}
});

test('the way to older messages is a quiet line that says when it loads',async()=>{
  const h=await open(350);try{
    const line=h.button();assert.equal(line.className,'older-messages','not a boxed button');assert.equal(line.querySelector('svg'),null);line.focus();
    const release=h.pause();line.click();await tick();
    const said=[...h.doc.querySelectorAll('[role=status].sr-only')].find(node=>node.textContent==='Loading older messages…');
    assert.ok(said,'a screen reader hears it without moving the focus');assert.equal(h.messages.contains(said),false);
    assert.equal(line.textContent,'Loading older messages…');assert.ok(line.querySelector('.progress-ring'));assert.equal(line.getAttribute('aria-busy'),'true');
    release();await tick();assert.equal(h.button(),line,'the same line says what it does again');assert.equal(line.querySelector('svg'),null);assert.equal(line.hasAttribute('aria-busy'),false);assert.equal(said.isConnected,true);assert.equal(said.textContent,'');
    h.server.fail=503;await h.wheel(300);assert.equal(h.button(),line,'also after a failure');
  }finally{h.end();}
});

test('an error stops the loading until the reader uses the button',async()=>{
  const h=await open(350);try{
    h.server.fail=503;await h.wheel(300);assert.deepEqual(h.server.asked,[150]);assert.match(h.note().textContent,/could not be loaded/);assert.equal(h.count(),100);
    await h.wheel(200);await h.wheel(100);await h.wheel(0);assert.equal(h.server.asked.length,1,'no retries by itself');
    h.button().click();await tick();assert.equal(h.server.asked.length,2);await h.wheel(300);await h.wheel(100);assert.equal(h.server.asked.length,2,'the button failed too');
    h.server.fail=null;h.button().click();await tick();assert.equal(h.count(),200);assert.equal(h.note(),null);
    await h.wheel(300);await tick();assert.equal(h.count(),300,'it works again');
  }finally{h.end();}
});

test('an expired session and a chat that was left end it',async()=>{
  let h=await open(350);try{h.server.fail=401;await h.wheel(300);await tick();assert.equal(h.doc.querySelector('.app-shell'),null);}finally{h.end();}
  h=await open(350);try{
    const release=h.pause();await h.wheel(300);h.doc.querySelector('[data-view=scheduled]').click();await tick();h.server.fail=503;release();await tick();
    assert.equal(h.note(),null);assert.equal(h.server.asked.length,1);
  }finally{h.end();}
});

test('a first failure of the button also stops the loading by itself',async()=>{
  const h=await open(350);try{
    h.server.fail=503;h.button().click();await tick();assert.deepEqual(h.server.asked,[150]);assert.match(h.note()?.textContent || '',/could not be loaded/);
    await h.wheel(300);await h.wheel(200);await h.wheel(0);assert.equal(h.server.asked.length,1,'only the button tries again');
    h.server.fail=null;h.button().click();await tick();assert.equal(h.count(),200);assert.equal(h.note(),null);
    await h.wheel(300);await tick();assert.equal(h.count(),300,'then scrolling loads again');
  }finally{h.end();}
});
