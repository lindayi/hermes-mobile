// Approval reasons and job schedules in plain words. Anything uncertain keeps the native text.
import test from 'node:test';
import assert from 'node:assert/strict';
const {approvalWords,commandLines,scheduleWords,modelName}=await import('../../frontend/plain-words.mjs').catch(()=>({}));
const time=(h,m)=>new Date(2024,0,1,h,m).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'});

test('a known rule gives a plain action and reason',()=>{
  assert.equal(typeof approvalWords,'function');
  assert.deepEqual(approvalWords({pattern_keys:['recursive delete'],description:'recursive delete'}),
    {title:'Delete files',why:'This deletes a folder and everything in it.'});
  assert.equal(approvalWords({pattern_key:'protected_instruction_file'}).title,'Change an instruction file');
  assert.equal(approvalWords({pattern_keys:['tirith:interpreter_suspicious_inline_exec']}).title,'Run a script');
});
test('the most serious of several rules is the title and no reason is lost',()=>{
  const words=approvalWords({pattern_keys:['script execution via -e/-c flag','recursive delete']});
  assert.equal(words.title,'Delete files');assert.match(words.why,/deletes a folder/);assert.match(words.why,/script/);
});
test('an unknown rule keeps the native description, also beside a known one',()=>{
  assert.deepEqual(approvalWords({pattern_keys:['new rule'],description:'New native reason'}),{title:'Run a command',why:'New native reason'});
  assert.match(approvalWords({pattern_keys:['recursive delete','new rule'],description:'New native reason'}).why,/New native reason/);
  for(const item of [{},{pattern_keys:'recursive delete'},{pattern_keys:[null,7]},{pattern_keys:['constructor'],description:'x'}])
    assert.equal(approvalWords(item).title,'Run a command');
});
test('a reason never claims more than its rule proves',()=>{
  const piped=approvalWords({pattern_keys:['tirith:curl_pipe_shell']});
  assert.doesNotMatch(piped.title+piped.why,/internet|download/i,'this rule also flags local output piped to an interpreter');
  assert.match(approvalWords({pattern_keys:['pipe remote content to shell']}).title,/internet/);
});
test('command length counts lines as they are displayed',()=>{
  assert.equal(commandLines('one'),1);assert.equal(commandLines('a\nb\n'),2);
  assert.equal(commandLines('x'.repeat(81),40),3,'one very long line is not short');assert.equal(commandLines(''),0);
});
test('common schedules read as words',()=>{
  for(const [value,words] of [
    ['0 7 * * *',`Every day at ${time(7,0)}`],['30 9 * * 1-5',`Weekdays at ${time(9,30)}`],
    ['0 9 * * 1',`Mondays at ${time(9,0)}`],['0 9 * * SUN',`Sundays at ${time(9,0)}`],['0 9 * * 7',`Sundays at ${time(9,0)}`],
    ['0 9 1 * *',`Monthly on the 1st at ${time(9,0)}`],['0 9 22 * *',`Monthly on the 22nd at ${time(9,0)}`],['0 9 13 * *',`Monthly on the 13th at ${time(9,0)}`],
    ['0 * 1 * *','Every hour on the 1st of the month'],['0 */6 * * *','Every 6 hours'],['*/15 * * * *','Every 15 minutes'],['0 * * * *','Every hour'],
    ['every 360m','Every 6 hours'],['every 1h','Every hour'],['every 90m','Every 90 minutes'],['every 1d','Every day'],
    [{kind:'interval',minutes:360,display:'every 360m'},'Every 6 hours'],[{kind:'cron',expr:'0 7 * * *'},`Every day at ${time(7,0)}`],
  ])assert.equal(scheduleWords(value),words,JSON.stringify(value));
});
test('a schedule that is not certain stays as native text',()=>{
  // Day of month with day of week means either; uneven steps restart each hour or day.
  for(const value of ['0 9 1 * 1','*/7 * * * *','0 */5 * * *','0 9 1 1 *','61 9 * * *','0 24 * * *','0 9 32 * *','0 9 * * 8','0 9 * *','0 0 9 * * *','@daily'])
    assert.equal(scheduleWords(value),value);
  assert.equal(scheduleWords({kind:'cron',expr:'*/7 * * * *'}),'*/7 * * * *');
  assert.equal(scheduleWords({kind:'once',display:'once at 2027-01-05 09:00'}),'once at 2027-01-05 09:00');
  for(const value of [null,undefined,'',{}])assert.equal(scheduleWords(value),'Schedule unavailable');
});

test('a model has a short name, and a name that is not known stays as it is',()=>{
  for(const [id,name] of [['claude-opus-5.6','Opus 5.6'],['claude-sonnet-4-6','Sonnet 4.6'],['claude-opus-5.5-fast','Opus 5.5 Fast'],['gpt-5.5','GPT-5.5'],['gpt-5.5-codex','GPT-5.5 Codex'],['gemini-2.5-flash','Gemini 2.5 Flash'],
    ['claude-haiku-4-5-20251001','claude-haiku-4-5-20251001'],['Model A','Model A'],['vendor/custom_model:7b','vendor/custom_model:7b'],['claude','claude']])assert.equal(modelName(id),name,id);
});
