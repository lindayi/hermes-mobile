// Results and jobs in plain words: what came in, how old it is, and when a job runs next.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as words from '../../frontend/plain-words.mjs';

const now=new Date(2027,0,2,12,0).getTime(),at=seconds=>now/1000+seconds;

test('a result preview is its own first words, without the delivery header or marks',()=>{
  const wrapped='Cronjob Response: Morning briefing\n(job_id: 0123456789ab)\n-------------\n\n## Today\n\n**Two meetings.** See [the plan](https://example.com/a) and `notes.md`.\n\nTo stop or manage this job, send me a new message (e.g. "stop reminder Morning briefing").';
  assert.equal(words.resultPreview(wrapped),'Today Two meetings. See the plan and notes.md.');
  assert.equal(words.resultPreview('- First\n- Second_item\n1. Third'),'First Second_item Third');
  assert.equal(words.resultPreview('Edited __init__.py, `__main__.py` and **two files**; 2 ** 3 ** 2'),'Edited __init__.py, __main__.py and two files; 2 ** 3 ** 2');
  assert.equal(words.resultPreview('| A | B |\n|---|---|\n| 1 | 2 |'),'A B 1 2');
  assert.equal(words.resultPreview('Cronjob Response: is only a sentence here'),'Cronjob Response: is only a sentence here');
  assert.ok(words.resultPreview('word '.repeat(900)).length<=200);
  for(const empty of ['','  ',null,undefined,7])assert.equal(words.resultPreview(empty),'');
});
test('the next run is a distance, for a time as a number or as the text that Hermes saves',()=>{
  for(const [seconds,expected] of [[7200,'Next in 2 h'],[32400,'Next in 9 h'],[259200,'Next in 3 days'],[86400,'Next in 1 day'],[600,'Next in 10 min'],[20,'Next in 1 min'],[-30,'Due now']]){
    assert.equal(words.nextRun(at(seconds),now),expected);
    assert.equal(words.nextRun(new Date(now+seconds*1000).toISOString(),now),expected);
  }
  assert.equal(words.nextRun('2027-01-02T14:00:00.123456-05:00',Date.parse('2027-01-02T12:00:00-05:00')),'Next in 2 h');
  for(const bad of [null,undefined,'','soon',NaN])assert.equal(words.nextRun(bad,now),'');
});
test('a job says first when its last run failed, then its schedule, then when it runs or that it is paused',()=>{
  const job={schedule:{kind:'cron',expr:'30 2 * * 0'},enabled:true,next_run_at:at(259200),last_status:'error'};
  const line=extra=>{const {problem,rest}=words.jobLine({...job,...extra},now);return [problem,...rest].filter(Boolean).join(' · ').replace(/\u202f/g,' ');};
  assert.match(line({}),/^Last run failed · Sundays at 2:30 AM · Next in 3 days$/);
  assert.match(line({last_status:'delivery_failed'}),/^Last result was not sent · Sundays/);
  assert.match(line({last_status:'ok'}),/^Sundays at 2:30 AM · Next in 3 days$/);
  assert.match(line({last_status:'ok',enabled:false}),/^Sundays at 2:30 AM · Paused$/);
  assert.match(line({last_status:null,next_run_at:null}),/^Sundays at 2:30 AM$/);
});
