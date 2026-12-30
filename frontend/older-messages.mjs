// Older messages load when the reader scrolls up to them. The button stays for
// everyone else. Nothing loads because a chat is short: the reader must scroll.
const MAX_PAGES=5;

export function observeOlder(messages,{current,more,load,failed}) {
  let reader=false,busy=false,stopped=false,disposed=false;
  const size=()=>({top:messages.scrollTop,height:messages.scrollHeight,view:messages.clientHeight});
  let last=size();
  const near=()=>Math.max(400,messages.clientHeight);
  const active=()=>!disposed && !stopped && current() && more();
  async function run() {
    busy=true;
    try{
      // One page can be nothing but folded steps, so go on until there is something to read.
      for(let pages=0;pages<MAX_PAGES && active();pages++){
        const before=messages.scrollHeight;
        if(!await load() || disposed)break;
        last=size();
        if(messages.scrollTop>=near() || messages.scrollHeight-before>=near())break;
      }
    }catch(error){stopped=true;if(!disposed && current())failed(error);}
    finally{busy=false;last=size();}
  }
  const touched=()=>{reader=true;};
  const scrolled=()=>{
    // A growing window or shrinking content can also lower the position. Only a reader does this.
    const now=size(),up=now.top<last.top && now.height>=last.height && now.view<=last.view;last=now;
    if(up && reader && !busy && now.top<near() && active())void run();
  };
  const inputs=['wheel','touchstart','pointerdown','keydown'];
  for(const name of inputs)messages.addEventListener(name,touched,{passive:true});
  messages.addEventListener('scroll',scrolled,{passive:true});
  return {
    // After a failure only the reader starts again, with the button.
    resume(){stopped=false;last=size();},
    destroy(){disposed=true;for(const name of inputs)messages.removeEventListener(name,touched);messages.removeEventListener('scroll',scrolled);}
  };
}
