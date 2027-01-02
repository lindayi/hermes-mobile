// Plain words for native approval rules and schedules. Text only: nothing here
// decides an approval, and whatever is not certain keeps the native wording.
// Most serious first, because the first match names the action.
const RULES=[
  [/^tirith:mass_file_deletion$/,'Delete many files','This deletes a large number of files.'],
  [/^delete in root path$/,'Delete files','This deletes files at a full path on this computer.'],
  [/^recursive delete( \(.*\))?$/,'Delete files','This deletes a folder and everything in it.'],
  [/^git branch force delete$/,'Delete a Git branch','Commits that are only on this branch can be lost.'],
  [/^stop\/restart system service$/,'Stop or restart a service','A program that runs on this computer will stop or restart.'],
  [/^pipe remote content to shell$/,'Run a script from the internet','This downloads code and runs it at once.'],
  [/^tirith:curl_pipe_shell$/,'Run piped code','The output of one command runs as code in another.'],
  [/^protected_instruction_file$/,'Change an instruction file','This file tells Hermes how to behave.'],
  [/^(tirith:interpreter_suspicious_inline_exec|script execution via (-e\/-c flag|heredoc))$/,'Run a script','The script is not saved in a file. Read it before you approve.'],
  [/^tirith:schemeless_to_sink$/,'Use a web address','The address does not say if the connection is secure.'],
  [/^tirith:analysis_incomplete$/,'Run a command','The safety check could not read all of it.'],
];
export function approvalWords(item) {
  const keys=(Array.isArray(item?.pattern_keys)?item.pattern_keys:[item?.pattern_key]).filter(key=>typeof key==='string' && key);
  const found=RULES.filter(([rule])=>keys.some(key=>rule.test(key))),known=keys.every(key=>RULES.some(([rule])=>rule.test(key)));
  const native=typeof item?.description==='string'?item.description.trim():'';
  const why=[...new Set(found.map(([,,reason])=>reason))];
  if((!keys.length || !known) && native)why.push(native);
  return {title:found[0]?.[1] || 'Run a command',why:why.join(' ')};
}
export function commandLines(text,width=40) {
  const source=String(text ?? '').replace(/\n+$/,'');
  return source?source.split('\n').reduce((sum,line)=>sum+Math.max(1,Math.ceil(line.length/width)),0):0;
}

const DAYS=['Sundays','Mondays','Tuesdays','Wednesdays','Thursdays','Fridays','Saturdays'],NAMES=['SUN','MON','TUE','WED','THU','FRI','SAT'];
const whole=(text,low,high)=>/^\d{1,2}$/.test(text) && Number(text)>=low && Number(text)<=high?Number(text):null;
const clock=(hour,minute)=>new Date(2024,0,1,hour,minute).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'});
const nth=day=>`${day}${day%100>10 && day%100<14?'th':['th','st','nd','rd'][day%10] || 'th'}`;
const every=(count,unit)=>count===1?`Every ${unit}`:`Every ${count} ${unit}s`;
function interval(minutes) {
  if(!Number.isSafeInteger(minutes) || minutes<1)return null;
  return minutes%1440===0?every(minutes/1440,'day'):minutes%60===0?every(minutes/60,'hour'):every(minutes,'minute');
}
function cron(text) {
  const parts=text.trim().split(/\s+/);if(parts.length!==5)return null;
  const [m,h,date,month,day]=parts;if(month!=='*')return null;
  const step=(value,size)=>{const n=Number(/^\*\/(\d{1,2})$/.exec(value)?.[1]);return n>0 && size%n===0?n:null;};
  const minute=whole(m,0,59),hour=whole(h,0,23),anyDate=date==='*',anyDay=day==='*',on=whole(date,1,31);
  if(anyDate && anyDay && h==='*' && step(m,60))return every(step(m,60),'minute');
  if(minute===0 && anyDay && h==='*')return anyDate?'Every hour':on?`Every hour on the ${nth(on)} of the month`:null;
  if(minute===0 && anyDate && anyDay && step(h,24))return every(step(h,24),'hour');
  if(minute===null || hour===null)return null;
  const at=clock(hour,minute);
  if(anyDate && anyDay)return `Every day at ${at}`;
  if(anyDay)return on?`Monthly on the ${nth(on)} at ${at}`:null;
  if(!anyDate)return null;
  if(/^(1-5|MON-FRI)$/i.test(day))return `Weekdays at ${at}`;
  const named=NAMES.indexOf(day.toUpperCase()),index=named>=0?named:whole(day,0,7);
  return index===null?null:`${DAYS[index%7]} at ${at}`;
}
export function scheduleWords(schedule) {
  const value=schedule && typeof schedule==='object'?schedule:null,text=typeof schedule==='string'?schedule.trim():'';
  const native=text || [value?.expr,value?.display].find(item=>typeof item==='string' && item.trim()) || 'Schedule unavailable';
  if(value?.kind==='interval')return interval(value.minutes) ?? native;
  if(value && value.kind!=='cron')return native;
  const simple=/^every (\d{1,6}) ?(m|h|d)$/i.exec(native);
  return (simple?interval(Number(simple[1])*{m:1,h:60,d:1440}[simple[2].toLowerCase()]):cron(native)) ?? native;
}

const WAITING=new Set(['waiting_for_approval','waiting_for_clarification']),BUSY={queued:'Queued',running:'Working',stopping:'Stopping'};
const SOURCES={whatsapp:'WhatsApp',cli:'Terminal',cron:'Scheduled job'};
// Where a session started. Nothing when that is not recorded.
export const sourceName=source=>typeof source!=='string' || !source?'':source==='api_server'?'This app':SOURCES[source] || source[0].toUpperCase()+source.slice(1);
const midnight=time=>new Date(time).setHours(0,0,0,0);
const daysAgo=(seconds,now)=>Math.round((midnight(now)-midnight(seconds*1000))/86400000);
export function age(seconds,now=Date.now()) {
  if(!Number.isFinite(seconds))return '';
  const minutes=Math.max(0,Math.floor((now/1000-seconds)/60)),days=daysAgo(seconds,now),date=new Date(seconds*1000);
  if(minutes<1)return 'Just now';
  if(minutes<60)return `${minutes} min ago`;
  if(days<1)return `${Math.floor(minutes/60)} h ago`;
  if(days===1)return 'Yesterday';
  return days<7?date.toLocaleDateString(undefined,{weekday:'long'}):date.toLocaleDateString(undefined,{month:'short',day:'numeric'});
}
export function sessionGroup(session,now=Date.now()) {
  if(WAITING.has(session.run_status))return 'Needs you';
  if(Object.hasOwn(BUSY,session.run_status))return 'Working';
  if(!Number.isFinite(session.updated_at))return 'Earlier';
  const days=daysAgo(session.updated_at,now),date=new Date(session.updated_at*1000);
  if(days<1)return 'Today';
  if(days<7)return 'Last 7 days';
  return date.toLocaleDateString(undefined,{month:'long',...(date.getFullYear()===new Date(now).getFullYear()?{}:{year:'numeric'})});
}
// The second line of a session: what it is doing or how it ended, then when and where.
export function sessionLine(session,now=Date.now()) {
  const status=session.run_status,facts=session.attention || {},source=session.source;
  const from=source==='api_server'?'':sourceName(source);
  if(WAITING.has(status))return {state:'waiting',lead:'Waiting for you',rest:[from].filter(Boolean)};
  if(Object.hasOwn(BUSY,status)){
    // The public summary is "tool: detail". The detail is what helps in a list.
    const detail=status==='running' && typeof facts.step==='string'?/^[A-Za-z][A-Za-z0-9_.:-]{0,63}: (.+)$/s.exec(facts.step)?.[1]:'';
    const minutes=Number.isFinite(facts.started_at)?Math.max(0,Math.floor((now/1000-facts.started_at)/60)):null;
    return {state:'working',lead:detail || BUSY[status],rest:[minutes===null?'':minutes?`${minutes}m`:'Just started',from].filter(Boolean)};
  }
  const lead=status==='failed'?'Failed':status==='unknown' && session.run?.id?'Status unavailable':facts.unread===true?'New answer':'';
  return {state:lead==='New answer'?'unread':lead?'problem':'idle',lead,rest:[age(session.updated_at,now),from].filter(Boolean)};
}

// The first words of a result, for one line in a list. Hermes puts a header and a last
// line around a delivered result; they say nothing about it.
export function resultPreview(body) {
  if(typeof body!=='string')return '';
  let text=body.slice(0,4000).trim();
  const header=/^Cronjob Response: [^\n]*\n\(job_id: [^\n]*\)\n-+\s*/.exec(text);
  if(header)text=text.slice(header[0].length).replace(/\s*To stop or manage this job, send me a new message [^\n]*$/,'');
  text=text.replace(/^\s*```.*$/gm,' ').replace(/^[ \t]*\|?[ \t]*:?-{3,}[-:| \t]*$/gm,' ').replace(/^[ \t]*\|.*\|[ \t]*$/gm,row=>row.replaceAll('|',' '))
    .replace(/!?\[([^\]\n]*)\]\([^)\s]*\)/g,'$1').replace(/^[ \t]*(?:#{1,6}|[-*+]|\d{1,3}[.)]|>)[ \t]+/gm,'').replace(/\*\*(\S(?:[^*\n]*\S)?)\*\*/g,'$1').replaceAll('`','').replace(/\s+/g,' ').trim();
  return text.length>200?`${text.slice(0,199)}…`:text;
}
// Hermes saves the times of a job as text with microseconds; other times are in seconds.
export function seconds(value) {
  const time=typeof value==='string' && value?Date.parse(value.replace(/(\.\d{3})\d+/,'$1'))/1000:value;
  return Number.isFinite(time)?time:null;
}
export function nextRun(value,now=Date.now()) {
  const time=seconds(value);if(time===null)return '';
  const left=time-now/1000;if(left<=0)return 'Due now';
  const minutes=Math.max(1,Math.round(left/60)),hours=Math.round(minutes/60),days=Math.round(hours/24);
  return `Next in ${minutes<60?`${minutes} min`:hours<24?`${hours} h`:`${days} day${days===1?'':'s'}`}`;
}
// The second line of a job. Other outcomes, such as a stopped run, are not problems.
export function jobLine(job,now=Date.now()) {
  const problem=['error','failed'].includes(job.last_status)?'Last run failed':job.last_status==='delivery_failed'?'Last result was not sent':'';
  return {problem,rest:[scheduleWords(job.schedule),job.enabled===false?'Paused':nextRun(job.next_run_at ?? job.next_run,now)].filter(Boolean)};
}

// Time left for a decision. A far date is a date, not a countdown.
export function timeLeft(expires,now=Date.now()) {
  if(!Number.isFinite(expires))return '';
  const seconds=Math.max(0,Math.ceil(expires-now/1000));
  if(seconds>3600)return `Expires ${new Date(expires*1000).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})}`;
  return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')} left`;
}

// One step as a verb and what it was done to: finished, running, and both without a detail.
const ACTIONS=new Map(Object.entries({
  terminal:['Ran','Running','a command'],execute_code:['Ran','Running','a script'],browser_exec:['Ran','Running','a browser script'],
  read_file:['Read','Reading','a file'],patch:['Edited','Editing','a file'],write_file:['Wrote','Writing','a file'],
  search_files:['Searched files for','Searching files for','','Searched files','Searching files'],
  web_search:['Searched the web for','Searching the web for','','Searched the web','Searching the web'],
  session_search:['Searched sessions for','Searching sessions for','','Searched sessions','Searching sessions'],
  web_extract:['Read','Reading','a web page'],browser_navigate:['Opened','Opening','a web page'],
  vision_analyze:['Looked at an image:','Looking at an image:','','Looked at an image','Looking at an image'],
  skill_view:['Read the skill','Reading the skill','','Read a skill','Reading a skill'],
  delegate_task:['Asked a subagent:','Asking a subagent:','','Asked a subagent','Asking a subagent'],
}));
const OUTCOMES={failed:'did not work',mixed:'did not fully work',cancelled:'stopped',unknown:'result not known'};
export function stepWords({name,detail,status}) {
  const words=ACTIONS.get(name),now=status==='running'?1:0,what=typeof detail==='string'?detail.trim():'';
  const note=Object.hasOwn(OUTCOMES,status)?OUTCOMES[status]:'';
  if(!words)return {verb:String(name ?? 'tool'),what,note};
  return what?{verb:words[now],what,note}:{verb:words[3+now] || `${words[now]} ${words[2]}`,what:'',note};
}

// What the finished steps were. A count of calls, never a claim about different files.
const KINDS=[
  [/^terminal$/,'Ran 1 command',n=>`Ran ${n} commands`],
  [/^execute_code$/,'Ran 1 script',n=>`Ran ${n} scripts`],
  [/^read_file$/,'Read 1 file',n=>`Read files ${n} times`],
  [/^(write_file|patch)$/,'Changed 1 file',n=>`Changed files ${n} times`],
  [/^search_files$/,'Searched files once',n=>`Searched files ${n} times`],
  [/^web_search$/,'Searched the web once',n=>`Searched the web ${n} times`],
  [/^(web_extract|browser_[a-z_]+)$/,'Used the web once',n=>`Used the web ${n} times`],
  [/^(delegate_task|Subagent result)$/,'Used subagents once',n=>`Used subagents ${n} times`],
];
export function stepKinds(rows) {
  const counts=KINDS.map(()=>0);let other=0,failed=0;
  for(const {name,status} of rows){
    const at=KINDS.findIndex(([rule])=>rule.test(name));if(at<0)other++;else counts[at]++;
    if(status==='failed' || status==='mixed')failed++;
  }
  const words=counts.flatMap((n,i)=>n?[n===1?KINDS[i][1]:KINDS[i][2](n)]:[]);
  if(other)words.push(`${other} other step${other===1?'':'s'}`);
  if(failed)words.push(`${failed} step${failed===1?'':'s'} did not work`);
  return words;
}

// The short name of a model, for a small label. A name with another form stays as it is.
export function modelName(id) {
  const words=text=>text.split('-').filter(Boolean).map(word=>word[0].toUpperCase()+word.slice(1)),text=String(id ?? '');
  const claude=/^claude-([a-z]+)-(\d{1,2})(?:[.-](\d{1,2}))?((?:-[a-z]+)*)$/.exec(text);
  if(claude)return [...words(claude[1]),claude[3]===undefined?claude[2]:`${claude[2]}.${claude[3]}`,...words(claude[4])].join(' ');
  const other=/^(gpt|gemini)-(\d+(?:\.\d+)?)((?:-[a-z]+)*)$/.exec(text);
  return other?[other[1]==='gpt'?`GPT-${other[2]}`:`Gemini ${other[2]}`,...words(other[3])].join(' '):text;
}
