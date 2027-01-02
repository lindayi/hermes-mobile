// Real phone-width layout for the approval step and the finished answer. Synthetic server only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {generatedAssets} from './generated-assets.mjs';
const {chromium}=createRequire('/usr/local/lib/hermes-agent/package.json')('playwright');
const types={html:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',svg:'image/svg+xml',png:'image/png',webmanifest:'application/manifest+json'};
const ANSWER=`Intro line\nsecond line.\n\n| ${Array.from({length:9},(_,i)=>`Column ${i}`).join(' | ')} |\n|${'---|'.repeat(9)}\n| ${Array.from({length:9},(_,i)=>`value-${i}`).join(' | ')} |\n\n1. one\n   - inner\n2. two\n   with a second line\n\nLast paragraph.`;

test('the decision is visible at the bottom and a wide table scrolls inside itself',{timeout:60000},async()=>{
  const temporary=await mkdtemp(join(tmpdir(),'hmprem-'));let browser,server,events,approvals=[],id=0;
  const user=Array.from({length:12},(_,i)=>({id:i+1,role:i%2?'assistant':'user',content:`Earlier message ${i}\nsecond line`,timestamp:100+i}));
  const approval={id:'a',run_id:'r',request_id:'native-a',session_id:'s',run_session_id:'s',status:'pending',title:'Run a command',command:'echo fixture\n'.repeat(12),target:'fixture',expires_at:4000000000,executable:true,choices:['once','deny']};
  try{
    const assets=generatedAssets(temporary);
    server=createServer(async(req,res)=>{
      const url=new URL(req.url,'http://fixture'),json=value=>res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(value));
      if(url.pathname.startsWith('/hermes/app-api/')){
        const path=url.pathname.slice('/hermes/app-api'.length);
        if(path==='/auth/me')return json({user:{id:'owner',status:'ready'},csrf_token:'fixture'});
        if(path==='/sessions')return json({items:[{id:'s',title:'Layout chat'}],total:1});
        if(path==='/sessions/s/messages')return json({items:user,offset:0,total:12,run:{id:'r',session_id:'s',status:'running',input:'Go\nnow',created_at:200}});
        if(path==='/approvals')return json({items:approvals,complete:true});
        if(path==='/approvals/a')return json(approval);
        if(path==='/runs/r/events'){events=res;res.writeHead(200,{'Content-Type':'text/event-stream'}).write(': connected\n\n');return;}
        return json({items:[]});
      }
      try{const relative=url.pathname==='/hermes/'?'index.html':url.pathname.slice('/hermes/'.length);assert.ok(!relative.includes('..'));
        const body=await readFile(join(assets,relative));res.writeHead(200,{'Content-Type':types[relative.split('.').pop()] || 'application/octet-stream'}).end(body);}
      catch{res.writeHead(404).end();}
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    browser=await chromium.launch({executablePath:process.env.HERMES_BROWSER || '/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage'],env:{...process.env,TMPDIR:temporary}});
    const page=await browser.newPage({viewport:{width:390,height:780}}),errors=[];page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(8000);
    const emit=(name,data)=>events.write(`id: ${++id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    const visible=selector=>page.locator(selector).evaluate(node=>{const box=node.getBoundingClientRect(),view=node.closest('.messages').getBoundingClientRect();return box.top>=view.top-1 && box.bottom<=view.bottom+1;});
    await page.goto(`http://127.0.0.1:${server.address().port}/hermes/`);
    await page.getByRole('button',{name:/Layout chat/}).click();await page.locator('.live-message').waitFor({state:'attached'});
    for(let i=0;i<100 && !events;i++)await page.waitForTimeout(20);
    emit('tool',{tool:'read_file',tool_call_id:'1',status:'completed'});emit('delta',{text:'\n\nChecking.\n\n'});
    approvals=[approval];emit('approval',approval);
    const approve=page.locator('.live-message .approval-card button.primary');await approve.waitFor();
    assert.equal(await visible('.live-message .approval-card button.primary'),true,'the decision needs no scrolling');
    assert.equal(await page.locator('.live-message>*').evaluateAll(nodes=>nodes.findIndex(node=>node.matches('.approval-card'))>nodes.findIndex(node=>node.matches('.activity-summary'))),true);
    approvals=[];emit('tool',{tool:'terminal',tool_call_id:'2',status:'completed'});emit('done',{status:'completed',output:ANSWER,updated_at:300});
    const scroller=page.locator('.live-message .table-scroll');await scroller.waitFor();
    assert.equal(await page.locator('.live-message>*').evaluateAll(nodes=>nodes.findIndex(node=>node.matches('.approval-card'))<nodes.findLastIndex(node=>node.matches('.tool-activity'))),true,'later work follows the decision');
    assert.equal(await scroller.evaluate(node=>node.scrollWidth>node.clientWidth && node.getBoundingClientRect().right<=innerWidth),true);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth || document.querySelector('.messages').scrollWidth>document.querySelector('.messages').clientWidth),false,'only the table scrolls sideways');
    assert.equal(await page.locator('.live-message .message-body').evaluate(node=>getComputedStyle(node).whiteSpace),'normal');
    assert.equal(await page.locator('.live-message .message-body>p').first().innerText(),'Intro line\nsecond line.','one point per line stays one point per line');
    assert.equal(await page.locator('.live-message .message-body li').nth(1).innerText(),'inner','a list has no empty lines from its source');
    assert.equal(await page.locator('.live-message .message-body li').last().innerText(),'two\nwith a second line');
    assert.ok(await page.locator('.live-message .message-body').evaluate(node=>node.innerText.endsWith('Last paragraph.') && !/\n{3}/.test(node.innerText)),'no blank gaps between blocks');
    assert.match(await page.locator('.user-message .markdown').first().innerText(),/^Earlier message 0\nsecond line$/,'typed line breaks stay');
    assert.equal(await page.locator('.live-message [aria-label="Copy message"]').count(),1);
    if(process.env.HERMES_PROOF)await page.screenshot({path:process.env.HERMES_PROOF});
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();server?.closeAllConnections();server?.close();await rm(temporary,{recursive:true,force:true});}
});
