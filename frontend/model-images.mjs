// Images the model names or embeds in its own messages. The address of a named
// file holds a message and a number, never the path.
// Keep MEDIA in step with backend/model_images.py. Both sides number the
// different paths of one text; tests/fixtures/media_references.json is shared.
const ENDINGS='png jpg jpeg gif webp svg bmp tif tiff heic avif pdf txt md csv tsv json xml yaml yml html htm doc docx xls xlsx ppt pptx zip gz mp3 wav ogg opus m4a flac mp4 mov webm mkv avi';
const KNOWN=[...ENDINGS.split(' '),...ENDINGS.toUpperCase().split(' ')].join('|'),SPACE=' \\t\\r\\n\\f\\v\\u00a0\\u3000';
const MEDIA=`MEDIA:[ \\t]*(?:"(/[^"\\r\\n]+)"|'(/[^'\\r\\n]+)'|\`(/[^\`\\r\\n]+)\`|`
  +`(/(?:(?!MEDIA:|[ \\t]+/)[^\\r\\n"'\`<>|]){0,4095}?\\.(?:${KNOWN}))(?:(?=MEDIA:)|(?![A-Za-z0-9/-]|[._]+[A-Za-z0-9/-]))|`
  +`(/(?:(?!MEDIA:)[^"'\`<>|${SPACE}])*(?!MEDIA:)[^"'\`<>|.,;:!?)\\]}*_${SPACE}]))`;
const MAX_IMAGES=200,MAX_EMBEDDED=20,MAX_EMBEDDED_CHARS=Math.ceil(2*1024*1024/3)*4;
const EMBEDDED=/^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const STARTS={png:/^\x89PNG\r\n\x1a\n/,jpeg:/^\xff\xd8\xff/,gif:/^GIF8[79]a/,webp:/^RIFF[^]{4}WEBP/};

export function mediaPaths(text) {
  return [...new Set([...text.matchAll(new RegExp(MEDIA,'g'))].map(match=>match.slice(1).find(Boolean)))].slice(0,MAX_IMAGES);
}

// Only the four picture types, by what the data holds. SVG is never one of them.
export function embeddedImage(url) {
  if(url.length>MAX_EMBEDDED_CHARS+40)return false;
  const [,type,data]=EMBEDDED.exec(url) || [];
  try{return !!type && data.length%4===0 && STARTS[type].test(atob(data.slice(0,24)));}catch{return false;}
}

// What renderMarkdown needs to show the images of one message, and the text its
// Copy button gives. `show(source,label)` builds one image, or a note without a source.
export function messageImages(text,{address,show}) {
  const tag=new RegExp(MEDIA,'y'),seen=[];let paths=null,embedded=0;
  const shown=(raw,label)=>seen.push({raw,text:label?`[Image: ${label}]`:'[Image]'});
  return {
    // A named file at this position, or null when the text says something else.
    media(source,at) {
      tag.lastIndex=at;const match=tag.exec(source);if(!match)return null;
      const path=match.slice(1).find(Boolean),index=(paths ||= mediaPaths(text)).indexOf(path);
      return {end:tag.lastIndex,build(label='',raw=match[0]){shown(raw,label);return show(index<0?null:address(index),label);}};
    },
    // Embedded pictures only. Anything else that calls itself an image gets a note.
    embedded(url,label,raw) {
      if(!/^data:image\//i.test(url))return null;
      shown(raw,label);return show(embedded++<MAX_EMBEDDED && embeddedImage(url)?url:null,label);
    },
    // Code keeps its words, so remember where they are for Copy.
    code(source){for(const line of source.split('\n'))if(/MEDIA:|data:image\//i.test(line))seen.push({raw:line.trim()});},
    copyText() {
      if(!seen.some(item=>item.text))return text;
      let copy='',from=0;
      for(const item of seen){
        const at=text.indexOf(item.raw,from);if(at<0)continue;
        copy+=text.slice(from,at)+(item.text ?? item.raw);from=at+item.raw.length;
      }
      return copy+text.slice(from);
    }};
}

// The full-size view. It covers the page, keeps focus inside and gives it back.
export function openImage({doc,root,h,icon,source,label,opener,note}) {
  const shell=root.querySelector('.app-shell'),name=label || 'Image',picture=h('img',{src:source,alt:name});
  const close=h('button',{type:'button',class:'image-view-close','aria-label':'Close image'},icon('close'));
  const overlay=h('div',{class:'dialog-overlay image-view',role:'dialog','aria-modal':'true','aria-label':name},picture,close);
  const finish=(focus=true)=>{
    if(!overlay.isConnected)return;
    overlay.remove();shell?.removeAttribute('inert');
    if(focus && opener.isConnected)opener.focus({preventScroll:true});
  };
  picture.addEventListener('error',()=>picture.replaceWith(note()),{once:true});
  close.addEventListener('click',()=>finish());
  overlay.addEventListener('click',event=>{if(event.target===overlay)finish();});
  overlay.addEventListener('keydown',event=>{
    if(event.key==='Escape'){event.preventDefault();event.stopPropagation();finish();}
    if(event.key==='Tab'){event.preventDefault();close.focus();}
  });
  shell?.setAttribute('inert','');root.append(overlay);close.focus();
  return finish;
}
