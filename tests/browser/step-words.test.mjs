// Each step of a turn reads as a verb and what it was done to.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as words from '../../frontend/plain-words.mjs';

const text=(name,detail,status)=>{const {verb,what,note}=words.stepWords({name,detail,status});return [verb,what,note && `(${note})`].filter(Boolean).join(' ');};

test('a finished step says what was done, with the recorded detail as it is',()=>{
  for(const [name,detail,expected] of [
    ['terminal','git status + 3 commands','Ran git status + 3 commands'],['execute_code','import os print(1)','Ran import os print(1)'],
    ['read_file','guide.md L20-24','Read guide.md L20-24'],['patch','gallery.css','Edited gallery.css'],['write_file','src/app.py','Wrote src/app.py'],
    ['search_files','photos · src','Searched files for photos · src'],['web_search','weather Toronto','Searched the web for weather Toronto'],
    ['web_extract','https://example.com/a','Read https://example.com/a'],['browser_navigate','https://example.com','Opened https://example.com'],
    ['vision_analyze','What differs?','Looked at an image: What differs?'],['skill_view','pdf','Read the skill pdf'],['delegate_task','Inspect UI','Asked a subagent: Inspect UI'],
  ])for(const status of ['success','completed'])assert.equal(text(name,detail,status),expected);
});
test('a running step is in the present, and other outcomes are in words',()=>{
  assert.equal(text('terminal','du -sh photos','running'),'Running du -sh photos');
  assert.equal(text('patch','a.css','running'),'Editing a.css');
  assert.equal(text('terminal','send mail','failed'),'Ran send mail (did not work)');
  assert.equal(text('delegate_task','3 tasks','mixed'),'Asked a subagent: 3 tasks (did not fully work)');
  assert.equal(text('terminal','sleep 60','cancelled'),'Ran sleep 60 (stopped)');
  assert.equal(text('terminal','sleep 60','unknown'),'Ran sleep 60 (result not known)');
});
test('a step without a recorded detail still makes sense',()=>{
  for(const [name,done,now] of [['terminal','Ran a command','Running a command'],['read_file','Read a file','Reading a file'],['patch','Edited a file','Editing a file'],['web_search','Searched the web','Searching the web'],['vision_analyze','Looked at an image','Looking at an image']]){
    assert.equal(text(name,'','success'),done);assert.equal(text(name,undefined,'running'),now);
  }
});
test('an unknown tool keeps its own name and never claims an action',()=>{
  assert.equal(text('calendar_sync','Work','success'),'calendar_sync Work');
  assert.equal(text('calendar_sync','','running'),'calendar_sync');
  assert.equal(text('constructor','','success'),'constructor');
});
