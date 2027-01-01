// Attached files: what goes as a photo, and the chip that shows a file.
export const MAX_ATTACHMENTS=4,MAX_FILE_BYTES=25*1024*1024;
const ENDING=/\.([a-z0-9]{1,16})$/i;

const letters=text=>typeof Intl==='object' && Intl.Segmenter?[...new Intl.Segmenter().segment(text)].map(part=>part.segment):[...text];
// The start can be cut to fit. The end never is, so the kind of file stays readable.
export function nameParts(name) {
  const all=letters(name);if(all.length<=12)return [name,''];
  const ending=name.slice(1).match(ENDING)?.[0] || '',cut=ending?all.length-ending.length-4:all.length-8;
  return [all.slice(0,cut).join(''),all.slice(cut).join('')];
}
export function fileSize(bytes) {
  if(typeof bytes!=='number' || !(bytes>=0))return '';
  if(bytes<1024)return `${bytes} byte${bytes===1?'':'s'}`;
  const kilobytes=Math.round(bytes/1024);
  return kilobytes<1024?`${kilobytes} KB`:`${(bytes/1024/1024).toFixed(1)} MB`;
}
// Percent-encoded, so that any name fits in a header. Half a letter cannot be encoded.
export const headerName=name=>encodeURIComponent(String(name).replace(/[\ud800-\udfff]/gu,'\ufffd'));

const endingOf=file=>ENDING.exec(file.name || '')?.[1]?.toLowerCase(),typeOf=file=>(file.type || '').toLowerCase();
export const isPhoto=file=>['image/jpeg','image/png','image/webp'].includes(typeOf(file)) || ['jpg','jpeg','png','webp'].includes(endingOf(file));
export const isHeic=file=>/^image\/hei[cf](-sequence)?$/.test(typeOf(file)) || ['heic','heif'].includes(endingOf(file));

// A HEIC picture as JPEG, or null if this browser cannot read it. 2048 is the size the server keeps.
export async function heicPhoto(win,file) {
  let picture,url='';
  try {
    picture=await win.createImageBitmap?.(file).catch(()=>null);
    if(!picture){url=win.URL.createObjectURL(file);picture=new win.Image();picture.src=url;await picture.decode();}
    const width=picture.naturalWidth || picture.width,height=picture.naturalHeight || picture.height,scale=Math.min(1,2048/Math.max(width,height));
    const canvas=win.document.createElement('canvas');canvas.width=Math.max(1,Math.round(width*scale));canvas.height=Math.max(1,Math.round(height*scale));
    canvas.getContext('2d').drawImage(picture,0,0,canvas.width,canvas.height);
    const jpeg=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.9));
    return jpeg?.type==='image/jpeg'?new win.File([jpeg],`${(file.name || 'photo').replace(ENDING,'')}.jpg`,{type:'image/jpeg'}):null;
  }catch{return null;}
  finally{picture?.close?.();if(url)win.URL.revokeObjectURL(url);}
}

// What can be attached of the chosen files, and why the others cannot.
export function usableFiles(files) {
  const refused=[],usable=files.filter(file=>{
    const why=isPhoto(file)?'':!file.size?'It is empty.':file.size>MAX_FILE_BYTES?'A file can be 25 MiB at most.':'';
    if(why)refused.push(`${file.name} was not added. ${why}`);
    return !why;
  });
  return {usable,refused:refused.join(' ')};
}
export const TOO_MANY='Choose no more than four photos and files for each message.';

// Uploads what has no ID yet, one after the other. False once nobody wants them any more.
export async function uploadAll(api,photos,{path,say,wanted}) {
  for(const [index,photo] of photos.entries()){
    if(photo.metadata)continue;
    await photo.ready;if(!wanted())return false;
    const kinds=new Set(photos.map(item=>item.kind));
    say(`Uploading ${kinds.size>1?'attachment':photo.kind} ${index+1} of ${photos.length}…`);
    const metadata=await api.request(path(photo.kind),{
      method:'POST',rawBody:photo.file,headers:{'Idempotency-Key':photo.uploadKey,...(photo.kind==='file'?{'X-File-Name':headerName(photo.name)}:{})}});
    if(!/^[a-f0-9]{32}$/.test(metadata?.id || '') || metadata.status!=='pending')throw new Error('The upload response was invalid.');
    photo.metadata=metadata;if(photo.kind==='file' && typeof metadata.name==='string')photo.name=metadata.name;
    if(!wanted())return false;
  }
  return true;
}

// The chosen photos and files, each with a button that removes it.
export function chosenFiles({h,button,icon},photos,{remove,locked=()=>false}) {
  let pictures=0;
  return photos.map(photo=>{
    const file=photo.kind==='file',number=file?0:++pictures;
    const control=button('Remove',event=>remove(photo,event.currentTarget),'quiet photo-remove',{'aria-label':file?`Remove ${photo.name}`:`Remove photo ${number}`});
    control.disabled=locked(photo);control.dataset.locked=String(control.disabled);
    if(file){control.replaceChildren(icon('close'));return fileChip({h,icon},photo,{remove:control});}
    const preview=photo.previewUrl || photo.metadata?.url;
    return h('div',{class:'photo-preview'},preview?h('img',{src:preview,alt:`Selected photo ${number}`}):h('span',{class:'caption'},'Photo selected'),control);
  });
}

// One file: in the box with a remove button, in a message as a download, or by name only.
export function fileChip({h,icon},{name,size,expired=false},{href='',remove=null}={}) {
  name=typeof name==='string' && name?name:'File';
  const [start,end]=nameParts(name),about=expired?'Expired':fileSize(size),spoken=[name,about].filter(Boolean).join(', ');
  const shown=[icon('file'),h('span',{class:'file-text','aria-hidden':'true'},h('span',{class:'file-name',title:name},h('span',{},start),h('span',{},end)),
    about?h('span',{class:'file-size'},about):null)];
  return href?h('a',{class:'file-chip',href,download:name,'aria-label':`Download ${spoken}`},...shown)
    :h('div',{class:'file-chip'},...shown,h('span',{class:'sr-only'},spoken),remove);
}
