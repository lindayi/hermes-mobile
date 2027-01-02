// Scheduled, Settings, details and answers as in the approved mock-up. Real UI, synthetic server.
import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountApp} from '../../frontend/ui.mjs';

const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const tick=()=>new Promise(resolve=>setTimeout(resolve,15));
const words=node=>node?.textContent.replace(/[\s\u202f]+/g,' ').trim();
// Afternoon, so that "4 h ago" is the same day at any hour that the test runs.
mock.timers.enable({apis:['Date'],now:new Date(2027,0,2,15,0)});
const now=Math.floor(Date.now()/1000),soon=new Date((now+7200)*1000).toISOString().replace('Z','000+00:00');
const results=()=>[{id:'n2',title:'Fare dropped',body:'The fare was **$704**.\n\nMore text.',created_at:now-14400,read:false,session_id:'s'},{id:'n1',title:'Morning briefing',body:'Two meetings today.',created_at:now-50000,read:false},{id:'n0',title:'Backup finished',body:'One file was locked.',created_at:now-200000,read:true}];
const jobs=[{id:'j1',name:'Flight watch',prompt:'Check fares.',schedule:{kind:'cron',expr:'0 */6 * * *'},enabled:true,next_run_at:soon,last_run_at:new Date((now-3600)*1000).toISOString(),last_status:'ok'},
  {id:'j2',name:'Photo backup',prompt:'Copy.',schedule:{kind:'cron',expr:'30 2 * * 0'},enabled:true,next_run_at:soon,last_status:'error'},{id:'j3',name:'Minutes',prompt:'Read.',schedule:{kind:'cron',expr:'0 9 1 * *'},enabled:false,last_status:'ok'}];

async function open(view,answers={}) {
  const dom=new JSDOM('<div id="app"></div>',{url:'https://fixture.test/hermes/',pretendToBeVisual:true}),win=dom.window,doc=win.document,calls=[],streams=[];
  win.EventSource=class {constructor(){this.on={};streams.push(this);}addEventListener(name,fn){this.on[name]=fn;}close(){}};
  const app=await mountApp(doc,{clear(){},async request(path,options={}){
    calls.push(`${options.method || 'GET'} ${path}`);
    for(const [start,value] of Object.entries(answers))if(path.startsWith(start) && !options.method)return typeof value==='function'?value(path):value;
    if(path==='/auth/me')return {user:{id:'owner',role:'owner',status:'ready'}};
    if(path.startsWith('/sessions?'))return {items:[{id:'s',title:'Synthetic chat',source:'whatsapp',updated_at:now}],total:1,unread_results:2};
    if(path.includes('/messages'))return {items:[],offset:0,total:0,run:null,last_run:null};
    if(path==='/inbox')return {items:results(),read_count:1,unread_count:2};
    if(path==='/jobs')return {items:jobs};
    if(path==='/inbox/read-all')return {ok:true,updated:2};
    return {items:[],complete:true};
  }},win);
  const named=name=>[...doc.querySelectorAll('button')].find(node=>(node.getAttribute('aria-label') || words(node))===name);
  const h={doc,win,calls,named,$:name=>doc.querySelector(name),all:name=>[...doc.querySelectorAll(name)],tab:()=>doc.querySelector('[data-view=scheduled]'),
    block:name=>[...doc.querySelectorAll('.session-group')].find(node=>!node.hidden && words(node.querySelector('h2'))===name),
    async press(name){const node=named(name);assert.ok(node,`no button ${name}`);node.click();await tick();},
    async emit(name,data){streams.at(-1).on[name]({data:JSON.stringify(data),lastEventId:String(Math.random())});await tick();},
    end(){app.destroy();win.close();}};
  await tick();if(view==='chat'){doc.querySelector('.session-row').click();for(let i=0;i<4;i++)await tick();}
  else if(view){(view==='Scheduled'?h.tab():named(view)).click();for(let i=0;i<3;i++)await tick();}
  return h;
}

test('results are in two blocks, New and Read, each with its own action and a preview and age per result',async()=>{
  const h=await open('Scheduled');try{
    const fresh=h.block('New'),old=h.block('Read');
    assert.deepEqual([...fresh.querySelectorAll('.inbox-item')].map(node=>node.dataset.inboxId),['n2','n1']);assert.deepEqual([...old.querySelectorAll('.inbox-item')].map(node=>node.dataset.inboxId),['n0']);
    assert.ok(fresh.contains(h.named('Mark all read')));assert.ok(old.contains(h.named('Clear read')));assert.equal(words(h.named('Clear read')),'Clear');
    assert.equal(words(h.$('[data-inbox-id=n2] .row-preview')),'The fare was $704. More text.');assert.equal(words(h.$('[data-inbox-id=n2] time')),'4 h ago');
    assert.equal(h.$('[data-inbox-id=n2] .inbox-dismiss').hidden,true);assert.equal(h.$('[data-inbox-id=n0] .inbox-dismiss').hidden,false);
  }finally{h.end();}
});
test('opening a result keeps its place and counts it as read, and Mark all read moves the rest',async()=>{
  const h=await open('Scheduled');try{
    assert.equal(h.tab().getAttribute('aria-label'),'Scheduled, 2 new results');const card=h.$('[data-inbox-id=n2]');
    card.querySelector('summary').click();await tick();assert.ok(h.block('New').contains(card));assert.ok(card.classList.contains('read'));assert.equal(words(h.tab().querySelector('.nav-count')),'1');
    await h.press('Mark all read');assert.equal(h.block('New'),undefined);assert.deepEqual([...h.block('Read').querySelectorAll('.inbox-item')].map(node=>node.dataset.inboxId),['n2','n1','n0']);
    assert.equal(h.$('[data-inbox-id=n2]'),card);assert.equal(card.querySelector('details').open,true);assert.equal(h.tab().querySelector('.nav-count'),null);assert.equal(h.tab().getAttribute('aria-label'),'Scheduled');
  }finally{h.end();}
});
test('Clear is there after the first result is read, and Mark all read keeps the newest first',async()=>{
  const item=(id,age,read)=>({id,title:id,body:'Text.',created_at:now-age,read}),ids=h=>[...h.block('Read').querySelectorAll('.inbox-item')].map(node=>node.dataset.inboxId);
  const unread=await open('Scheduled',{'/inbox':{items:[item('a',10,false),item('b',20,false)],read_count:0,unread_count:2}});try{
    assert.equal(unread.block('Read'),undefined);unread.$('[data-inbox-id=a] summary').click();await tick();
    assert.ok(unread.block('Read').contains(unread.named('Clear read')));assert.equal(unread.named('Clear read').disabled,false);
  }finally{unread.end();}
  const mixed=await open('Scheduled',{'/inbox':{items:[item('a',10,true),item('b',20,false),item('c',30,true),item('d',40,false)],read_count:2,unread_count:2}});try{
    mixed.$('[data-inbox-id=d] summary').focus();await mixed.press('Mark all read');assert.deepEqual(ids(mixed),['a','b','c','d']);
    assert.equal(mixed.doc.activeElement,mixed.$('[data-inbox-id=d] summary'));
  }finally{mixed.end();}
});
test('a notice of an approval is not counted as a new result',async()=>{
  const notice={id:'n9',title:'Approval',body:'Text.',created_at:now-5,read:false,approval_id:'a',run_id:'r',request_id:'q'};
  const h=await open('Scheduled',{'/inbox':{items:[notice,...results()],read_count:1,unread_count:2}});try{
    h.$('[data-inbox-id=n9] summary').click();await tick();assert.equal(words(h.tab().querySelector('.nav-count')),'2');
    h.$('[data-inbox-id=n2] summary').click();await tick();assert.equal(words(h.tab().querySelector('.nav-count')),'1');
  }finally{h.end();}
});
test('the Scheduled tab shows the number of new results from the session list too',async()=>{
  const h=await open();try{assert.equal(words(h.tab().querySelector('.nav-count')),'2');assert.equal(h.calls.some(call=>call.includes('/inbox')),false);}finally{h.end();}
});
test('jobs use the same block, say what matters in words and give each fact once',async()=>{
  const h=await open('Scheduled');try{
    const lines=[...h.block('Jobs').querySelectorAll('.job-card')].map(node=>words(node.querySelector('.job-facts')));
    assert.deepEqual(lines,['Every 6 hours · Next in 2 h','Last run failed · Sundays at 2:30 AM · Next in 2 h','Monthly on the 1st at 9:00 AM · Paused']);
    assert.equal(words(h.$('.job-card .row-problem')),'Last run failed');assert.equal(h.all('.job-card[data-paused]').length,1);
    assert.doesNotMatch(words(h.$('#main')),/Invalid Date|Server-defined|Last outcome|\bok\b/);
    const body=words(h.$('.job-body'));assert.match(body,/Check fares\./);assert.match(body,/Last run worked/);assert.match(body,/0 \*\/6 \* \* \*/);assert.doesNotMatch(body,/Next/);
    const top=h.$('.page-top');assert.ok(top.contains(h.named('New job')));assert.ok(top.contains(h.named('Refresh')));assert.ok(h.named('New job').querySelector('svg'));
  }finally{h.end();}
});
test('the title row and an open search field are one part that stays in place',async()=>{
  const h=await open();try{const top=h.$('.page-top');assert.ok(top.querySelector('h1'));assert.ok(top.contains(h.$('#conversation-search')));assert.equal(top.contains(h.$('.session-list')),false);}finally{h.end();}
});
const security={'/devices':{items:[{id:'d1',label:'iPhone Safari',current:true},{id:'d2',label:'iPad Safari',created_at:now}]},'/passkeys':{items:[{id:'p1',label:'iCloud Keychain',created_at:now}]},'/members':{items:[{id:'owner',display_name:'Owner',role:'owner'},{id:'m',display_name:'Mom',role:'member',status:'ready'}]},'/invites':{items:[]}};
test('Settings is in groups with rows that open, and has Back',async()=>{
  const h=await open('Settings',security);try{
    const rows=name=>[...h.block(name).querySelectorAll('.setting')].map(node=>words(node.querySelector('.setting-name')));
    assert.deepEqual(rows('App'),['Appearance','Notifications']);assert.deepEqual(rows('Security'),['Devices','Passkeys','Recovery codes']);assert.deepEqual(rows('People'),['Members','Invite someone']);
    const devices=h.$('[data-section=devices]');assert.equal(devices.open,false);assert.deepEqual(['.setting-name','small','.setting-value'].map(name=>words(devices.querySelector(`summary ${name}`))),['Devices','iPhone Safari (this device), iPad Safari','2']);
    assert.ok(devices.contains(h.named('Revoke all devices')));assert.ok(h.$('[data-section=passkeys]').contains(h.named('Add a passkey')));assert.ok(h.named('Sign out'));
    assert.ok(h.$('.page-top').contains(h.named('Back to Sessions')));await h.press('Back to Sessions');assert.equal(words(h.$('h1')),'Sessions');
  }finally{h.end();}
});
test('a part of Settings that failed to load says so in its own row',async()=>{
  const h=await open('Settings',{...security,'/devices':()=>{throw new Error('Synthetic offline');}});try{
    assert.match(words(h.$('[data-section=devices] summary')),/Synthetic offline/);assert.equal(words(h.$('[data-section=passkeys] .setting-value')),'1');
  }finally{h.end();}
});
test('session details are rows of a label and a value, without internal names',async()=>{
  const h=await open('chat',{'/sessions/s/telemetry':{model:'claude-opus-5.6',provider:'copilot',context:{used_tokens:38200,limit_tokens:200000,source:'last_request'},metadata:{source:'web_run_selection',freshness:'last_run'},usage:{input_tokens:98765,output_tokens:1234}}});try{
    await h.press('Session details');const rows=Object.fromEntries(h.all('.session-facts>div').map(node=>[words(node.querySelector('dt')),words(node.querySelector('dd'))]));
    assert.equal(rows.Model,'Opus 5.6, last message');assert.equal(rows['Context used'],'38,200 of 200,000 tokens, last request');assert.equal(rows['Started in'],'WhatsApp');assert.equal(rows['Tokens in total'],'98,765 in, 1,234 out');
    assert.doesNotMatch(words(h.$('[role=dialog]')),/last_request|web_run_selection|Source|Observed/);
  }finally{h.end();}
});
test('session details say where the session started when only its own data has that',async()=>{
  const h=await open('chat',{'/sessions?':{items:[{id:'s',title:'Opened from a notification',updated_at:now}],total:1},'/sessions/s/telemetry':{started_in:'whatsapp'}});try{
    await h.press('Session details');assert.deepEqual(h.all('.session-facts>div').map(words),['Started inWhatsApp']);
  }finally{h.end();}
});
test('Copy and a short time are below an answer, live and reopened, and no strip repeats the approval card',async()=>{
  const below=(h,answer)=>{const foot=answer.querySelector(':scope > .message-foot');assert.ok(foot);assert.ok(answer.querySelector('.markdown').compareDocumentPosition(foot)&4);assert.ok(foot.querySelector('.message-copy'));
    const time=foot.querySelector('time');assert.match(words(time),/^\d{1,2}:\d\d [AP]M$/);assert.match(time.title,/20\d\d/);assert.equal(answer.querySelector('.message-author time,.message-author button'),null);};
  const stamp=Math.floor(new Date().setHours(12,0,0,0)/1000);
  const saved=await open('chat',{'/sessions/s/messages':{items:[{id:1,role:'user',content:'Ask',timestamp:stamp},{id:2,role:'assistant',content:'Answer',timestamp:stamp}],offset:0,total:2,run:null}});
  try{below(saved,saved.$('.assistant-message'));assert.ok(saved.$('.user-message .message-author time'));}finally{saved.end();}
  const approval={id:'a',run_id:'r',request_id:'q',session_id:'s',run_session_id:'s',status:'pending',command:'ls',expires_at:now+900,executable:true,choices:['once','deny']};
  const live=await open('chat',{'/sessions/s/messages':{items:[],offset:0,total:0,run:{id:'r',session_id:'s',status:'waiting_for_approval',input:'Ask',created_at:stamp}},'/approvals/a':approval,'/approvals':{items:[approval],complete:true}});
  try{
    assert.ok(live.$('.approval-card'));assert.ok(live.$('.approval-notice').classList.contains('sr-only'),'only screen readers get the words');assert.equal(live.$('.live-message time.message-time'),null);
    await live.emit('done',{status:'completed',output:'Answer',updated_at:stamp});below(live,live.$('.live-message'));
  }finally{live.end();}
});
