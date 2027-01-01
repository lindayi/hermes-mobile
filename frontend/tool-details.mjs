// The words of one tool step. The server writes the line; this never shows raw arguments.
const line=value=>{const text=typeof value==='string'?value.replace(/\s+/g,' ').trim():'';return text.length>360?text.slice(0,359)+'…':text;};
export function toolName(data={}) {
  const name=data?.function?.name || data?.name || data?.tool || data?.tool_name || data?.recipient_name;
  return typeof name==='string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(name)?name.replace(/^functions\./,''):'tool';
}
// The public text of a result, not its other fields. Broken JSON can hold those fields, so it is left out.
function output(value,depth=0) {
  if(typeof value==='string' && /^\s*[[{]/.test(value))try{value=JSON.parse(value);}catch{if(/"[^"]*"\s*:/.test(value))return '';}
  if(value && typeof value==='object')return depth<4?['output','content','text','message'].map(key=>output(value[key],depth+1)).find(Boolean) || '':'';
  return line(value);
}
// `what` is the recorded line. The output stands in only when no line was recorded.
export function toolWords(data={}) {
  const name=toolName(data),summary=line(data?.summary).replace(/^functions\./,'');
  const detail=summary===name?'':summary.startsWith(`${name}: `)?summary.slice(name.length+2):summary;
  return {what:detail,output:detail?'':output(data?.content ?? data?.result ?? data?.output)};
}
