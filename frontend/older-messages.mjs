// Older messages load when the reader scrolls up to them. A quiet line at the top
// says so, and is the button for everyone else. Nothing loads because a chat is short: the reader must scroll.
const MAX_PAGES=5;

export function observeOlder(messages,{current,more,load,failed}) {
  let reader=false,busy=false,stopped=false,disposed=false;
  const size=()=>({top:messages.scrollTop,height:messages.scrollHeight,view:messages.clientHeight});
  let last=size();
  // Two screens, so that a page is usually there before the reader reaches the top.
  const near=()=>Math.max(800,2*messages.clientHeight);
  const active=()=>!disposed && !stopped && current() && more();
  const stop=error=>{stopped=true;if(!disposed && current())failed(error);};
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
    }catch(error){stop(error);}
    finally{busy=false;last=size();}
  }
  // Only scrolling counts. A tap can make the app adjust the position by itself.
  const keys=new Set(['ArrowUp','PageUp','Home',' ']);
  const scrolls=event=>{
    if(event.type==='pointerdown' && event.target!==messages || event.type==='keydown' && !keys.has(event.key))return;
    reader=true;
  },tapped=()=>{reader=false;};
  const scrolled=()=>{
    // A growing window or shrinking content can also lower the position. Only a reader does this.
    const now=size(),up=now.top<last.top && now.height>=last.height && now.view<=last.view;last=now;
    if(up && reader && !busy && now.top<near() && active())void run();
  };
  // On the chat itself a press is a drag of its scroll bar.
  const inputs=['wheel','touchmove','pointerdown','keydown'];
  for(const name of inputs)messages.addEventListener(name,scrolls,{passive:true});
  messages.addEventListener('click',tapped,true);messages.addEventListener('scroll',scrolled,{passive:true});
  return {
    // After a failure only the reader starts again, with the button.
    stop,
    resume(){stopped=false;last=size();},
    destroy(){
      disposed=true;for(const name of inputs)messages.removeEventListener(name,scrolls);
      messages.removeEventListener('click',tapped,true);messages.removeEventListener('scroll',scrolled);
    }
  };
}
