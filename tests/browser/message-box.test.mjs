// The approved message box: plus, text, short model name, round send button. Real UI, synthetic server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
const waitFor=async(check,message)=>{for(let i=0;i<80 && !check();i++)await tick();assert.ok(check(),message);};
const models=[{id:'claude-opus-5.6',provider:'copilot',label:'claude-opus-5.6',reasoning_efforts:['low','high']},{id:'gpt-5.5',provider:'copilot',label:'gpt-5.5',reasoning_efforts:[]}];

async function open(options={available:true,default:{model:'claude-opus-5.6',provider:'copilot'},models}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document;
  win.EventSource=class {addEventListener(){}close(){}};
  const app=await mountApp(doc,{clear(){},async request(path){
    if(path==='/auth/me')return {user:{id:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'}],total:1};
    if(path.includes('/messages'))return {items:[],offset:0,total:0,run:null,last_run:null};
    if(path.endsWith('/model-options'))return options;
    return {items:[]};
  }},win);
  await waitFor(()=>doc.querySelector('.session-row'),'list opens');doc.querySelector('.session-row').click();await waitFor(()=>doc.querySelector('.composer .photo-input'),'chat opens');await tick();
  return {doc,win,$:selector=>doc.querySelector(selector),
    label(kind){const node=doc.querySelector(kind==='effort'?'.pick.effort':'.pick:not(.effort)');return node && !node.hidden?node.querySelector('span').textContent:null;},
    choose(name,value){const select=doc.querySelector(`select[aria-label="${name}"]`);select.value=value;select.dispatchEvent(new win.Event('change',{bubbles:true}));},
    type(value){const box=doc.querySelector('.composer textarea');box.value=value;box.dispatchEvent(new win.Event('input',{bubbles:true}));},end(){app.destroy();win.close();}};
}

test('the model shows by its short name, and the native list keeps the full names',async()=>{
  const h=await open();try{
    await waitFor(()=>h.label('model'),'picker shows');assert.equal(h.label('model'),'Opus 5.6');assert.equal(h.label('effort'),'Effort');
    assert.deepEqual([...h.$('select[aria-label=Model]').options].map(option=>option.textContent),['Default — claude-opus-5.6','claude-opus-5.6 (copilot)','gpt-5.5 (copilot)']);
    h.choose('Model','0');h.choose('Reasoning effort','high');assert.equal(h.label('effort'),'High');
    h.choose('Model','1');assert.equal(h.label('model'),'GPT-5.5');assert.equal(h.label('effort'),null,'a model without levels has no effort choice');
  }finally{h.end();}
});
test('without a usable model list there is no empty picker',async()=>{
  const h=await open({available:false});try{await tick();assert.equal(h.label('model'),null);assert.equal(h.label('effort'),null);assert.ok(h.$('.pick'),'the picker is there, but hidden');}finally{h.end();}
});
test('focus on the model does not move the box, and a choice opens it',async()=>{
  const h=await open();try{
    await waitFor(()=>h.label('model'),'picker shows');const row=()=>h.$('.composer').hasAttribute('data-row');assert.equal(row(),true);
    h.$('select[aria-label=Model]').dispatchEvent(new h.win.Event('focusin',{bubbles:true}));assert.equal(row(),true,'the native list opens where it was pressed');
    h.choose('Model','0');assert.equal(row(),false,'effort can be chosen next');
  }finally{h.end();}
});
test('plus comes first, and the send button is strong only when there is something to send',async()=>{
  const h=await open();try{
    const ready=()=>h.$('.composer').hasAttribute('data-ready');assert.equal(ready(),false);h.type('Hello');assert.equal(ready(),true);h.type('  ');assert.equal(ready(),false);
    const bottom=h.$('.composer-bottom');assert.equal(bottom.firstElementChild,h.$('.composer button[aria-label="Add photos or files"]'));assert.ok(bottom.lastElementChild.matches('.send'));
  }finally{h.end();}
});

test('without field-sizing, a saved draft gets its full height when the chat opens and when the editor closes',async()=>{
  const h=await open();try{
    // Like a browser: text has a height only when it is in the page.
    Object.defineProperty(h.win.HTMLTextAreaElement.prototype,'scrollHeight',{configurable:true,get(){return this.isConnected?this.closest('.editor-dialog')?600:this.value.split('\n').length*24+20:0;}});
    const box=()=>h.$('.composer textarea'),press=name=>[...h.doc.querySelectorAll('button')].find(node=>(node.getAttribute('aria-label') || node.textContent)===name).click();
    h.type('One\nTwo\nThree');assert.equal(box().style.height,'92px');
    press('Back to chats');await waitFor(()=>h.$('.session-row'),'list opens');h.$('.session-row').click();await waitFor(()=>h.$('.composer .photo-input'),'chat opens again');await tick();
    assert.equal(box().value,'One\nTwo\nThree');assert.equal(box().style.height,'92px','sized without a key or a tap');
    press('Expand editor');const editor=h.$('.editor-dialog textarea');editor.value='One\nTwo';editor.dispatchEvent(new h.win.Event('input',{bubbles:true}));
    h.$('.editor-dialog').dispatchEvent(new h.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(box().style.height,'68px','sized for the box, not for the editor');
  }finally{h.end();}
});
