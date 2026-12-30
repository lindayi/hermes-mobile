// A signed-in page renews the browser's existing push registration. Synthetic browser and server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const require=createRequire('/usr/local/lib/hermes-agent/package.json');
const {JSDOM}=require('jsdom');
async function setup(request,configure) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://lindayi.me/hermes/'});configure(dom.window);
  return {doc:dom.window.document,app:await mountApp(dom.window.document,{request,clear(){}},dom.window)};
}
const click=(doc,text)=>{const el=[...doc.querySelectorAll('button')].find(el=>el.textContent.trim()===text || el.getAttribute('aria-label')===text);assert.ok(el,`control ${text} exists`);el.click();};

const tick=()=>new Promise(resolve=>setTimeout(resolve,15));
const defaults=()=>({revision:0,enabled:true,categories:{completion:true,approval:true,attention:true,scheduled:true,operational:true},hide_details:false});
async function open(options={}) {
  const device={permission:'granted',subscribed:true,prompts:0,created:0,...options.device};
  const server={user:'u',preferences:defaults(),register:async()=>({}),...options.server},calls=[];
  const subscription={endpoint:'https://push.example/existing',toJSON:()=>({endpoint:'https://push.example/existing',keys:{auth:'a',p256dh:'b'}})};
  const app=await setup(async(path,options={})=>{
    calls.push({path,method:options.method || 'GET',body:options.body,user:server.user});
    if(path==='/auth/me'){if(!server.user)throw Object.assign(new Error('Sign in'),{status:401});return {user:{id:server.user,status:'ready'}};}
    if(path==='/push/key')return {public_key:'AQID'};
    if(path==='/push/subscriptions')return server.register();
    if(path==='/push/preferences'){
      if(options.method==='PUT'){
        if(options.body.revision!==server.preferences.revision)throw Object.assign(new Error('Changed'),{status:409});
        server.preferences={...options.body,revision:options.body.revision+1};
      }
      const result=structuredClone(server.preferences);await server.preferencesHold;return result;
    }
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat'}],total:1};
    return {items:[]};
  },win=>{
    win.Notification={get permission(){return device.permission;},requestPermission:async()=>{device.prompts++;return device.permission;}};
    win.PushManager=class {};
    win.navigator.serviceWorker={ready:Promise.resolve({pushManager:{
      getSubscription:async()=>device.subscribed?subscription:null,
      subscribe:async()=>{device.created++;device.subscribed=true;return subscription;}}})};
  });
  const posts=()=>calls.filter(call=>call.path==='/push/subscriptions');
  return {...app,device,server,calls,posts,subscription};
}
const master=doc=>doc.querySelector('.push-master-switch');

test('page start registers the existing browser subscription once without prompting',async()=>{
  const h=await open();await tick();
  assert.deepEqual(h.posts().map(call=>[call.method,call.body]),[['POST',h.subscription.toJSON()]]);
  click(h.doc,'Settings');await tick();
  assert.equal(master(h.doc).getAttribute('aria-checked'),'true');
  assert.match(h.doc.body.textContent,/Notifications are enabled\./);
  assert.equal(h.posts().length,1,'Settings reuses the confirmed registration');
  assert.deepEqual([h.device.prompts,h.device.created],[0,0]);h.app.destroy();
});

for(const [name,options] of Object.entries({
  'permission is not granted':{device:{permission:'default'}},
  'the browser has no subscription':{device:{subscribed:false}},
  'notifications are off for this device':{server:{preferences:{...defaults(),enabled:false,revision:3}}},
}))test(`page start registers nothing when ${name}`,async()=>{
  const h=await open(options);await tick();click(h.doc,'Settings');await tick();
  assert.deepEqual(h.posts(),[]);assert.deepEqual([h.device.prompts,h.device.created],[0,0]);
  assert.equal(master(h.doc).getAttribute('aria-checked'),'false');h.app.destroy();
});

test('a failed renewal leaves the app open, says so and can be repaired from Settings',async()=>{
  const h=await open({server:{register:async()=>{throw Object.assign(new Error('Unavailable'),{status:503});}}});await tick();
  assert.match(h.doc.body.textContent,/Synthetic chat/);
  click(h.doc,'Settings');await tick();
  assert.equal(master(h.doc).getAttribute('aria-checked'),'false');
  assert.match(h.doc.body.textContent,/not registered with Hermes/);
  assert.doesNotMatch(h.doc.body.textContent,/Notifications are enabled/);
  assert.equal(h.posts().length,1,'a failed renewal is not repeated without a tap');
  h.server.register=async()=>({});click(h.doc,'Enable notifications');await tick();
  assert.equal(master(h.doc).getAttribute('aria-checked'),'true');
  assert.match(h.doc.body.textContent,/Notifications enabled\./);assert.equal(h.device.created,0);h.app.destroy();
});

test('a refused endpoint is not reported as a preference change made elsewhere',async()=>{
  const h=await open({server:{register:async()=>{throw Object.assign(new Error('Subscription unavailable'),{status:409});}}});await tick();
  click(h.doc,'Settings');await tick();click(h.doc,'Enable notifications');await tick();
  assert.match(h.doc.body.textContent,/Could not change notifications\. Subscription unavailable/);
  assert.doesNotMatch(h.doc.body.textContent,/changed elsewhere/);
  assert.equal(master(h.doc).getAttribute('aria-checked'),'false');h.app.destroy();
});

test('a slow renewal never delays the app and Settings waits for the server answer',async()=>{
  let finish;const h=await open({server:{register:()=>new Promise(resolve=>{finish=resolve;})}});await tick();
  assert.match(h.doc.body.textContent,/Synthetic chat/);
  click(h.doc,'Settings');await tick();
  assert.notEqual(master(h.doc).getAttribute('aria-checked'),'true');assert.equal(master(h.doc).disabled,true);
  finish({});await tick();
  assert.equal(master(h.doc).getAttribute('aria-checked'),'true');assert.equal(h.posts().length,1);h.app.destroy();
});

test('a renewal from an earlier account neither registers nor confirms the next one',async()=>{
  const finish=[];const h=await open({server:{register:()=>new Promise((resolve,reject)=>finish.push({resolve,reject}))}});await tick();
  assert.equal(finish.length,1);
  h.server.user='other';await h.app.start();await tick();
  assert.deepEqual(h.posts().map(call=>call.user),['u','other'],'the new sign-in renews for itself');
  finish[0].resolve({});await tick();click(h.doc,'Settings');await tick();
  assert.notEqual(master(h.doc).getAttribute('aria-checked'),'true','the old answer confirms nothing');
  finish[1].reject(Object.assign(new Error('Unavailable'),{status:503}));await tick();
  assert.equal(master(h.doc).getAttribute('aria-checked'),'false');h.app.destroy();
});

for(const departure of ['destroy','another account'])test(`a preference read crossing ${departure} never registers with the old answer`,async()=>{
  let release;const h=await open({server:{preferencesHold:new Promise(resolve=>{release=resolve;})}});await tick();
  if(departure==='destroy')h.app.destroy();
  else{h.server.user='other';h.server.preferences.enabled=false;await h.app.start();}
  release();await tick();assert.deepEqual(h.posts(),[]);h.app.destroy();
});

test('choices the server carried over from the previous sign-in are shown and kept',async()=>{
  const carried={...defaults(),revision:7,enabled:false,hide_details:true};
  const h=await open();h.server.register=async()=>{h.server.preferences=carried;return {preferences:carried};};
  h.server.preferences=defaults();await h.app.start();await tick();click(h.doc,'Settings');await tick();
  assert.equal(master(h.doc).getAttribute('aria-checked'),'false','a disabled master stays disabled');
  click(h.doc,'Enable notifications');await tick();
  assert.equal(master(h.doc).getAttribute('aria-checked'),'true');
  assert.deepEqual(h.server.preferences,{...carried,enabled:true,revision:8});h.app.destroy();
});

test('Enable after a failed renewal builds on carried-over choices in one tap',async()=>{
  const carried={...defaults(),revision:7,enabled:false,hide_details:true};
  const h=await open({server:{register:async()=>{throw Object.assign(new Error('Unavailable'),{status:503});}}});await tick();
  click(h.doc,'Settings');await tick();
  h.server.register=async()=>{h.server.preferences=carried;return {preferences:carried};};
  click(h.doc,'Enable notifications');await tick();
  assert.equal(master(h.doc).getAttribute('aria-checked'),'true');
  assert.deepEqual(h.server.preferences,{...carried,enabled:true,revision:8});
  assert.equal(h.doc.querySelector('input[name=hide_details]').checked,true);h.app.destroy();
});
