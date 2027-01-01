import test from 'node:test';
import assert from 'node:assert/strict';
const {toolDetail, toolName, toolDuration} = await import('../../frontend/tool-details.mjs').catch(error => {
  if(error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});

test('canonical names and recorded seconds are shared by expanded and collapsed UI', () => {
  assert.equal(typeof toolName,'function');
  assert.equal(typeof toolDuration,'function');
  assert.equal(toolName({function:{name:'functions.read_file'}}),'read_file');
  assert.equal(toolName({recipient_name:'functions.browser_click'}),'browser_click');
  for(const data of [null, {}, {name:42}, {name:'bad name'}]) assert.equal(toolName(data),'tool');
  for(const [duration, expected] of [[0,'0s'],[1.25,'1.25s'],[0.5,'0.5s'],[1.23456,'1.235s'],[-1,''],[NaN,''],[Infinity,''],['1.25',''],[null,''],[{},'']]) assert.equal(toolDuration({duration}),expected);
  assert.equal(toolDuration(null),'');
  assert.equal(toolDuration({}),'');
});

test('a step shows its recorded line, whatever the command contains', () => {
  for(const line of ['cd ~/app && git status; echo "token=$TOKEN" | tee out.txt','curl --user "$LOGIN" https://example.com/a?b=c','café --unknown · cwd /tmp']) {
    assert.equal(toolDetail({name:'terminal',summary:'terminal: '+line,content:'raw log'}),line);
    assert.equal(toolDetail({tool:'functions.terminal',summary:'functions.terminal: '+line}),line);
  }
  assert.equal(toolDetail({name:'terminal',summary:'Run: pytest tests'}),'Run: pytest tests');
  assert.equal(toolDetail({name:'terminal',summary:'terminal: a\n  b'}),'a b');
  const long=toolDetail({name:'terminal',summary:'terminal: '+'x'.repeat(900)});
  assert.ok(long.length<=360 && long.startsWith('xxx') && long.endsWith('…'));
});

test('without a recorded line a step shows its output, or says that nothing was recorded', () => {
  assert.equal(toolDetail({name:'terminal',summary:'terminal',content:'12 tests\npassed'}),'12 tests passed');
  assert.equal(toolDetail({name:'terminal',summary:'terminal',content:JSON.stringify({output:'12 tests passed',exit_code:0,reasoning_content:'HIDDEN'})}),'12 tests passed');
  assert.equal(toolDetail({name:'terminal',content:{output:JSON.stringify({reasoning_content:'HIDDEN',text:'12 tests passed'})}}),'12 tests passed');
  assert.equal(toolDetail({name:'terminal',content:'[1] done'}),'[1] done');
  for(const content of [{output:'{"reasoning_content":"HIDDEN"}'},'{"reasoning_content":"HIDDEN",',{output:'[{"reasoning_content":"HID'},'[null,{"reasoning_content":"HIDDEN"}]',{output:'[1,{"reasoning_content":"HIDDEN"}]'},'[[true,{"reasoning_content":"HID'])
    assert.equal(toolDetail({name:'terminal',content}),'Arguments/output not recorded');
  for(const data of [null,{},{name:'terminal'},{name:'terminal',summary:'terminal'},{name:'terminal',summary:7,content:' '},{name:'terminal',content:'{"reasoning_content":"HIDDEN"}'}])
    assert.equal(toolDetail(data),'Arguments/output not recorded');
});
