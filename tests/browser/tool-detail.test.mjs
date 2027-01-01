import test from 'node:test';
import assert from 'node:assert/strict';
const {toolWords, toolName} = await import('../../frontend/tool-details.mjs').catch(error => {
  if(error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});

test('canonical names are shared by every view of a step', () => {
  assert.equal(typeof toolName,'function');
  assert.equal(toolName({function:{name:'functions.read_file'}}),'read_file');
  assert.equal(toolName({recipient_name:'functions.browser_click'}),'browser_click');
  for(const data of [null, {}, {name:42}, {name:'bad name'}]) assert.equal(toolName(data),'tool');
});

test('a step shows its recorded line, whatever the command contains', () => {
  for(const line of ['cd ~/app && git status; echo "token=$TOKEN" | tee out.txt','curl --user "$LOGIN" https://example.com/a?b=c','café --unknown · cwd /tmp']) {
    assert.deepEqual(toolWords({name:'terminal',summary:'terminal: '+line,content:'raw log'}),{what:line,output:''});
    assert.deepEqual(toolWords({tool:'functions.terminal',summary:'functions.terminal: '+line}),{what:line,output:''});
  }
  assert.deepEqual(toolWords({name:'terminal',summary:'Run: pytest tests'}),{what:'Run: pytest tests',output:''});
  assert.deepEqual(toolWords({name:'terminal',summary:'terminal: a\n  b'}),{what:'a b',output:''});
  const long=toolWords({name:'terminal',summary:'terminal: '+'x'.repeat(900)}).what;
  assert.ok(long.length<=360 && long.startsWith('xxx') && long.endsWith('…'));
});

test('without a recorded line a step shows its output, or nothing', () => {
  assert.deepEqual(toolWords({name:'terminal',summary:'terminal',content:'12 tests\npassed'}),{what:'',output:'12 tests passed'});
  assert.deepEqual(toolWords({name:'terminal',summary:'terminal',content:JSON.stringify({output:'12 tests passed',exit_code:0,reasoning_content:'HIDDEN'})}),{what:'',output:'12 tests passed'});
  assert.deepEqual(toolWords({name:'terminal',content:{output:JSON.stringify({reasoning_content:'HIDDEN',text:'12 tests passed'})}}),{what:'',output:'12 tests passed'});
  assert.deepEqual(toolWords({name:'terminal',content:'[1] done'}),{what:'',output:'[1] done'});
  for(const content of [{output:'{"reasoning_content":"HIDDEN"}'},'{"reasoning_content":"HIDDEN",',{output:'[{"reasoning_content":"HID'},'[null,{"reasoning_content":"HIDDEN"}]',{output:'[1,{"reasoning_content":"HIDDEN"}]'},'[[true,{"reasoning_content":"HID'])
    assert.deepEqual(toolWords({name:'terminal',content}),{what:'',output:''});
  for(const data of [null,{},{name:'terminal'},{name:'terminal',summary:'terminal'},{name:'terminal',summary:7,content:' '},{name:'terminal',content:'{"reasoning_content":"HIDDEN"}'}])
    assert.deepEqual(toolWords(data),{what:'',output:''});
});
