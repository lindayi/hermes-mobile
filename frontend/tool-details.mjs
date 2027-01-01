// The words of one tool step. The server writes the line; this never shows raw arguments.
const MISSING='Arguments/output not recorded';
const line=value=>{const text=typeof value==='string'?value.replace(/\s+/g,' ').trim():'';return text.length>360?text.slice(0,359)+'…':text;};
export function toolName(data={}) {
  const name=data?.function?.name || data?.name || data?.tool || data?.tool_name || data?.recipient_name;
  return typeof name==='string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(name)?name.replace(/^functions\./,''):'tool';
}
// Native tool.completed.duration is seconds; absent duration is not zero.
export function toolDuration(data={}) {
  const seconds=data?.duration;
  return typeof seconds==='number' && Number.isFinite(seconds) && seconds>=0?`${Number(seconds.toFixed(3))}s`:'';
}
// The public text of a result, not its other fields.
function output(value) {
  if(typeof value==='string' && /^\s*[[{]/.test(value))try{value=JSON.parse(value);}catch{return line(value);}
  if(value && typeof value==='object')return ['output','content','text','message'].map(key=>line(value[key])).find(Boolean) || '';
  return line(value);
}
export function toolDetail(data={}) {
  const name=toolName(data),summary=line(data?.summary).replace(/^functions\./,'');
  const detail=summary===name?'':summary.startsWith(`${name}: `)?summary.slice(name.length+2):summary;
  return detail || output(data?.content ?? data?.result ?? data?.output) || MISSING;
}
