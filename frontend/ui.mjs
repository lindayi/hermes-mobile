import {decodeOptions, serializeCredential, fromBase64url} from './webauthn.mjs';
import {renderMarkdown} from './markdown.mjs';
import {toolWords,toolName} from './tool-details.mjs';
import {createModelControls} from './model-controls.mjs';
import {createSessionSwipe} from './session-swipe.mjs';
import {observeDisclosureReachability} from './disclosure-reachability.mjs';
import {observeLatest} from './jump-latest.mjs';
import {observeTurnFolds,openTurns,workedFor} from './turn-fold.mjs';
import {markHistoryNode,backgroundPlacement} from './background-placement.mjs';
import {messageImages,openImage} from './model-images.mjs';
import {atBottom,keepPlace} from './reading-place.mjs';
import {MAX_PAGES,trackSaved} from './outside-messages.mjs';
import {createMessageQueue} from './message-queue.mjs';
import {observeOlder} from './older-messages.mjs';
import {createChatMemory,readingMarks,restoreMarks,sameNode,watchOpened} from './chat-memory.mjs';
import {approvalWords,commandLines,modelName,age,jobLine,resultPreview,scheduleWords,seconds as jobTime,sessionGroup,sessionLine,sourceName,stepWords,timeLeft} from './plain-words.mjs';
import {MAX_ATTACHMENTS,TOO_MANY,chosenFiles,createFileOpener,fileChip,heicPhoto,isHeic,isPhoto,linksTrap,uploadAll,usableFiles} from './attached-files.mjs';
import {BASE} from './api.mjs';

// Presentation only: these dates never participate in transcript ordering.
export function formatMessageTime(value, {locale, timeZone} = {}) {
  let date,fraction='';
  if(typeof value==='number') {
    // Numeric transport is Unix seconds, never browser milliseconds.
    if(!Number.isFinite(value) || value<0 || value>=253402300800)return null;
    // Fail closed on exponent-form precision instead of dropping or embedding it.
    const decimal=/^\d+(?:\.(\d+))?$/.exec(String(value));
    if(!decimal)return null;
    date=new Date(Math.floor(value)*1000);
    fraction=decimal[1] || '';
  } else if(typeof value==='string' && value.length<=64) {
    const match=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if(!match)return null;
    const [,year,month,day,hour,minute,second,decimals,zone]=match;
    const local=new Date(`${year}-${month}-${day}T00:00:00Z`);
    if(!Number.isFinite(local.getTime()) || local.toISOString().slice(0,10)!==`${year}-${month}-${day}` || Number(hour)>23 || Number(minute)>59 || Number(second)>59 || (zone!=='Z' && (Number(zone.slice(1,3))>23 || Number(zone.slice(4))>59)))return null;
    date=new Date(value);fraction=decimals || '';
  } else return null;
  if(!Number.isFinite(date.getTime()) || date.getTime()<0 || date.getUTCFullYear()>9999)return null;
  const options={timeZone,year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'};
  // Keep recorded fractional precision; Date is only used for calendar/timezone conversion.
  const datetime=date.toISOString().replace(/\.\d{3}Z$/,`.${fraction.padEnd(3,'0')}Z`);
  return {datetime,text:new Intl.DateTimeFormat(locale,options).format(date),
    title:new Intl.DateTimeFormat(locale,{...options,second:'2-digit',timeZoneName:'long'}).format(date)};
}

export async function mountApp(doc, api, win = doc.defaultView) {
  const root = doc.getElementById('app');
  const state = {user:null,view:'chats',session:null,query:'',searchOpen:false,offset:0,kind:'chats'};
  let content, nav, routeVersion = 0, authGeneration=0, destroyed=false;
  let stream = null, cancelTracking=null, headerState=null;
  let stopDisclosureReachability=null;
  let closeEditor=null, stopExtras=null, approvalState=null, currentModelSync=null, currentSends=null, currentQueue=null, openingSession=null, stopPushPresence=null,
    approvalHistoryAnchors=null;
  let pushIdentity={client_id:win.crypto.randomUUID(),sequence:0},pushIdentityKey=null,releasePushIdentity=null,pushRequest=null;
  const handledApprovals=new Set(),handledApprovalDetails=new Map(),locallyExpiredApprovals=new Set(),mountedLocallyExpiredApprovals=new Set();
  const maxHandledApprovals=100;
  const approvalDecisionStates=new Map(),maxApprovalDecisionStates=1000;
  let approvalDecisionAuthorityRevision=0;
  const finalApprovalStatuses=new Set(['resolved','resolved_external','cancelled','expired']);
  const approvalStatusRank={pending:0,sending:1,unknown:2};
  const preferredApprovalStatus=(fresh,cached,cachedIsLocalExpiry=false)=>{
    if(finalApprovalStatuses.has(fresh))return fresh;
    if(finalApprovalStatuses.has(cached)
        && !(cached==='expired' && cachedIsLocalExpiry && ['sending','unknown'].includes(fresh)))return cached;
    return (approvalStatusRank[cached] ?? 0)>(approvalStatusRank[fresh] ?? 0)?cached:fresh;
  };
  const approvalKey=item=>`${state.user?.id}:${item.run_id}:${item.id || item.request_id}`;
  const approvalDecisionKey=(owner,sessionId,item)=>JSON.stringify([owner,sessionId,item.run_session_id,
    item.run_id,item.request_id,item.id]);
  const approvalDecisionIdentity=(owner,sessionId,item)=>({
    owner,canonicalSessionId:sessionId,id:item.id,session_id:item.session_id,
    run_session_id:item.run_session_id,run_id:item.run_id,request_id:item.request_id
  });
  const approvalDispatchedResult=(record,status,error)=>approvalState?.decision(record,status,error);
  const retainApprovalDecision=(key,record)=>{
    if(approvalDecisionStates.get(key)===record){
      approvalDecisionStates.delete(key);approvalDecisionStates.set(key,record);return true;
    }
    while(approvalDecisionStates.size>=maxApprovalDecisionStates){
      const evictable=[...approvalDecisionStates].find(([oldKey,old])=>
        oldKey!==key && !old.dispatched && !old.needsFreshAuthority);
      if(!evictable)return false;
      approvalDecisionStates.delete(evictable[0]);
    }
    approvalDecisionStates.set(key,record);return true;
  };
  const hasApprovalDecisionCapacity=key=>approvalDecisionStates.size<maxApprovalDecisionStates
    || [...approvalDecisionStates].some(([oldKey,old])=>
      oldKey!==key && !old.dispatched && !old.needsFreshAuthority);
  const settleApprovalDecision=(owner,sessionId,item,status)=>{
    const record=approvalDecisionStates.get(approvalDecisionKey(owner,sessionId,item));
    if(!record)return;
    record.dispatched=false;record.needsFreshAuthority=false;record.status=status;
    record.state.pending=false;record.state.decisionStarted=false;record.state.dispatched=false;
    record.state.uncertain=false;record.state.needsFreshAuthority=false;record.state.error='';
  };
  const markApprovalDecisionUncertain=(owner,sessionId,item)=>{
    const record=approvalDecisionStates.get(approvalDecisionKey(owner,sessionId,item));
    if(!record)return;
    record.dispatched=true;record.needsFreshAuthority=false;record.status='unknown';
    record.state.pending=false;record.state.decisionStarted=false;record.state.dispatched=true;
    record.state.uncertain=true;record.state.needsFreshAuthority=false;
  };
  const approvalDetailsUnavailable=item=>item?.status==='details_unavailable' || item?.details_unavailable===true;
  const locallyExpiredApproval=key=>locallyExpiredApprovals.has(key)||mountedLocallyExpiredApprovals.has(key);
  const rememberHandledApproval=(key,item,status,locallyExpired=false)=>{
    handledApprovals.delete(key);
    handledApprovals.add(key);
    if(item)handledApprovalDetails.set(key,{...item,status,executable:false,choices:[]});
    if(locallyExpired){locallyExpiredApprovals.add(key);mountedLocallyExpiredApprovals.add(key);}
    else{locallyExpiredApprovals.delete(key);mountedLocallyExpiredApprovals.delete(key);}
    while(handledApprovals.size>maxHandledApprovals){
      const oldest=handledApprovals.values().next().value;
      handledApprovals.delete(oldest);handledApprovalDetails.delete(oldest);locallyExpiredApprovals.delete(oldest);
    }
  };
  function leaveConversation(){
    dropCommands();fileOpener.stop();
    keepView?.();keepView=null;
    stopDisclosureReachability?.();stopDisclosureReachability=null;stopPushPresence?.();stopPushPresence=null;
    currentModelSync=null;currentSends=null;currentQueue=null;openingSession=null;closeEditor?.(false);reader?.close(false);closeDetails?.(false);closeImage?.(false);closeImage=null;stopExtras?.();stopExtras=null;approvalState=null;
    for(const [key,record] of approvalDecisionStates)if(record.owner===state.user?.id
        && !record.dispatched && !record.needsFreshAuthority && !record.rejectedUnavailable){
      record.state.pending=false;record.state.decisionStarted=false;
      approvalDecisionStates.delete(key);
    }
    mountedLocallyExpiredApprovals.clear();headerState?.destroy();headerState=null;
    root.querySelector('[data-rename-dialog]')?.remove();
  }
  function disconnect(){const cancel=cancelTracking;cancelTracking=null;cancel?.();stream?.close();stream=null;}
  // The last view of a chat, for showing it at once when it is opened again.
  const memory=createChatMemory(doc);let keepView=null;
  const drafts = new Map();
  // Which send the draft of a chat belongs to: its key, or null once the reader
  // typed something else. After a reload it is not known, and the words decide.
  const draftOf = new Map();
  const attempts = new Map();
  const photoPrompt='Please describe the attached image(s), including any visible text.',filePrompt='Please look at the attached file(s).';
  const ownText=input=>input===photoPrompt || input===filePrompt?'':input;
  const usualWords=photos=>photos.some(photo=>photo.kind==='file')?filePrompt:photoPrompt;
  // One record for each message sent from here, by its idempotency key, until its
  // outcome is known: {owner,sessionId,attempt,raw,photos,state,at}. It owns the text
  // and the photos and files (both are in photos), so an answer settles its own message and nothing else, whatever
  // was written, picked or sent since. The state is sending, uncertain, or returned
  // when photos of a message that was not sent wait for their chat. Memory only.
  const sends = new Map();
  const sendsOf=(sessionId,status)=>[...sends.values()].filter(record=>record.sessionId===sessionId && (!status || record.state===status));
  const dropPreview=photo=>{if(photo.previewUrl)win.URL?.revokeObjectURL?.(photo.previewUrl);photo.previewUrl='';};
  const endSend=sendKey=>{for(const photo of sends.get(sendKey)?.photos || [])dropPreview(photo);sends.delete(sendKey);};
  // What a Queue request could not keep while its chat was closed, for when it is opened
  // again: files of an upload that was cut off, or attachments of a refused request.
  const leftFromQueue = new Map();
  const clearSends=()=>{leftFromQueue.clear();for(const sendKey of [...sends.keys()])endSend(sendKey);};
  const clearAttempt=(sessionId,sendKey)=>{
    if(attempts.get(sessionId)?.idempotency_key!==sendKey)return;
    attempts.delete(sessionId);storage.set(key(`attempt:${sessionId}`),null);currentModelSync?.(state.user?.id,sessionId);
  };
  // What the reader has in the box. Text that is on its way is in its record instead.
  const boxText=sessionId=>sends.get(draftOf.get(sessionId))?.state==='sending'?'':drafts.get(sessionId) ?? storage.get(key(`draft:${sessionId}`)) ?? '';
  // Of that, what is not just the copy of a message that is still open.
  const writtenText=(sessionId,text)=>sends.has(draftOf.get(sessionId))?'':text;
  const setDraft=(sessionId,text)=>{drafts.set(sessionId,text);storage.set(key(`draft:${sessionId}`),text);draftOf.set(sessionId,null);};
  // Text that was not sent goes back in front of anything typed since.
  const unsentText=(raw,typed)=>!typed.trim()?raw:!raw.trim() || typed.trim()===raw.trim()?typed:`${raw.trimEnd()}\n\n${typed}`;
  // Identity state survives route replacement; a new row is not a new operation.
  const deletions = new Map();
  const deletionKey=(owner,id)=>JSON.stringify([owner,id]);
  const storage = {get(key,persistent=false) { try { return (persistent ? win.localStorage : win.sessionStorage).getItem(key); } catch { return null; } }, set(key,value,persistent=false) {try { const store=persistent ? win.localStorage : win.sessionStorage;value == null ? store.removeItem(key) : store.setItem(key,value); } catch { /* private browsing may disable storage */ }}};
  const key = name => `hermes:${state.user?.id}:${name}`;
  const attachmentPath=(sessionId,kind,id='')=>`/sessions/${encodeURIComponent(sessionId)}/${kind==='file'?'files':'attachments'}${id && `/${id}`}`;
  const attachmentURL=(sessionId,kind,id)=>`${BASE}app-api${attachmentPath(sessionId,kind,id)}`;
  const validNotificationId=value=>typeof value==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  const transientReadFailure=error=>error?.status==null || error.status===0
    || error.status===408 || error.status===429 || error.status>=500 && error.status<600;
  const h = (tag, attrs = {}, ...children) => {
    const el = doc.createElement(tag);
    for (const [key,value] of Object.entries(attrs)) {
      if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
      else if (value !== false && value != null) el.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat(Infinity)) if (child != null) el.append(child.nodeType ? child : doc.createTextNode(String(child)));
    return el;
  };
  const messageTime=(value,label='')=>{
    const formatted=formatMessageTime(value);if(!formatted)return null;
    const prefix=label ? `${label} ` : '';
    return h('time',{class:'message-time',datetime:formatted.datetime,title:prefix+formatted.title,'aria-label':prefix+formatted.title},prefix+formatted.text);
  };
  // Below an answer: today only the time, before that also the day. The full date is in its title.
  const answerFoot=(value,copy)=>{
    const time=messageTime(value);
    if(time){
      const at=new Date(time.getAttribute('datetime')),now=new Date();
      time.textContent=at.toLocaleString(undefined,{...(at.toDateString()===now.toDateString()?{}:{month:'short',day:'numeric'}),...(at.getFullYear()===now.getFullYear()?{}:{year:'numeric'}),hour:'numeric',minute:'2-digit'});
    }
    return h('div',{class:'message-foot'},copy,time);
  };
  const button = (text, action, cls = 'secondary', attrs = {}) => h('button', {type:'button',class:cls,onclick:action,...attrs}, text);
  const field = (label,name,type = 'text',value = '') => h('label', {class:'field'},h('span',{},label),h('input',{name,type,value,required:true,autocomplete:type === 'password' ? 'off' : 'name'}));
  const brand = () => h('div',{class:'brand'},h('img',{src:'/hermes/icons/hermes.svg',alt:'',width:36,height:36}),h('span',{},'Hermes'));
  const notice = h('div', {class:'notice',role:'status','aria-live':'polite',hidden:true});
  let noticeOwner=null;
  function inform(message, error = false, owner=null) { noticeOwner=owner; notice.textContent = message; notice.hidden = !message; notice.classList.toggle('error',error); }
  // Its messages take away only their own, never a message about something else.
  const fileNotice={},fileOpener=createFileOpener({win,read:(path,signal)=>api.request(path,{blob:true,signal}),ended:()=>expiredSession(),
    say:(text,error=false)=>{if(text || noticeOwner===fileNotice)inform(text,error,text?fileNotice:null);}});
  function errorMessage(error) { return error.name === 'NotAllowedError' ? 'Passkey request cancelled or not allowed. Try again when you are ready.' : error.message || 'Something went wrong. Please try again.'; }
  async function action(control, fn) {
    if (control?.disabled) return;
    if (control) control.disabled = true;
    inform('');
    try { await fn(); } catch (error) { if(control && !control.isConnected)return; if(error.status===401 && state.user)expiredSession();inform(errorMessage(error),true); }
    finally { if (control) control.disabled = control.dataset.locked === 'true'; }
  }
  async function ceremony(kind, body = {}) {
    if (!win.PublicKeyCredential || !win.navigator.credentials) throw new Error('Passkeys are not supported here. Open Hermes in a secure, supported browser.');
    const begin = await api.request(`/auth/${kind}/options`, {method:'POST',body});
    const creating = kind === 'register' || kind === 'recovery';
    const credential = await win.navigator.credentials[creating ? 'create' : 'get']({publicKey:decodeOptions(begin.publicKey || begin.options)});
    return api.request(`/auth/${kind}/${kind === 'verify' ? 'finish' : 'verify'}`, {method:'POST',body:{[creating ? 'enrollment_id' : 'challenge_id']:begin[creating ? 'enrollment_id' : 'challenge_id'],credential:serializeCredential(credential)}});
  }
  function showAuth(mode = 'login') {
    root.replaceChildren(h('main',{class:'auth-shell'},h('header',{},brand()),notice,
      h('section',{class:'auth-card'},
        h('h1',{},mode === 'recovery' ? 'Recover access' : mode === 'register' ? 'Create account' : 'Sign in'),
        mode !== 'login' ? enrollment(mode) : h('div',{class:'stack'},
          button('Sign in with a passkey', e => action(e.currentTarget, async () => { await ceremony('login'); await start(); }), 'primary'),
          button('Use an invitation', () => showAuth('register'),'quiet'),
          button('Recover access',()=>showAuth('recovery'),'quiet'),
          h('p',{class:'caption'},'Use Face ID, Touch ID, your device PIN, or a security key.')))));
  }
  function enrollment(mode) {
    const recovery=mode==='recovery';
    return h('form',{class:'stack',onsubmit:e => {
      e.preventDefault(); const form = e.currentTarget;
      action(form.querySelector('button'), async () => { await ceremony(recovery ? 'recovery' : 'register',{code:form.elements.code.value.trim(),display_name:form.elements.display_name.value.trim()}); form.reset(); await start(); });
    }},field(recovery ? 'One-use recovery code' : 'Invitation or owner setup code','code','password'),field('Your name','display_name'),
    h('p',{class:'caption'},recovery ? 'This code is consumed immediately. Previous sessions are revoked. Complete the new passkey now; interrupted recovery needs another saved code.' : 'Invitations create a separate account. Only an administrator’s one-use setup code can enroll the owner.'),
    h('button',{type:'submit',class:'primary'},recovery ? 'Create replacement passkey' : 'Create a passkey'),button('Back to sign in',() => showAuth(),'quiet'));
  }
  // Text-only status symbols and one stroke family keep mechanical controls neutral.
  const paths = {info:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18 M12 8v.01 M12 11.5V16',account:'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M4 21c1-4 4-6 8-6s7 2 8 6',close:'M6 6l12 12 M18 6L6 18',file:'M6 3h8l5 5v13H6z M14 3v5h5',down:'M12 4v16 M6 14l6 6 6-6',up:'M12 20V4 M6 10l6-6 6 6',trash:'M4 6h16 M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7 M14 10v7',progress:'M12 3a9 9 0 1 1-9 9',clock:'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18 M12 7v5l3 2',refresh:'M20 8a8 8 0 1 0 0 8 M20 3v5h-5',search:'M16 16l5 5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',plus:'M12 5v14 M5 12h14',chevron:'M6 9l6 6 6-6',newchat:'M12 5H6.5A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19h11a1.5 1.5 0 0 0 1.5-1.5V12 M10 14l.6-2.8L18 3.8l2.2 2.2-7.4 7.4z',chats:'M4 4h16v12H9l-5 4Z',inbox:'M4 4h16v16H4Z M4 13h5l2 3h2l2-3h5',jobs:'M4 6h16v14H4Z M8 3v6 M16 3v6 M4 11h16',settings:'M4 7h16 M7 12h10 M10 17h4',back:'M15 5l-7 7 7 7',more:'M5.5 12h.01 M12 12h.01 M18.5 12h.01',edit:'M4 20l1-6L16 3l5 5L10 19Z M13 6l5 5',copy:'M8 8h12v12H8Z M16 8V4H4v12h4',send:'M12 20V4 M5 11l7-7 7 7',stop:'M6 6h12v12H6Z',expand:'M14 4h6v6 M20 4l-7 7 M10 20H4v-6 M4 20l7-7',disclosure:'M9 5l7 7-7 7',check:'M5 12.5l4.5 4.5L19 7.5',skip:'M6 12h12',image:'M3 5h18v14H3Z M3 15l5-5 4 4 3-3 6 6 M15 9h.01'};
  const icon=name=>{
    const svg=doc.createElementNS('http://www.w3.org/2000/svg','svg');
    for(const [key,value] of Object.entries({'aria-hidden':'true',focusable:'false',class:'ui-icon',viewBox:'0 0 24 24',width:18,height:18,fill:'none',stroke:'currentColor','stroke-width':name==='more'?3:1.7,'stroke-linecap':'round','stroke-linejoin':'round'}))svg.setAttribute(key,value);
    const path=doc.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',paths[name]);svg.append(path);return svg;
  };
  const statusSymbol=state=>{if(state==='running'){const ring=icon('progress');ring.classList.add('progress-ring');return ring;}return icon('clock');};
  const disclosure=()=>h('span',{'aria-hidden':'true',class:'disclosure-icon'},icon('disclosure'));
  const date = seconds => seconds ? new Date(seconds * 1000).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}) : 'Not available';
  const empty = (title, text) => h('div',{class:'empty'},h('h2',{},title),text ? h('p',{class:'muted'},text) : null);
  // From 900 px the list stays beside the chat. `page` holds the list, Scheduled or Settings,
  // and `content` holds the chat. On a narrow screen both are the same node. When a wide
  // screen gets narrow with a chat open, the page is kept aside until Back or a wide screen.
  const wideScreen=win.matchMedia?.('(min-width: 900px)');
  let wide=false,side=null,page=null,placed=false,pageVersion=0,pageTop=0,stopPage=null,listChanged=null;
  const apart=()=>page!==content,chatOpen=()=>Boolean(content?.classList.contains('conversation'));
  const openId=()=>apart() && chatOpen()?state.session?.id:null;
  const listShown=()=>state.view==='chats' && Boolean(page?.isConnected) && !page.classList.contains('conversation');
  // A notification that could not be opened belongs to the chat side, never to the list side.
  const failedOpen=()=>Boolean(content?.querySelector('.notification-target-retry'));
  const noChat=()=>h('p',{class:'no-chat muted'},state.user?.status==='ready'?'No chat is open. Choose a session or start a new chat.':'No chat is open.');
  const backLabel=()=>apart() && !wide && state.view!=='chats'?'Back':'Back to chats';
  function leavePage(){listChanged=null;reader?.close(false);stopPage?.();stopPage=null;}
  function placeSides(){
    const frame=content.parentElement;frame.toggleAttribute('data-wide',wide);
    if(wide){side ||= h('section',{class:'side','aria-label':'Sessions, Scheduled and Settings'});content.before(side,nav);}
    else{side?.remove();frame.append(nav);}
    content.querySelector('.chat-back')?.setAttribute('aria-label',backLabel());
  }
  // The page comes back as it was. Only its data is read again.
  function showPage(){
    page.scrollTop=pageTop;markTab(state.view);updatePendingDeletions();listChanged?.(true);
  }
  function takePageBack(){content.replaceChildren(...side.childNodes);page=content;side=null;showPage();}
  function markOpen(){
    const id=openId();let found=false;
    for(const row of page.querySelectorAll('.session-row')){
      if(row.dataset.sessionId===id){found=true;row.setAttribute('aria-current','true');}else row.removeAttribute('aria-current');
    }
    listChanged?.(Boolean(id) && !found);
  }
  function closeChat(){
    if(inChat){inChat=false;win.history.replaceState({hermesChat:''},'');}
    disconnect();leaveConversation();routeVersion++;
    content.classList.remove('conversation');content.replaceChildren(noChat());markOpen();
  }
  function back(){
    if(!apart())return navigate('chats');
    closeChat();if(!wide)takePageBack();
  }
  function onWidth(){
    if(destroyed || wide===wideScreen.matches || !content?.isConnected)return;
    const focused=doc.activeElement,moves=!chatOpen() && !failedOpen();wide=wideScreen.matches;
    if(wide){
      if(page!==content){placeSides();showPage();}
      else if(moves && placed){
        pageTop=content.scrollTop;const nodes=[...content.childNodes];placeSides();page=side;side.append(...nodes);content.replaceChildren(noChat());showPage();
      }else{placeSides();page=side;if(moves)content.replaceChildren(noChat());void navigate('chats',{quiet:true});}
    }else{
      pageTop=side.scrollTop;const kept=side;placeSides();
      if(moves){side=kept;takePageBack();}
    }
    if(moves && focused!==doc.activeElement && page.contains(focused))focused.focus({preventScroll:true});
  }
  wideScreen?.addEventListener?.('change',onWidth);
  function shell() {
    content = h('main',{id:'main',class:'content',tabindex:'-1'});
    nav = h('nav',{'aria-label':'Main navigation',class:'bottom-nav'},
      ...Object.entries({chats:'Sessions',scheduled:'Scheduled'}).map(([view,label])=>button(label,()=>navigate(view),'nav-item',{'data-view':view,'aria-label':label})),
      button([icon('newchat'),h('span',{},'New chat')],e=>action(e.currentTarget,async()=>{
        // A button left over from another account or an older screen does nothing.
        const version=routeVersion,owner=state.user?.id,bar=nav;
        const current=()=>!destroyed && version===routeVersion && owner && owner===state.user?.id && bar===nav && bar.isConnected;
        if(!bar.contains(e.target) || !current())return;
        const session=await api.request('/sessions',{method:'POST',body:{title:'New chat'}});
        if(current())await openSession(session);
      }),'primary nav-new',{'aria-label':'New chat',hidden:state.user?.status!=='ready'}));
    root.replaceChildren(h('a',{class:'skip-link',href:'#main'},'Skip to content'),h('div',{class:'app-shell'},
      notice,content,nav));
    wide=Boolean(wideScreen?.matches);side=null;page=content;placed=false;
    if(wide){placeSides();page=side;content.replaceChildren(noChat());}
  }
  // New results on the Scheduled tab. A reply without the number changes nothing.
  function countResults(value) {
    if(!Number.isSafeInteger(value) || value<0)return;
    const tab=nav?.querySelector('[data-view=scheduled]');if(!tab)return;
    tab.querySelector('.nav-count')?.remove();
    if(value)tab.append(h('span',{class:'nav-count','aria-hidden':'true'},value>99?'99+':String(value)));
    tab.setAttribute('aria-label',value?`Scheduled, ${value} new result${value===1?'':'s'}`:'Scheduled');
  }
  // The title row of a page. It stays in place while the page scrolls.
  const pageHead=(title,tools=[],before=null)=>h('div',{class:'page-top'},h('div',{class:'page-heading'},before,h('div',{},h('h1',{},title)),tools.length?h('div',{class:'page-tools'},...tools):null));
  const markTab=view=>{for(const item of nav.querySelectorAll('[data-view]'))item.setAttribute('aria-current',item.dataset.view===view?'page':'false');};
  // A chat has one history entry, so Back and the iPhone back swipe return to the
  // list. The Back button keeps that entry for the next chat: undoing it here would
  // finish later and could close a chat that was opened in the meantime.
  let inChat=false,listTop=null;
  const enterChat=id=>{
    const entry={hermesChat:id},held=win.history.state && 'hermesChat' in win.history.state;
    win.history[held?'replaceState':'pushState'](entry,'');inChat=true;
  };
  const onBack=()=>{if(destroyed || !inChat || !state.user || win.history.state?.hermesChat)return;inChat=false;void back();};
  win.addEventListener('popstate',onBack);
  async function navigate(view,{quiet=false}={}) {
    const toJobs=view==='jobs';if(view==='inbox' || toJobs)view='scheduled';
    if(!wide){
      if(inChat){inChat=false;win.history.replaceState({hermesChat:''},'');}
      disconnect();leaveConversation();routeVersion++;
      content.classList.remove('conversation');
    }else if(!quiet && !chatOpen()){routeVersion++;content.replaceChildren(noChat());}
    leavePage();placed=true;if(!wide){side=null;page=content;}
    if(state.user?.status !== 'ready') view='settings';
    if(view!=='settings')openSettings.clear();
    state.view = view;
    const version = ++pageVersion;
    if(!quiet)inform(state.user?.status !== 'ready' ? `Your profile is ${state.user.status}. Agent access is unavailable until setup is complete.` : '');
    markTab(view);
    page.replaceChildren(h('p',{class:'loading',role:'status'},'Loading…'));
    try {
      if (view === 'chats') {
        await chats(version);
        if(version===pageVersion && listTop!==null){page.scrollTop=listTop;listTop=null;}
      }
      else if(view === 'scheduled') await scheduled(version,toJobs);
      else if(view === 'settings') await settings(version);
      else page.replaceChildren(empty(view[0].toUpperCase()+view.slice(1),'Select refresh to load your information.'));
    } catch (error) {
      if (version !== pageVersion) return;
      if(error.status===401){expiredSession();return;}
      page.replaceChildren(empty('Couldn’t load this view.','Your data has not been changed.'),button('Try again',()=>navigate(view)));
      inform(errorMessage(error),true);
    }
  }
  function expiredSession() {authGeneration++;disconnect();leaveConversation();leavePage();pageVersion++;memory.clear();releasePresenceIdentity();routeVersion++;state.user=null;drafts.clear();draftOf.clear();attempts.clear();clearSends();api.clear();showAuth();inform('Your session expired. Sign in with your passkey to continue.',true);}
  async function signOut(remote=true) {
    if(remote)await api.request('/auth/logout',{method:'POST',body:{}});
    authGeneration++;disconnect();leaveConversation();leavePage();pageVersion++;memory.clear();releasePresenceIdentity();drafts.clear();draftOf.clear();attempts.clear();clearSends();
    try {for(const name of Object.keys(win.sessionStorage))if(name.startsWith(`hermes:${state.user?.id}:`))win.sessionStorage.removeItem(name);}catch{}
    try {for(const name of Object.keys(win.localStorage))if(name.startsWith(`hermes:${state.user?.id}:`))win.localStorage.removeItem(name);}catch{}
    api.clear();state.user=null;showAuth();inform('Signed out. Local drafts on this device were cleared.');
  }
  function oneTimeSecret(title,values) {
    page.replaceChildren(h('section',{class:'card stack'},h('h1',{},title),h('p',{class:'muted'},'Shown only once. Save this privately before leaving this screen. Do not post it publicly.'),h('pre',{class:'secret',tabindex:0},values.join('\n')),button('Done',()=>navigate('settings'),'primary')));
  }
  // A row of Settings that opens in place. It stays open when a change draws the page again.
  const openSettings=new Set();
  const settingRow=(name,title,note,value,body,cls='')=>h('details',{class:`setting ${cls}`.trim(),'data-section':name,open:openSettings.has(name),ontoggle:event=>{
    if(event.currentTarget.isConnected)openSettings[event.currentTarget.open?'add':'delete'](name);
  }},h('summary',{},h('span',{class:'setting-words'},h('span',{class:'setting-name'},title),note),h('span',{class:'setting-value'},value),disclosure()),body);
  async function settings(version) {
    const theme=h('select',{name:'theme','aria-label':'Appearance'},...['system','light','dark'].map(value=>h('option',{value},value[0].toUpperCase()+value.slice(1))));
    let savedTheme='system';try{savedTheme=win.localStorage.getItem('hermes:theme') || 'system';}catch{}
    theme.value=savedTheme;
    theme.addEventListener('change',()=>{doc.documentElement.dataset.theme=theme.value;try{win.localStorage.setItem('hermes:theme',theme.value);}catch{}});
    const rows={};
    const endpoints=state.user.role==='owner' ? ['/devices','/passkeys','/invites','/members'] : ['/devices','/passkeys'];
    const results=await Promise.allSettled(endpoints.map(path=>api.request(path)));
    if(version!==pageVersion)return;
    if(results.some(result=>result.status==='rejected' && result.reason.status===401)){expiredSession();return;}
    for(let i=0;i<endpoints.length;i++) {
      const name=endpoints[i].slice(1),result=results[i];
      const items=result.status==='fulfilled'?result.value.items || []:[],named=item=>`${item.label || item.display_name || item.id}${item.current?' (this device)':''}`;
      const section=h('div',{class:'setting-body'});
      for(const item of items) {
        const row=h('div',{class:'setting-row'},h('div',{},h('strong',{},item.label || item.display_name || item.id),h('p',{class:'caption'},item.current ? 'This device' : item.status || date(item.created_at))));
        const label=({devices:'Revoke device',passkeys:'Remove passkey',invites:'Revoke invitation',members:'Disable access'})[name];
        if(name!=='members' || item.role!=='owner')row.append(button(label,e=>action(e.currentTarget,async()=>{
          if(!await confirmChange(label+'?',name==='members' ? 'Web sessions will be revoked. Existing jobs and runs are not deleted or stopped by this action.' : `Apply to ${item.label || item.display_name || item.id}?`,{destructive:true}))return;
          await ceremony('verify');
          await api.request(`${endpoints[i]}/${encodeURIComponent(item.id)}${name==='members' ? '/disable' : ''}`,{method:name==='members' ? 'POST' : 'DELETE'});
          if(name==='devices' && item.current){await signOut(false);return;}
          await navigate('settings');inform('Security change saved.');
        }),'secondary'));
        if(name==='members' && item.role==='member' && item.status==='pending')row.append(button('Provision profile',e=>action(e.currentTarget,async()=>{
          if(!await confirmChange('Provision profile?',`Create a clean profile for ${item.display_name || item.id}? This does not activate agent access; it remains pending until an operator configures and verifies the runtime. Profiles are not filesystem sandboxes.`))return;
          await ceremony('verify');
          const result=await api.request(`/members/${encodeURIComponent(item.id)}/provision`,{method:'POST',body:{}});
          await navigate('settings');inform(`Profile setup: ${result.provisioning_status}. Account access remains pending; operator setup is required.`);
        }),'secondary'));
        section.append(row);
      }
      if(name==='devices')section.append(button('Revoke all devices',e=>action(e.currentTarget,async()=>{if(!await confirmChange('Revoke all devices?','Every web session, including this one, will be signed out.',{destructive:true}))return;await ceremony('verify');await api.request('/devices',{method:'DELETE'});await signOut(false);}),'secondary'));
      if(name==='passkeys')section.append(button('Add a passkey',passkeyForm,'secondary'));
      if(name==='invites')section.append(h('p',{class:'caption'},'Invite someone into a separate Hermes profile. Profiles are not filesystem sandboxes.'),button('Create invitation',inviteForm,'secondary'));
      const title=({devices:'Devices',passkeys:'Passkeys',invites:'Invite someone',members:'Members'})[name];
      rows[name]=settingRow(name,title,result.status==='rejected'?h('small',{class:'inline-error'},errorMessage(result.reason))
        :name==='invites'?items.length?h('small',{},`${items.length} invitation${items.length===1?'':'s'}`):null:items.length?h('small',{},items.map(named).join(', ')):null,name!=='invites' && result.status==='fulfilled'?String(items.length):'',section);
    }
    rows.recovery=settingRow('recovery','Recovery codes',null,'',h('div',{class:'setting-body'},h('p',{class:'caption'},'Keep a second passkey and offline recovery codes.'),
      button('Generate recovery codes',e=>action(e.currentTarget,async()=>{if(!await confirmChange('Replace recovery codes?','Any previous unused codes will stop working. Save the new codes offline.'))return;await ceremony('verify');const result=await api.request('/auth/recovery/codes',{method:'POST',body:{}});oneTimeSecret('Your recovery codes',result.codes);}),'secondary')));
    const group=(title,...lines)=>h('section',{class:'session-group'},h('div',{class:'group-head'},h('h2',{},title)),h('div',{class:'session-rows'},...lines));
    const ready=state.user.status==='ready',mine=()=>!destroyed && version===pageVersion;
    page.replaceChildren(pageHead('Settings',[],ready?button(icon('back'),()=>{if(mine())void navigate('chats');},'quiet icon-button page-back',{'aria-label':'Back to Sessions',title:'Back to Sessions'}):null),
      h('div',{class:'settings-groups'},group('App',h('label',{class:'setting setting-line'},h('span',{class:'setting-name'},'Appearance'),theme),notificationSettings(version)),
        group('Security',rows.devices,rows.passkeys,rows.recovery),rows.members?group('People',rows.members,rows.invites):null,
        h('div',{class:'settings-end'},button('Clear local drafts',()=>{drafts.clear();draftOf.clear();attempts.clear();clearSends();try{for(const name of Object.keys(win.sessionStorage))if(name.startsWith(`hermes:${state.user.id}:draft:`)||name.startsWith(`hermes:${state.user.id}:attempt:`)||name.startsWith(`hermes:${state.user.id}:queue:`))win.sessionStorage.removeItem(name);}catch{}if(apart() && chatOpen())void openSession(state.session);inform('Local drafts cleared. Server sessions are unchanged.');},'quiet'),h('p',{class:'caption'},'Drafts stay in this browser tab. Sessions are never kept for offline reading.'),button('Sign out',e=>action(e.currentTarget,()=>signOut()),'secondary'))));
  }
  // A push registration belongs to one sign-in. This record lives for one page
  // start: Settings may claim delivery only for an endpoint the server accepted.
  let pushRegistration={endpoint:null,failed:false,carried:null,renewal:null};
  const pushSupported=()=>!!(win.Notification && win.PushManager && win.navigator.serviceWorker);
  const pushEndpoint=subscription=>subscription?.endpoint ?? subscription?.toJSON().endpoint;
  async function pushReady() {
    let timer;
    try{return await Promise.race([win.navigator.serviceWorker.ready,new Promise((_,reject)=>{timer=win.setTimeout(()=>reject(new Error('Notification setup is not ready. Reload online and try again.')),10000);})]);}
    finally{win.clearTimeout(timer);}
  }
  async function registerPush(record,subscription) {
    try {
      const result=await api.request('/push/subscriptions',{method:'POST',body:subscription.toJSON()});
      record.endpoint=pushEndpoint(subscription);record.failed=false;record.carried=result?.preferences || null;
    }catch(error){record.endpoint=null;record.failed=true;throw error;}
  }
  function renewPush() {
    const record=pushRegistration={endpoint:null,failed:false,carried:null,renewal:null},owner=state.user.id;
    const current=()=>!destroyed && record===pushRegistration && owner===state.user?.id && win.Notification.permission==='granted';
    if(!pushSupported() || !current())return;
    // Never prompt and never create a subscription here. Opening the app does not wait.
    record.renewal=(async()=>{
      try {
        const subscription=await (await pushReady()).pushManager.getSubscription();
        if(!subscription || !current())return;
        const preferences=await api.request('/push/preferences');
        if(preferences?.enabled===true && current())await registerPush(record,subscription);
      }catch{} // Settings reports the unconfirmed registration.
    })();
  }
  function notificationSettings(version) {
    const owner=state.user?.id,record=pushRegistration,current=()=>!destroyed && version===pageVersion && owner===state.user?.id && state.view==='settings';
    const supported=pushSupported();
    const categories={completion:'Request completions',approval:'Approvals',attention:'Action needed or failures',scheduled:'Scheduled updates',operational:'Serious server alerts'};
    let saved,draft,subscription=null,known=false,busy=false;
    const status=h('p',{class:'caption',role:'status','aria-live':'polite'},'Loading notification preferences…');
    const deviceStatus=h('p',{class:'caption'});
    const controls=h('div',{class:'stack'}),retry=h('div',{});
    const master=button('Checking notifications…',()=>void change('master'),'push-master-switch',{'role':'switch','aria-label':'Notifications on this device','aria-checked':'false',disabled:true});
    const masterPanel=h('div',{class:'push-master'},h('div',{},h('h3',{},'Notifications on this device'),deviceStatus),master);
    const saveButton=button('Save',()=>void change('preferences'),'primary',{'aria-label':'Save notification preferences',disabled:true});
    const preferences=h('div',{class:'push-preferences stack',hidden:true},h('h3',{},'Notification preferences'),h('p',{class:'caption'},'These settings affect push on this device only. Inbox and WhatsApp are unchanged when a category is turned off.'),h('p',{class:'caption'},'Informative previews may expose sensitive content on your lock screen. Hide notification details replaces both title and preview with generic text.'),controls,saveButton);
    const testButton=button('Send test notification',()=>void testNotification(),'quiet',{disabled:true});
    const summaryNote=h('small',{}),summaryValue=h('span',{});
    const section=settingRow('notifications','Notifications',summaryNote,summaryValue,h('div',{class:'setting-body stack'},h('p',{class:'caption'},'On iPhone or iPad, open Share → Add to Home Screen, then launch Hermes from its icon. Notifications are best effort; your inbox keeps the result.'),masterPanel,preferences,status,retry,h('p',{class:'caption'},'Changes apply to notifications not yet sent. Already sent or displayed previews cannot be recalled.'),testButton),'notification-settings');
    const registered=()=>Boolean(subscription) && record.endpoint===pushEndpoint(subscription);
    const effective=()=>known && saved?.enabled===true && supported && win.Notification.permission==='granted' && registered();
    const dirty=()=>Boolean(saved && draft && (draft.hide_details!==saved.hide_details || Object.keys(categories).some(name=>draft.categories[name]!==saved.categories[name])));
    function validate(value) {
      if(!value || !Number.isSafeInteger(value.revision) || value.revision<0 || typeof value.enabled!=='boolean' || typeof value.hide_details!=='boolean' || !value.categories || Object.keys(categories).some(name=>typeof value.categories[name]!=='boolean'))throw new Error('Invalid preferences');
      return {revision:value.revision,enabled:value.enabled,categories:Object.fromEntries(Object.keys(categories).map(name=>[name,value.categories[name]])),hide_details:value.hide_details};
    }
    function accept(result) {
      // Preserve local edits, not stale values the user never changed.
      if(draft.hide_details===saved.hide_details)draft.hide_details=result.hide_details;
      for(const name of Object.keys(categories))if(draft.categories[name]===saved.categories[name])draft.categories[name]=result.categories[name];
      saved=result;draft.revision=saved.revision;draft.enabled=saved.enabled;
    }
    function acceptCarried() {
      // The server moved this browser's earlier choices to the new sign-in.
      const carried=record.carried && validate(record.carried);
      if(!carried || carried.revision<=saved.revision)return false;
      accept(carried);return true;
    }
    function render() {
      const on=effective();
      master.setAttribute('role',known?'switch':'button');
      if(known)master.setAttribute('aria-checked',String(on));else master.removeAttribute('aria-checked');
      master.disabled=busy || !known || !supported;
      master.textContent=!known?(saved?'Status unconfirmed':'Checking notifications…'):on?'Disable notifications':'Enable notifications';
      deviceStatus.textContent=!supported?'Push notifications are unavailable in this browser. Your inbox still works.':`Browser permission: ${win.Notification.permission}. ${!known?(saved?'Device status is unconfirmed.':'Checking device status…'):on?'Notifications are enabled.':!saved.enabled?'Notifications are disabled.':!subscription?'This browser is not subscribed.':win.Notification.permission!=='granted'?'Allow notifications in browser or device settings.':'This browser is not registered with Hermes. Enable notifications to try again.'}`;
      const SHORT={approval:'approvals',completion:'answers',scheduled:'scheduled results',attention:'failures',operational:'server alerts'},chosen=on?Object.keys(SHORT).filter(name=>saved.categories[name]).map(name=>SHORT[name]).join(', '):'';
      summaryValue.textContent=!supported?'Not available':!known?'':on?'On':'Off';summaryNote.textContent=chosen && chosen[0].toUpperCase()+chosen.slice(1);
      preferences.hidden=!on;saveButton.disabled=busy || !on || !dirty();testButton.disabled=busy || !on;
      if(!saved)return;
      if(!controls.childElementCount)for(const [name,label] of [...Object.entries(categories),['hide_details','Hide notification details']]) {
        const input=h('input',{type:'checkbox',name});
        input.addEventListener('change',()=>{
          if(!current() || busy || !effective())return;
          if(name in categories)draft.categories[name]=input.checked;else draft[name]=input.checked;
          retry.replaceChildren();status.textContent=dirty()?'Unsaved changes.':'';saveButton.disabled=!dirty();
        });
        controls.append(h('label',{class:'push-preference'},input,h('span',{},label)));
      }
      for(const input of controls.querySelectorAll('input')){input.checked=input.name in categories?draft.categories[input.name]:draft[input.name];input.disabled=busy;}
    }
    async function load() {
      if(!current() || busy)return;busy=true;known=false;saved=undefined;draft=undefined;controls.replaceChildren();retry.replaceChildren();render();status.textContent='Loading notification preferences…';
      try {
        const result=validate(await api.request('/push/preferences'));if(!current())return;
        saved=result;draft=structuredClone(saved);
        if(supported){
          const reg=await pushReady();if(!current())return;subscription=await reg.pushManager.getSubscription();if(!current())return;
          await record.renewal;if(!current())return;acceptCarried();
          if(saved.enabled && win.Notification.permission==='granted' && subscription && !registered() && !record.failed){
            try{await registerPush(record,subscription);}catch(error){if(error.status===401)throw error;}
            if(!current())return;acceptCarried();
          }
        }
        known=true;status.textContent='';
      }catch(error){
        if(!current())return;if(error.status===401){expiredSession();return;}
        status.textContent=saved?'Could not check notification status.':'Could not load notification preferences.';
        retry.append(button(saved?'Retry checking notifications':'Retry loading preferences',load));
      }finally{busy=false;if(current())render();}
    }
    async function reconcile() {
      if(!current() || busy)return;
      busy=true;known=false;retry.replaceChildren();render();status.textContent='Checking current notification settings…';
      try{
        const result=validate(await api.request('/push/preferences'));if(!current())return;
        if(result.revision<saved.revision)throw new Error('Stale preferences');
        accept(result);known=true;
        status.textContent='Current notification settings checked. '+(dirty()?'Your choices are unsaved; review and Save to apply them.':'Your choices match the current settings.');
      }catch(error){
        if(!current())return;if(error.status===401){expiredSession();return;}
        status.textContent='Notification status is unconfirmed. The change may have been saved. Your choices are kept locally; check again before making changes.';
        retry.append(button('Retry checking notifications',reconcile));
      }finally{busy=false;if(current())render();}
    }
    async function change(kind,retryPayload=null) {
      if(!current() || busy || !known || !saved)return;
      const enabling=kind==='master'?(retryPayload?retryPayload.enabled:!effective()):null;
      // A master action changes only the saved master value, never unsaved choices.
      const next=structuredClone(retryPayload || (kind==='master'?{...saved,enabled:enabling}:draft));
      const focused=section.contains(doc.activeElement)?doc.activeElement:null;
      let putStarted=false,focusMoved=false;const moved=()=>{focusMoved=true;};
      busy=true;retry.replaceChildren();render();doc.addEventListener('focusin',moved);win.addEventListener('blur',moved);
      status.textContent=kind==='master'?(enabling?'Enabling notifications…':'Disabling notifications…'):'Saving notification preferences…';
      try {
        if(kind==='master' && enabling){
          const permission=win.Notification.permission==='granted'?'granted':await win.Notification.requestPermission();if(!current())return;
          if(permission!=='granted')throw new Error('Notifications were not allowed. Enable them in browser or device settings; your inbox is still available.');
          const reg=await pushReady();if(!current())return;
          let candidate=await reg.pushManager.getSubscription();if(!current())return;
          if(!candidate){
            const {public_key}=await api.request('/push/key');if(!current())return;
            if(!public_key)throw new Error('Notifications are not configured on the server.');
            candidate=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:fromBase64url(public_key)});if(!current())return;
          }
          await registerPush(record,candidate);if(!current())return;
          subscription=candidate;
          if(acceptCarried())Object.assign(next,structuredClone(saved),{enabled:true});
        }
        putStarted=true;
        const result=validate(await api.request('/push/preferences',{method:'PUT',body:next}));if(!current())return;
        saved=result;
        if(kind==='master'){draft.revision=saved.revision;draft.enabled=saved.enabled;}
        else draft=structuredClone(saved);
        status.textContent=kind==='master'?(saved.enabled?'Notifications enabled.':'Notifications disabled.'):'Notification preferences saved.';
      }catch(error){
        if(!current())return;if(error.status===401){expiredSession();return;}
        if(error.status===409 && putStarted){busy=false;await load();if(current() && known)status.textContent='Notification preferences changed elsewhere. Current settings loaded; review and try your change again.';return;}
        if(putStarted && (!error.status || error.status<400)){busy=false;await reconcile();return;}
        if(kind==='preferences'){
          status.textContent='Could not save notification preferences. Your choices are kept locally; review and retry saving.';
          retry.append(button('Retry saving preferences',()=>void change('preferences',next)));
        }else{
          status.textContent=`Could not change notifications. ${errorMessage(error)}`;
          retry.append(button('Retry changing notifications',()=>void change('master',next)));
        }
      }finally{
        busy=false;doc.removeEventListener('focusin',moved);win.removeEventListener('blur',moved);
        if(current()){
          render();
          if(focused?.isConnected && !focused.disabled && !focusMoved && doc.activeElement===doc.body && doc.hasFocus())focused.focus({preventScroll:true});
        }
      }
    }
    async function testNotification() {
      if(!current() || busy || !effective())return;busy=true;render();
      try{await api.request('/push/test',{method:'POST',body:{}});if(current())status.textContent='Test notification requested. Check your device; delivery depends on its permission and connection.';}
      catch(error){if(!current())return;if(error.status===401){expiredSession();return;}status.textContent=errorMessage(error);}
      finally{busy=false;if(current())render();}
    }
    void load();return section;
  }
  function passkeyForm() {
    const form=h('form',{class:'card stack',onsubmit:e=>{e.preventDefault();action(form.querySelector('[type=submit]'),async()=>{
      await ceremony('verify');
      const begin=await api.request('/passkeys',{method:'POST',body:{label:form.elements.label.value.trim()}});
      const credential=await win.navigator.credentials.create({publicKey:decodeOptions(begin.options)});
      await api.request('/passkeys/verify',{method:'POST',body:{enrollment_id:begin.enrollment_id,credential:serializeCredential(credential)}});
      await navigate('settings');inform('Passkey added.');
    });}},h('h1',{},'Add a passkey'),field('Device label','label'),h('p',{class:'caption'},'First verify an existing passkey, then create a new one on your device or security key.'),h('div',{class:'actions'},button('Cancel',()=>navigate('settings'),'secondary'),h('button',{type:'submit',class:'primary'},'Save passkey')));
    page.replaceChildren(form);
  }
  function inviteForm() {
    const form=h('form',{class:'card stack',onsubmit:e=>{e.preventDefault();action(form.querySelector('[type=submit]'),async()=>{
      await ceremony('verify');
      const result=await api.request('/invites',{method:'POST',body:{label:form.elements.label.value.trim(),expires_days:Number(form.elements.expires_days.value)}});
      form.reset();oneTimeSecret('Your invitation code',[result.code]);
    });}},h('h1',{},'Invite someone'),field('Private label','label'),field('Expires after days (1–30)','expires_days','number','7'),h('p',{class:'caption'},'One person. One use. A passkey check is required before creating this code.'),h('div',{class:'actions'},button('Cancel',()=>navigate('settings'),'secondary'),h('button',{type:'submit',class:'primary'},'Create code')));
    form.elements.expires_days.min='1';form.elements.expires_days.max='30';page.replaceChildren(form);
  }
  function confirmChange(title,details,{confirmLabel='Confirm change',destructive=false,plainText=false}={}) {
    return new Promise(resolve=>{
      const previous=doc.activeElement;
      const close=value=>{overlay.remove();previous?.focus();resolve(value);};
      const dialog=h('section',{role:'dialog','aria-modal':'true','aria-label':title,class:'dialog'},h('h2',{},title),h(plainText?'p':'pre',{class:plainText?'confirmation-copy':'review-payload'},typeof details==='string' ? details : JSON.stringify(details,null,2)),h('div',{class:'actions'},button('Cancel',()=>close(false),'secondary'),button(confirmLabel,()=>close(true),destructive?'danger secondary':'primary')));
      const overlay=h('div',{class:'dialog-overlay'},dialog);
      overlay.addEventListener('keydown',event=>{
        if(event.key==='Escape'){event.preventDefault();close(false);}
        if(event.key==='Tab'){const controls=[...dialog.querySelectorAll('button,input,textarea')];const first=controls[0],last=controls.at(-1);if(event.shiftKey && doc.activeElement===first){event.preventDefault();last.focus();}else if(!event.shiftKey && doc.activeElement===last){event.preventDefault();first.focus();}}
      });
      root.append(overlay);dialog.querySelector('button').focus();
    });
  }
  // Results, then the jobs that make them. One failing part never hides the other.
  async function scheduled(version,toJobs=false) {
    const results=h('section',{class:'scheduled-results','aria-label':'Results'}),plans=h('section',{class:'scheduled-jobs','aria-label':'Jobs'});
    const load=async()=>{
      try{await jobs(version,plans);}
      catch(error){
        if(version!==pageVersion)return;if(error.status===401){expiredSession();return;}
        plans.replaceChildren(h('div',{class:'group-head'},h('h2',{},'Jobs')),h('p',{class:'inline-error',role:'status'},'Jobs unavailable: ',errorMessage(error)),button('Try again',()=>void load(),'secondary'));
      }
    };
    const owner=state.user?.id,mine=()=>!destroyed && version===pageVersion && owner===state.user?.id;
    page.replaceChildren(pageHead('Scheduled',[button(icon('refresh'),()=>{if(mine())void navigate('inbox');},'quiet icon-button',{'aria-label':'Refresh',title:'Refresh'}),
      button(icon('plus'),()=>{if(mine())jobForm(null,jobChange);},'quiet icon-button',{'aria-label':'New job',title:'New job'})]),results,plans);
    results.append(h('p',{class:'loading',role:'status'},'Loading…'));
    await Promise.all([inbox(version,results),load()]);
    if(toJobs && version===pageVersion)plans.scrollIntoView?.({block:'start'});
  }
  async function jobChange(job,method,body) {
    if(!await confirmChange(method==='DELETE' ? 'Delete this job?' : 'Review job change',{name:job?.name || job?.id || 'New job',...(body || {}),...(method==='DELETE' ? {effect:'Stops future scheduling; existing results are kept.'} : {})},{destructive:method==='DELETE'}))return;
    await ceremony('verify');
    await api.request(`/jobs${job?.id ? '/'+encodeURIComponent(job.id) : ''}`,{method,body:{...body,confirm:true}});
    await navigate('jobs');inform('Job change saved.');
  }
  // Titles and facts of one line in a block, for a result or a job.
  const lineProblem=text=>text?h('span',{class:'row-problem'},text):null;
  async function jobs(version,host) {
    const result=await api.request('/jobs');if(version!==pageVersion)return;
    const list=h('div',{class:'job-list session-rows'},...(result.items || []).map(job=>{
      const foldKey=key(`job-open:${job.id}`),{problem,rest}=jobLine(job),last=jobTime(job.last_run_at),words=scheduleWords(job.schedule);
      const native=typeof job.schedule==='string'?job.schedule:job.schedule?.expr;
      // What the closed line does not say: how the last run went, the time zone and the exact schedule.
      const more=[problem?last===null?'':`Last run ${date(last)}`:job.last_status==='ok' || job.last_status==='success'?`Last run worked${last===null?'':`, ${date(last)}`}`:last===null?'':`Last run ${date(last)}`,
        job.timezone?`Time zone ${job.timezone}`:''].filter(Boolean);
      return h('details',{class:'job-card','data-paused':job.enabled===false,open:storage.get(foldKey)==='true',ontoggle:event=>{
        if(version===pageVersion && event.currentTarget.isConnected)storage.set(foldKey,event.currentTarget.open?'true':null);
      }},
      h('summary',{class:'job-summary row-summary'},h('span',{class:'row-text'},h('strong',{},job.name || job.title || job.id),
        h('span',{class:'job-facts row-facts'},lineProblem(problem),...rest.flatMap((text,i)=>[i || problem?' · ':null,text])))),
      h('div',{class:'job-body row-body'},h('p',{},job.prompt || 'Script-based job; script editing is not available here.'),
        more.length || native && native!==words?h('p',{class:'caption'},more.join(' · '),native && native!==words?[more.length?' · ':null,'Cron ',h('code',{},native)]:null):null,
        h('div',{class:'actions'},
          button(job.enabled===false ? 'Resume' : 'Pause',e=>action(e.currentTarget,()=>jobChange(job,'PATCH',{enabled:job.enabled===false})),'secondary'),
          button('Edit',()=>jobForm(job,jobChange),'secondary'),button('Delete',e=>action(e.currentTarget,()=>jobChange(job,'DELETE')),'secondary'))));
    }));
    host.replaceChildren(h('section',{class:'session-group'},h('div',{class:'group-head'},h('h2',{},'Jobs')),result.items?.length ? list : h('p',{class:'group-empty muted'},'No scheduled jobs')));
  }
  function jobForm(job,mutate) {
    const form=h('form',{class:'card stack',onsubmit:e=>{e.preventDefault();action(form.querySelector('[type=submit]'),async()=>{
      const body={name:form.elements.name.value.trim(),prompt:form.elements.prompt.value.trim(),schedule:form.elements.schedule.value.trim()};
      await mutate(job,job ? 'PATCH' : 'POST',body);
    });}},h('h2',{},job ? 'Edit job' : 'New scheduled prompt'),field('Name','name','text',job?.name || ''),h('label',{class:'field'},h('span',{},'Prompt'),h('textarea',{name:'prompt',required:true,rows:5},job?.prompt || '')),field('Schedule (cron expression)','schedule','text',typeof job?.schedule==='string' ? job.schedule : ''),h('p',{class:'caption'},'Schedules use the server-configured timezone; timezone editing is not available here.'),h('p',{class:'caption'},'Destination and profile are assigned by the server. Script and routing changes are not available here.'),h('div',{class:'actions'},button('Cancel',()=>navigate('jobs'),'secondary'),h('button',{type:'submit',class:'primary'},'Review change')));
    page.replaceChildren(form);form.querySelector('input').focus();
  }
  async function inbox(version,host) {
    const owner=state.user?.id;
    const current=()=>!destroyed && version===pageVersion && owner===state.user?.id && state.view==='scheduled';
    const inboxAction=(control,fn)=>{
      if(!current())return;
      return action(control,async()=>{try{await fn();}catch(error){if(current())throw error;}});
    };
    const mutate=async path=>{
      if(!current())return;
      await api.request(path,{method:'POST',body:{}});
      if(current())await navigate('inbox');
    };
    const [deliveries,approvals]=await Promise.allSettled([api.request('/inbox'),api.request('/approvals')]);
    if(!current())return;
    if([deliveries,approvals].some(result=>result.status==='rejected' && result.reason.status===401)){expiredSession();return;}
    // Requests first, then new results, then read ones. Each block hides when it is empty.
    const fresh=h('div',{class:'session-rows'}),old=h('div',{class:'session-rows'}),rows=[];
    const section=h('div',{class:'inbox-list'});
    let unread=deliveries.status==='fulfilled'?deliveries.value.unread_count ?? (deliveries.value.items || []).filter(item=>!item.read && !item.approval_id).length:null;
    let hasRead=deliveries.status==='fulfilled' && (deliveries.value.read_count ?? (deliveries.value.items || []).filter(item=>item.read).length)>0,bulkBusy=false;
    const bulkStatus=h('div',{class:'inbox-read-status',role:'status','aria-live':'polite'});
    const clear=button('Clear',e=>inboxAction(e.currentTarget,async()=>{
      if(!await confirmChange('Clear read notifications?','Hide all read notifications, including older pages? Unread notifications, pending approvals and session history are kept. Already sent or in-flight pushes cannot be recalled.'))return;
      await mutate('/inbox/clear-read');
    }),'quiet group-action',{'aria-label':'Clear read',disabled:!hasRead});
    const bulk=button('Mark all read',markAll,'quiet group-action',{disabled:deliveries.status!=='fulfilled'});
    const newBlock=h('section',{class:'session-group'},h('div',{class:'group-head'},h('h2',{},'New'),bulk),fresh),oldBlock=h('section',{class:'session-group'},h('div',{class:'group-head'},h('h2',{},'Read'),clear),old);
    // A block also shows for results on older pages or ones just read, so its action stays within reach.
    const settle=()=>{newBlock.hidden=!fresh.childElementCount && !unread;oldBlock.hidden=!old.childElementCount && !hasRead;fresh.hidden=!fresh.childElementCount;old.hidden=!old.childElementCount;countResults(unread);};
    async function markAll() {
      if(!current() || bulkBusy)return;
      bulkBusy=true;bulk.disabled=true;bulkStatus.textContent='Marking all notifications read…';
      try {
        const result=await api.request('/inbox/read-all',{method:'POST',body:{}});
        if(!current())return;
        for(const row of rows)row.confirmRead();
        hasRead=hasRead || result.updated>0;clear.disabled=!hasRead;unread=0;
        // Only the new ones move, each to its place by age, so an open result and its focus stay.
        const held=doc.activeElement;let next=null;
        for(const {card} of [...rows].reverse()){if(fresh.contains(card))old.insertBefore(card,next);next=card;}
        settle();
        if(held!==doc.activeElement && old.contains(held))held.focus({preventScroll:true});
        bulkStatus.textContent='All notifications marked read. Approvals still require your decision.';
      } catch(error) {
        if(!current())return;
        if(error.status===401){expiredSession();return;}
        bulkStatus.replaceChildren(h('span',{class:'inline-error'},errorMessage(error)),button('Retry marking all read',markAll,'quiet'));
      } finally {bulkBusy=false;if(current())bulk.disabled=false;}
    }
    const pendingApproval=item=>approvals.status==='fulfilled' && (approvals.value.items || []).find(a=>a.id===item.approval_id && a.run_id===item.run_id && a.request_id===item.request_id);
    const approvalCard=item=>[...section.querySelectorAll('[data-approval-id]')].find(el=>el.dataset.approvalId===item.approval_id);
    if(approvals.status==='fulfilled')for(const item of approvals.value.items || []) {
      if(item.inbox_visible===false || (item.session_id && item.inbox_visible!==true))continue;
      const actionText=typeof item.command==='string' ? item.command
        : typeof item.action==='string' ? item.action : 'Action details are unavailable.';
      section.append(h('article',{class:'card approval inbox-approval','data-approval-id':item.id,tabindex:'-1'},h('details',{},
        h('summary',{class:'inbox-summary inbox-approval-summary'},disclosure(),h('span',{class:'inbox-summary-text'},h('span',{class:'eyebrow'},'Needs your review'),h('h2',{},item.title || 'Action requested'),h('span',{class:'caption'},'Expires: ',date(item.expires_at)))),
        h('div',{class:'inbox-body'},h('pre',{class:'review-payload'},actionText),h('p',{},'Target: ',typeof item.target==='string' ? item.target : 'See action details'),
        h('div',{class:'actions'},button('Approve once',e=>inboxAction(e.currentTarget,async()=>{await ceremony('verify');if(!current())return;await api.request(`/approvals/${encodeURIComponent(item.id)}/decision`,{method:'POST',body:{decision:'once'}});if(!current())return;rememberHandledApproval(approvalKey(item),item,'resolved');await navigate('inbox');}),'primary'),
        button('Deny',e=>inboxAction(e.currentTarget,async()=>{await api.request(`/approvals/${encodeURIComponent(item.id)}/decision`,{method:'POST',body:{decision:'deny'}});if(!current())return;rememberHandledApproval(approvalKey(item),item,'resolved');await navigate('inbox');}),'secondary'))))));
    } else section.append(h('p',{class:'inline-error'},'Approvals unavailable: ',errorMessage(approvals.reason)));
    if(deliveries.status==='fulfilled') {
      for(const delivery of deliveries.value.items || []) {
        const item={...delivery};let reading=false;
        const readState=h('span',{class:'inbox-read-state sr-only'},item.read?'Read':'New'),preview=resultPreview(item.body);
        const feedback=h('div',{class:'inbox-read-status',role:'status','aria-live':'polite'});
        const dismiss=button('×',e=>{if(item.read)return inboxAction(e.currentTarget,()=>mutate(`/inbox/${encodeURIComponent(item.id)}/dismiss`));},'quiet icon-button inbox-dismiss',{'aria-label':'Dismiss',title:'Dismiss',hidden:!item.read});
        const summary=h('summary',{class:'inbox-summary row-summary'},h('span',{class:'row-text'},h('strong',{},item.title || 'Notification'),preview?h('span',{class:'row-preview'},preview):null,
          h('span',{class:'row-facts'},readState,' ',item.created_at?h('time',{title:date(item.created_at)},age(item.created_at)):null)));
        const actions=h('div',{class:'actions'},item.approval_id ? pendingApproval(item) ? button('Review approval',()=>{if(!current())return;const card=approvalCard(item);if(card)card.querySelector('details').open=true;card?.scrollIntoView?.({block:'center'});card?.querySelector('summary')?.focus();},'secondary') : h('p',{class:'caption'},approvals.status==='fulfilled'?'This approval is no longer pending.':'Approval status unavailable. Refresh to recheck.') : item.session_id ? button('Open session',()=>{if(current())void action(null,()=>openSession({id:item.session_id}));},'secondary') : null);
        const details=h('details',{class:'inbox-disclosure'},summary,h('div',{class:'inbox-body row-body'},renderMarkdown(doc,item.body),feedback,actions));
        const card=h('article',{class:`inbox-item ${item.read?'read':'unread'}`,'data-inbox-id':item.id},details,dismiss);
        const confirmRead=()=>{
          if(!item.read && !item.approval_id && unread)unread--;
          item.read=true;hasRead=true;clear.disabled=false;
          card.classList.remove('unread');card.classList.add('read');readState.textContent='Read';dismiss.hidden=false;feedback.replaceChildren();
        };
        async function read() {
          if(!current() || item.read || reading)return;
          reading=true;feedback.textContent='Marking read…';
          try {
            await api.request(`/inbox/${encodeURIComponent(item.id)}/read`,{method:'POST',body:{}});
            if(current()){confirmRead();settle();}
          } catch(error) {
            // A concurrent successful bulk read dominates a late per-item failure.
            if(!current() || item.read)return;
            if(error.status===401){expiredSession();return;}
            feedback.replaceChildren(h('span',{class:'inline-error'},errorMessage(error)),button('Retry marking read',read,'quiet'));
          } finally {reading=false;}
        }
        // Native summary activation (including keyboard) is the sole read intent.
        // Fetch, scroll, programmatic toggle, links and sibling actions are not.
        summary.addEventListener('click',event=>{if(!event.defaultPrevented && !details.open)void read();});
        rows.push({card,confirmRead});(item.read?old:fresh).append(card);
      }
      section.append(newBlock,oldBlock);settle();
      if(newBlock.hidden && oldBlock.hidden)section.append(h('p',{class:'group-empty muted'},'No results yet'));
    } else section.append(h('p',{class:'inline-error'},'Inbox unavailable: ',errorMessage(deliveries.reason)));
    host.replaceChildren(bulkStatus,section);
    const params=new URL(win.location.href).searchParams;
    const target=params.get('notification') || params.get('inbox');
    if(target){const item=deliveries.status==='fulfilled' && deliveries.value.items?.find(item=>item.id===target);const card=item?.approval_id && pendingApproval(item)?approvalCard(item):[...section.querySelectorAll('[data-inbox-id]')].find(el=>el.dataset.inboxId===target);card?.scrollIntoView?.({block:'center'});if(card?.matches('.approval'))card.focus();}
  }
  // Requests that wait for the owner, above the sessions. A decision here uses the same
  // passkey check and the same record as the card in the chat, so neither sends twice.
  function needsPanel(version,changed) {
    const owner=state.user?.id,element=h('section',{class:'needs','aria-label':'Approvals that need you',hidden:true}),cards=new Map();
    const current=()=>!destroyed && version===pageVersion && owner===state.user?.id;
    const expired=item=>Number.isFinite(item.expires_at) && item.expires_at*1000<=Date.now();
    const recordKey=item=>approvalDecisionKey(owner,item.session_id,item),recordOf=item=>approvalDecisionStates.get(recordKey(item));
    let sequence=0;
    const drop=key=>{const entry=cards.get(key);if(!entry)return;win.clearTimeout(entry.timer);cards.delete(key);dropCommand(entry.pre);entry.card.remove();if(reader?.key===key)reader.close();};
    const settle=()=>{element.hidden=!cards.size;changed(new Set([...cards.values()].filter(entry=>entry.phase!=='ended').map(entry=>entry.item.session_id)));};
    function draw(entry) {
      const record=recordOf(entry.item),phase=record?.state.uncertain?'unknown':record?.needsFreshAuthority?'checking':record?.state.pending?'busy':expired(entry.item)?'ended':'pending';
      entry.phase=phase;entry.heading.textContent={pending:'Approval required',busy:'Decision pending',unknown:'Decision status unknown',checking:'Checking this request',ended:'Expired'}[phase];
      entry.left.hidden=phase!=='pending';if(phase!=='pending' && reader?.key===entry.key)reader.close();
      entry.note.textContent=phase==='ended'?entry.confirmed?'Hermes did not run the command.':'The time limit has passed. Open the chat to see what happened.':phase==='unknown'?'The decision was sent, but its result is not known. Open the chat to check. It is not sent again.':record?.state.error || entry.error;
      entry.note.hidden=!entry.note.textContent;entry.actions.hidden=!['pending','busy'].includes(phase);entry.again.hidden=phase!=='ended';
      for(const control of entry.actions.children)control.disabled=phase!=='pending';
      if(phase==='ended' && !entry.asked)void confirmEnd(entry);
    }
    // The clock of this device ends the choice. Only the server knows if another app decided first.
    async function confirmEnd(entry) {
      const {item,key}=entry;let seen;
      if(entry.asking || entry.confirmed)return;entry.asked=entry.asking=true;
      try{seen=await api.request(`/approvals/${encodeURIComponent(item.id)}`);}
      catch(error){if(current() && error.status===401)expiredSession();return;}
      finally{entry.asking=false;}
      if(!current() || cards.get(key)!==entry || entry.phase!=='ended' || !['id','run_id','request_id'].every(field=>seen?.[field]===item[field]))return;
      if(seen.status==='expired'){entry.confirmed=true;draw(entry);}
      else if(['resolved','resolved_external','cancelled'].includes(seen.status)){drop(key);settle();element.dispatchEvent(new win.CustomEvent('decided'));}
    }
    async function decide(entry,choice) {
      const {item,key}=entry,shown=()=>current() && cards.get(key)===entry;
      if(!shown() || expired(item) || handledApprovals.has(key) || recordOf(item))return;
      const identity=approvalDecisionIdentity(owner,item.session_id,item),status={pending:true,decisionStarted:false,uncertain:false,error:''};
      const record={...identity,identity,key:recordKey(item),state:status,dispatched:false,needsFreshAuthority:false,status:'verifying'};
      const release=()=>{status.pending=false;if(approvalDecisionStates.get(record.key)===record)approvalDecisionStates.delete(record.key);};
      if(!retainApprovalDecision(record.key,record)){entry.error='Too many unresolved approval decisions are active. Resolve one before deciding again.';draw(entry);return;}
      entry.error='';draw(entry);
      try{await ceremony('verify');}
      catch(error){release();if(!shown())return;if(error.status===401){expiredSession();return;}entry.error=errorMessage(error);draw(entry);return;}
      // Leaving the list, a changed request and the time limit all end it before anything is sent.
      if(!shown() || expired(item) || approvalDecisionStates.get(record.key)!==record){release();if(shown())draw(entry);return;}
      const generation=authGeneration,final={...item,executable:false,choices:[]};
      record.dispatched=status.dispatched=status.decisionStarted=true;
      // The chat can read the final result while this answer is on its way. That result stays.
      const mine=()=>approvalDecisionStates.get(record.key)===record && record.dispatched,left=()=>{if(shown()){drop(key);settle();}};
      try{
        await api.request(`/approvals/${encodeURIComponent(item.id)}/decision`,{method:'POST',body:{decision:choice}});
        if(!mine()){left();return;}
        settleApprovalDecision(owner,item.session_id,item,'resolved');rememberHandledApproval(key,{...final,status:'resolved'},'resolved');
        approvalDispatchedResult(record,'resolved');if(current()){drop(key);settle();}
      }catch(error){
        if(!mine()){if(error.status===401 && current() && generation===authGeneration)expiredSession();else left();return;}
        status.pending=status.decisionStarted=false;status.error=errorMessage(error);
        if([403,404,409].includes(error.status)){
          record.dispatched=status.dispatched=false;record.needsFreshAuthority=status.needsFreshAuthority=true;record.status='rejected';
          record.retryAuthorityRevision=++approvalDecisionAuthorityRevision;approvalDispatchedResult(record,'rejected',status.error);
          entry.error=error.status===403?'Passkey verification expired. Verify again before deciding.':'This request changed. Check it again before you decide.';
        }else{
          status.uncertain=true;record.status='unknown';rememberHandledApproval(key,{...final,status:'unknown'},'unknown');approvalDispatchedResult(record,'unknown');
        }
        if(error.status===401){if(current() && generation===authGeneration)expiredSession();return;}
        if(shown())draw(entry);
      }
      if(current())element.dispatchEvent(new win.CustomEvent('decided'));
    }
    function create(item,key,signature) {
      const words=approvalWords(item),command=typeof item.command==='string'?item.command:item.action;
      const entry={item,key,signature,error:'',timer:null,heading:h('h3',{id:`home-approval-${item.id}`}),note:h('p',{class:'approval-note',role:'status'}),
        left:h('p',{class:'approval-expires'},Number.isFinite(item.expires_at)?countdown(item):null)};
      entry.title=h('span',{});
      const pre=h('pre',{class:'review-payload',role:'region',tabindex:'0','aria-label':'Approval action details'},command);
      entry.actions=h('div',{class:'actions'},approveControl(pre,command,()=>void decide(entry,'once'),()=>openReader({key,item,command,approve:()=>void decide(entry,'once'),deny:()=>void decide(entry,'deny')})),
        button('Deny',()=>void decide(entry,'deny'),'secondary'));
      entry.pre=pre;
      // After the limit, the request can only be asked for again. The words join the draft and nothing is sent.
      entry.again=h('div',{class:'actions',hidden:true},button('Ask again',()=>{
        if(!current() || cards.get(key)!==entry)return;
        setDraft(item.session_id,askedAgain(boxText(item.session_id)));
        void action(null,()=>openSession({id:item.session_id,title:entry.title.textContent}));
      },'secondary'));
      entry.card=h('section',{class:'card approval approval-card home-approval','data-approval-id':item.id,tabindex:'-1','aria-labelledby':`home-approval-${item.id}`},
        button([entry.title,icon('disclosure')],()=>{if(current())void action(null,()=>openSession({id:item.session_id,title:entry.title.textContent}));},'quiet approval-from'),
        entry.heading,entry.left,h('p',{class:'approval-title'},words.title),words.why?h('p',{class:'approval-why'},words.why):null,pre,entry.note,entry.again,entry.actions);
      // A timer can fire early, and a far limit is longer than one timer, so it is set again until the limit.
      const watch=()=>{entry.timer=win.setTimeout(()=>{
        if(!current() || cards.get(key)!==entry)return;
        if(!expired(item)){watch();return;}
        draw(entry);settle();
      },Math.min(2147483647,Math.max(1,Math.ceil(item.expires_at*1000-Date.now()))));};
      if(Number.isFinite(item.expires_at))watch();
      return entry;
    }
    async function load(titles) {
      const mine=++sequence,authority=approvalDecisionAuthorityRevision;let result;
      // Without this read the row still says that the session waits.
      try{result=await api.request('/approvals');}catch(error){if(current() && mine===sequence && error.status===401)expiredSession();return;}
      if(!current() || mine!==sequence)return;
      const listed=new Set();
      for(const item of Array.isArray(result?.items)?result.items:[]){
        const text=typeof item?.command==='string'?item.command:item?.action;
        if(!item?.id || !item.run_id || !item.request_id || !item.session_id || item.session_id===openId() || item.inbox_visible===true || item.status!=='pending' || expired(item) || item.executable!==true
          || !Array.isArray(item.choices) || !['once','deny'].every(choice=>item.choices.includes(choice)) || typeof text!=='string' || !text.trim())continue;
        const key=approvalKey(item),signature=JSON.stringify(item),record=recordOf(item);
        if(handledApprovals.has(key) && !record?.state.uncertain)continue;
        if(record?.needsFreshAuthority && !record.dispatched && record.retryAuthorityRevision<=authority)approvalDecisionStates.delete(record.key);
        listed.add(key);let entry=cards.get(key);
        if(entry && entry.signature!==signature){drop(key);entry=null;}
        if(!entry){entry=create(item,key,signature);cards.set(key,entry);element.append(entry.card);}
        entry.title.textContent=titles.get(item.session_id) || 'Open chat';draw(entry);
      }
      for(const [key,entry] of cards)if(!listed.has(key) && !['busy','unknown','ended'].includes(entry.phase))drop(key);
      settle();
    }
    // An end that is not confirmed yet is asked for again with the list, a few at a time.
    const recheck=()=>{for(const entry of [...cards.values()].filter(entry=>entry.phase==='ended' && !entry.confirmed).slice(0,10))void confirmEnd(entry);};
    const yieldToChat=()=>{for(const [key,entry] of cards)if(entry.item.session_id===openId())drop(key);settle();};
    return {element,load,recheck,yieldToChat,clear(){sequence++;for(const [key,entry] of cards)if(!['busy','unknown','ended'].includes(entry.phase))drop(key);settle();},
      destroy(){sequence++;for(const entry of cards.values()){win.clearTimeout(entry.timer);dropCommand(entry.pre);}cards.clear();}};
  }
  async function chats(version) {
    const owner=state.user?.id;
    const current=()=>!destroyed && version===pageVersion && owner===state.user?.id && state.view==='chats';
    let requestVersion=0,swipe=null,committed=null;
    const list=h('div',{class:'session-list'});
    // Keep one compact status line reserved without inline styles (strict CSP).
    const clearFeedback=()=>feedback.replaceChildren(h('span',{'aria-hidden':'true'},'\u00a0'));
    const feedback=h('div',{id:'conversation-list-status',class:'list-feedback caption',role:'status','aria-live':'polite'});
    clearFeedback();
    const results=h('section',{class:'session-results','aria-label':'Session results'},feedback,list);
    const count=h('span',{class:'caption'});
    const previous=button('Previous',()=>{if(!current())return;state.offset=Math.max(0,state.offset-30);void refresh();},'quiet',{disabled:true});
    const next=button('Next',()=>{if(!current())return;state.offset+=30;void refresh();},'quiet',{disabled:true});
    const describe=selection=>`${selection.kind[0].toUpperCase()+selection.kind.slice(1)}${selection.query ? ` matching “${selection.query}”` : ''} · Page ${Math.floor(selection.offset/30)+1}`;
    let carded=new Set(),titles=new Map(),waiting=false,shownAs='',pollTimer=null,pressing=false,polling=false;
    const signatureOf=result=>JSON.stringify([Math.floor(Date.now()/60000),result.total,result.items,result.deletion_available]);
    const hideCarded=()=>{
      for(const row of list.querySelectorAll('.session-row'))(row.closest('.session-entry') || row).hidden=carded.has(row.dataset.sessionId);
      for(const group of list.querySelectorAll('.session-group'))group.hidden=[...group.querySelectorAll('.session-row')].every(row=>(row.closest('.session-entry') || row).hidden);
    };
    const needs=needsPanel(version,ids=>{carded=ids;hideCarded();});
    // The chat beside the list has its own approval card, so the list gives its card up.
    listChanged=(fresh=false)=>{if(!current())return;needs.yieldToChat();if(waiting)void needs.load(titles);if(fresh)void poll(true);};
    needs.element.addEventListener('decided',()=>{if(current())void poll(true);});
    // An update never takes a tap, an open row or a dialog away from the reader.
    const inUse=()=>pressing || doc.hidden || Boolean(list.querySelector('.actions-open,.swipe-dragging') || root.querySelector('[role=dialog]'));
    // Deletions that another tab began and nobody has confirmed. True when one is new here.
    function importDeletions(result) {
      let added=false;
      for(const item of Array.isArray(result.pending_deletions)?result.pending_deletions.slice(0,100):[]){
        if(typeof item?.id!=='string' || !item.id || item.status!=='unconfirmed')continue;
        const identity=deletionKey(owner,item.id);
        if(!deletions.has(identity)){deletions.set(identity,'unconfirmed');added=true;}
      }
      return added;
    }
    async function poll(now=false) {
      // A search, filter or page change brings its own results.
      if(!current() || !list.isConnected || polling || !committed || results.getAttribute('aria-busy')==='true' || !now && inUse())return;
      const revision=requestVersion,at=committed;polling=true;
      try{
        const result=await api.request(`/sessions?limit=30&offset=${at.offset}&q=${encodeURIComponent(at.query)}&kind=${at.kind}`);
        if(!current() || revision!==requestVersion || at!==committed || inUse())return;
        needs.recheck();countResults(result.unread_results);if(importDeletions(result))updatePendingDeletions();
        if(signatureOf(result)===shownAs){if((result.items || []).some(session=>session.run_status==='waiting_for_approval'))void needs.load(new Map(result.items.map(session=>[session.id,session.title])));return;}
        const held=list.contains(doc.activeElement)?doc.activeElement:null,part=['.session-actions','.session-delete'].find(name=>held?.matches(name)),focused=held?.closest('.session-entry,.session-row'),id=focused && (focused.dataset.sessionId || focused.querySelector('.session-row')?.dataset.sessionId);
        const edge=page.querySelector('.page-top')?.getBoundingClientRect().bottom ?? page.getBoundingClientRect().top,find=wanted=>[...list.querySelectorAll('.session-row')].find(row=>row.dataset.sessionId===wanted);
        const anchor=page.scrollTop>0?[...list.querySelectorAll('.session-row')].find(row=>{const box=row.getBoundingClientRect();return box.height && box.bottom>edge;}):null,top=anchor?.getBoundingClientRect().top;
        renderRows(result);updatePendingDeletions();count.textContent=`${result.total ?? result.items?.length ?? 0} sessions`;next.disabled=at.offset+30>=(result.total ?? 0);
        if(id){const again=find(id),same=part && again?.closest('.session-entry')?.querySelector(part);(same && !same.disabled?same:again)?.focus({preventScroll:true});}
        const moved=anchor && find(anchor.dataset.sessionId);if(moved)page.scrollTop+=moved.getBoundingClientRect().top-top;
      }catch(error){if(current() && error.status===401)expiredSession();}
      finally{polling=false;}
    }
    const again=()=>{pollTimer=win.setTimeout(()=>{if(!current())return;void poll().finally(()=>{if(current())again();});},5000);};
    const press=()=>{pressing=true;},lift=()=>{win.setTimeout(()=>{pressing=false;},50);},shown=()=>{if(!doc.hidden)void poll();};
    list.addEventListener('pointerdown',press);for(const name of ['pointerup','pointercancel'])win.addEventListener(name,lift);doc.addEventListener('visibilitychange',shown);
    function lockStaleDeletes(message) {
      for(const control of list.querySelectorAll('[data-delete-id]')){
        control.dataset.listStale='true';control.dataset.locked='true';control.disabled=true;control.title=message;
        control.setAttribute('aria-describedby','conversation-list-status');
      }
    }
    async function refresh() {
      if(!current())return;
      const revision=++requestVersion,selection={query:state.query,kind:state.kind,offset:state.offset};
      const latest=()=>current() && revision===requestVersion;
      const fetchPage=()=>api.request(`/sessions?limit=30&offset=${selection.offset}&q=${encodeURIComponent(selection.query)}&kind=${selection.kind}`);
      results.setAttribute('aria-busy','true');
      feedback.replaceChildren(h('span',{title:`Loading ${describe(selection)}`},committed ? 'Updating results…' : 'Loading sessions…'));
      previous.disabled=true;next.disabled=true;
      lockStaleDeletes('Results updating. Wait for refreshed results before deleting.');
      try {
        let result=await fetchPage();if(!latest())return;countResults(result.unread_results);
        if(selection.offset>0 && Number.isSafeInteger(result.total) && result.total>=0 && selection.offset>=result.total){
          selection.offset=Math.max(0,Math.floor((result.total-1)/30)*30);
          result=await fetchPage();if(!latest())return;
        }
        importDeletions(result);
        state.offset=selection.offset;committed=selection;
        renderRows(result);
        updatePendingDeletions();
        count.textContent=`${result.total ?? result.items?.length ?? 0} sessions`;
        previous.disabled=selection.offset===0;next.disabled=selection.offset+30 >= (result.total ?? 0);
        clearFeedback();
      } catch(error) {
        if(!latest())return;
        if(error.status===401){expiredSession();return;}
        lockStaleDeletes('Results could not refresh. Try again before deleting.');
        feedback.replaceChildren(h('span',{class:'inline-error'},`Couldn’t load ${describe(selection)}. ${errorMessage(error)}${committed ? ' Previous results remain below.' : ''}`),button('Try again',()=>void refresh(),'secondary'));
      } finally {if(latest())results.setAttribute('aria-busy','false');}
    }
    const search = h('input',{type:'search',name:'search',placeholder:'Search your sessions',value:state.query,'aria-label':'Search sessions'});
    const closeSearch=async()=>{
      if(!current())return;
      const needsRefresh=Boolean(state.query) || state.offset!==0;
      state.searchOpen=false;state.query='';state.offset=0;search.value='';
      searchForm.hidden=true;searchToggle.setAttribute('aria-expanded','false');searchToggle.focus();
      if(needsRefresh)await refresh();
    };
    const searchToggle=button(icon('search'),()=>{
      if(!current())return;
      if(state.searchOpen){void closeSearch();return;}
      state.searchOpen=true;searchForm.hidden=false;searchToggle.setAttribute('aria-expanded','true');search.focus();
    },'quiet icon-button',{'aria-label':'Search sessions',title:'Search sessions','aria-controls':'conversation-search','aria-expanded':String(state.searchOpen || Boolean(state.query))});
    const searchForm = h('form',{id:'conversation-search',class:'search',hidden:!state.searchOpen && !state.query,onsubmit:e => {e.preventDefault();if(!current())return;state.searchOpen=true;state.query=search.value;state.offset=0;void refresh();},onkeydown:e=>{if(e.key==='Escape'){e.preventDefault();void closeSearch();}}},search,h('button',{type:'submit',class:'quiet icon-button','aria-label':'Search',title:'Search'},icon('search')),button('×',()=>void closeSearch(),'quiet icon-button',{'aria-label':'Close search',title:'Close search'}));
    const closeFilter=(focus=false)=>{filter.hidden=true;filterToggle.setAttribute('aria-expanded','false');if(focus)filterToggle.focus();};
    const filterToggle=button(icon('settings'),()=>{
      if(!current())return;
      if(!filter.hidden){closeFilter();return;}
      filter.hidden=false;filterToggle.setAttribute('aria-expanded','true');filter.querySelector('[aria-pressed=true]')?.focus();
    },'quiet icon-button filter-toggle',{'aria-label':'Filter sessions',title:`Filter sessions: ${state.kind[0].toUpperCase()+state.kind.slice(1)}`,'aria-controls':'conversation-filter','aria-expanded':'false','data-active':String(state.kind!=='chats')});
    const filter=h('div',{id:'conversation-filter',class:'session-filter',role:'group','aria-label':'Session filter',hidden:true,onkeydown:e=>{if(e.key==='Escape'){e.preventDefault();closeFilter(true);}}},...['chats','all','cron','tests'].map(value=>button(value[0].toUpperCase()+value.slice(1),()=>{if(!current())return;state.kind=value;state.query=search.value;state.offset=0;for(const control of filter.children)control.setAttribute('aria-pressed',String(control.dataset.kind===value));filterToggle.title=`Filter sessions: ${value[0].toUpperCase()+value.slice(1)}`;filterToggle.dataset.active=String(value!=='chats');closeFilter(true);void refresh();},'filter-segment',{'data-kind':value,'aria-pressed':String(state.kind===value)})));
    const outsideFilter=e=>{if(!filter.contains(e.target) && !filterToggle.contains(e.target))closeFilter();};
    doc.addEventListener('pointerdown',outsideFilter);stopPage=()=>{requestVersion++;doc.removeEventListener('pointerdown',outsideFilter);swipe?.destroy();
      win.clearTimeout(pollTimer);needs.destroy();for(const name of ['pointerup','pointercancel'])win.removeEventListener(name,lift);doc.removeEventListener('visibilitychange',shown);};
    function renderRows(result) {
    swipe?.destroy();swipe=createSessionSwipe(doc,win);
    const visibleItems=(result.items || []).filter(session=>deletions.get(deletionKey(owner,session.id))!=='deleted');
    const entries=visibleItems.map((session,index) => {
      const rowRevision=requestVersion;
      const rowCurrent=()=>current() && rowRevision===requestVersion && control.isConnected;
      const control = button('',()=>{if(current() && control.isConnected)void action(null,()=>openSession(session));},'session-row',{'aria-label':session.title || 'Untitled session','data-session-id':session.id,'aria-current':openId()===session.id?'true':null});
      const status=typeof session.run_status==='string'?session.run_status:'unknown',line=sessionLine(session);
      const words=h('span',{id:`session-state-${index}`,class:'session-meta','data-state':line.state},
        line.state==='working'?h('span',{class:'session-run-status','data-state':status,'aria-hidden':'true'},statusSymbol(status==='queued'?'queued':'running')):null,
        line.lead?h('span',{class:'session-lead'},line.lead):null,...line.rest.flatMap((text,i)=>[i || line.lead?' · ':null,h('span',{},text)]));
      control.append(h('span',{class:'session-info'},h('strong',{},session.title || 'Untitled session'),words));
      // The name of the button is the title only, so its state is the description.
      control.setAttribute('aria-describedby',words.id);
      if(line.state==='unread')control.dataset.unread='true';
      if(result.deletion_available!==true)return control;
      const runBusy=['queued','running','waiting_for_approval','waiting_for_clarification','stopping'].includes(status) || status==='unknown' && Boolean(session.run?.id);
      const deletionBusy=deletions.has(deletionKey(state.user?.id,session.id)) || runBusy;
      const remove=button('Delete',e=>{const target=e.currentTarget;void action(target,()=>deleteSession(session,version,rowCurrent)).finally(()=>{if(version===pageVersion && target.isConnected && doc.activeElement===doc.body)target.focus();});},'session-delete',{'aria-label':`Delete session: ${session.title || 'Untitled session'}`,'data-delete-id':session.id,title:deletionBusy?'Finish or resolve this run or deletion before deleting':'Delete session',disabled:deletionBusy,hidden:true});
      remove.dataset.runBusy=String(runBusy);remove.dataset.locked=String(deletionBusy);
      control.setAttribute('aria-describedby',`${words.id} session-action-help`);
      const actions=button('⋯',null,'quiet icon-button session-actions',{'aria-label':`Session actions: ${session.title || 'Untitled session'}`,title:'Session actions','aria-expanded':'false'});
      const entry=h('div',{class:'session-entry'},control,actions,remove);
      swipe.attach(entry,control,remove,actions);return entry;
    });
    // Each page arrives newest first, so only the two groups on top change its order.
    const groups=new Map([['Needs you',[]],['Working',[]]]);
    visibleItems.forEach((session,i)=>{const name=sessionGroup(session);if(!groups.has(name))groups.set(name,[]);groups.get(name).push(entries[i]);});
    list.replaceChildren(...[...groups].filter(([,rows])=>rows.length).map(([name,rows])=>h('section',{class:'session-group'},h('h2',{},name),h('div',{class:'session-rows'},...rows))));
    shownAs=signatureOf(result);hideCarded();
    titles=new Map(visibleItems.map(session=>[session.id,session.title]));waiting=visibleItems.some(session=>session.run_status==='waiting_for_approval');
    if(waiting)void needs.load(titles);else needs.clear();
    if(!visibleItems.length)list.append(empty('No sessions',state.query ? 'No sessions match this search and filter.' : 'No sessions in this filter.'));
    }
    page.replaceChildren(h('div',{class:'page-top'},h('div',{class:'page-heading conversation-list-heading'},h('div',{},h('h1',{},'Sessions')),h('div',{class:'history-toolbar'},searchToggle,filterToggle,button(icon('account'),()=>{if(current())void navigate('settings');},'quiet icon-button avatar',{'aria-label':'Settings',title:'Settings'}),filter)),searchForm),
      h('p',{id:'session-action-help',class:'sr-only'},'Swipe left to reveal Delete, or use Session actions, right-click, or Shift+F10. Deletion requires confirmation.'),pendingDeletionPanel(version),needs.element,results,
      h('div',{class:'pagination'},previous,count,next));
    again();await refresh();
  }
  function pendingDeletionPanel(version) {
    const owner=state.user?.id;
    const panel=h('section',{class:'pending-deletions stack','aria-label':'Unconfirmed deletions'});
    for(const [identity,status] of deletions){
      const [targetOwner,id]=JSON.parse(identity);
      if(targetOwner!==owner || !['unconfirmed','checking'].includes(status))continue;
      panel.append(h('article',{class:'card pending-deletion'},h('h2',{},'Deletion status unconfirmed'),h('p',{class:'pending-deletion-id'},id),
        button(status==='checking'?'Checking status…':'Check status',()=>void checkDeletion(id,owner,version),'secondary',{disabled:status==='checking'})));
    }
    panel.hidden=!panel.childNodes.length;return panel;
  }
  function updatePendingDeletions() {
    if(!listShown())return;
    page.querySelector('.pending-deletions')?.replaceWith(pendingDeletionPanel(pageVersion));
    for(const control of page.querySelectorAll('[data-delete-id]')){
      control.disabled=control.dataset.listStale==='true' || control.dataset.runBusy==='true' || deletions.has(deletionKey(state.user?.id,control.dataset.deleteId));
      control.dataset.locked=String(control.disabled);
    }
  }
  async function checkDeletion(id,owner,version) {
    const identity=deletionKey(owner,id);
    if(destroyed || version!==pageVersion || owner!==state.user?.id || deletions.get(identity)!=='unconfirmed')return;
    deletions.set(identity,'checking');updatePendingDeletions();
    try {
      const result=await api.request(`/sessions/${encodeURIComponent(id)}/deletion`,{method:'GET'});
      if(destroyed || owner!==state.user?.id)return;
      if(result?.id!==id || result.deleted!==true)throw new Error('Unconfirmed deletion receipt');
      await completeDeletion(id,owner);
    } catch(error){
      if(destroyed || owner!==state.user?.id)return;
      if(error.status===409){
        deletions.delete(identity);
        if(listShown()){
          const nextVersion=pageVersion+1;await navigate('chats');
          if(nextVersion===pageVersion && owner===state.user?.id)inform('Session was not deleted. Deletion was safely refused; stored history is unchanged.',true);
        }
        return;
      }
      deletions.set(identity,'unconfirmed');
      updatePendingDeletions();
      if(version===pageVersion)inform('Deletion status unconfirmed. Check status again when the connection is available.',true);
    } finally {
      // Ignored cross-account replies cannot leave the old identity busy forever.
      if(deletions.get(identity)==='checking')deletions.set(identity,'unconfirmed');
    }
  }
  async function completeDeletion(id,owner) {
    deletions.set(deletionKey(owner,id),'deleted');
    memory.forget(id);drafts.delete(id);draftOf.delete(id);attempts.delete(id);leftFromQueue.delete(id);for(const record of sendsOf(id))endSend(record.attempt.idempotency_key);
    for(const name of ['draft','attempt','queue','run'])for(const persistent of [false,true])storage.set(`hermes:${owner}:${name}:${id}`,null,persistent);
    for(const persistent of [false,true])storage.set(`hermes:${owner}:model-controls:${JSON.stringify([owner,id])}`,null,persistent);
    try{for(const name of Object.keys(win.sessionStorage)){const prefix=`hermes:${owner}:steer:`;if(name.startsWith(prefix) && name.slice(prefix.length,name.lastIndexOf(':'))===id)win.sessionStorage.removeItem(name);}}catch{}
    const sameTranscript=chatOpen() && state.session?.id===id,history=listShown();
    if(!sameTranscript && !history)return;
    if(sameTranscript && wide)closeChat();
    if(state.session?.id===id)state.session=null;
    if(wide && !history){inform('Session deleted.');return;}
    const nextVersion=pageVersion+1;await navigate('chats');if(nextVersion===pageVersion && owner===state.user?.id)inform('Session deleted.');
  }
  async function deleteSession(session,version,rowCurrent=()=>true) {
    const owner=state.user?.id,current=()=>!destroyed && version===pageVersion && owner===state.user?.id && rowCurrent();
    const identity=deletionKey(owner,session.id);
    if(!current() || deletions.has(identity))return;
    if(!await confirmChange('Delete session?',`Delete “${session.title || 'Untitled session'}”? This removes its stored history from shared Hermes storage. This cannot be undone. Close other clients first: an open session can recreate native history. WhatsApp messages, delivered notifications, memories, created files, logs and backups are not erased.`,{confirmLabel:'Delete session',destructive:true,plainText:true}) || !current())return;
    if(deletions.has(identity))return;
    deletions.set(identity,'deleting');memory.forget(session.id);
    updatePendingDeletions();
    try {
      const result=await api.request(`/sessions/${encodeURIComponent(session.id)}`,{method:'DELETE',body:{confirm:true}});
      if(destroyed || owner!==state.user?.id)return;
      if(result?.id!==session.id || result.deleted!==true)throw new Error('Deletion could not be confirmed. Refresh the session list before trying again.');
      await completeDeletion(session.id,owner);
    } catch(error){
      if(destroyed || owner!==state.user?.id)return;
      if(!error.status || error.status>=500){
        deletions.set(identity,'unconfirmed');updatePendingDeletions();
        if(current())inform('Deletion outcome is unknown. Check status to verify; do not repeat deletion.',true);
      }else{
        deletions.delete(identity);updatePendingDeletions();
        if(current())throw error;
      }
    } finally {
      if(deletions.get(identity)==='deleting')deletions.set(identity,'unconfirmed');
    }
  }
  // Header transport observation is independent of run recovery and never submits work.
  function watchConversation(session,version,node,refreshTitle) {
    const owner=state.user?.id;
    let disposed=false,revision=0,offline=win.navigator.onLine===false,transport='connecting',activity='idle',timer=null,controller=null,deadline=null,refreshBackground=null,refreshMessages=null;
    let titleRevision=0,renaming=false,queuedProbe=null;
    const labels={connecting:'Connecting…',idle:'Connected · Idle',sending:'Sending',submitted:'Queued',queued:'Queued',running:'Running',waiting_for_approval:'Waiting for approval',waiting_for_clarification:'Waiting for an answer',stopping:'Stopping',stopped:'Stopped',cancelled:'Stopped',failed:'Failed',unknown:'Outcome unknown',reconnecting:'Reconnecting',disconnected:'Disconnected'};
    const active=()=>!disposed && version===routeVersion && owner===state.user?.id;
    const render=()=>{if(!active())return;const value=offline?'disconnected':transport==='connected'?activity:transport;const label=labels[value] || 'Recovering';if(node.dataset.state!==value){node.dataset.state=value;node.textContent=label;}};
    const schedule=()=>{if(active() && timer===null && !doc.hidden)timer=win.setTimeout(()=>{timer=null;void probe();},30000);};
    const success=(token=revision)=>{if(!active() || token!==revision || offline)return;revision++;transport='connected';render();return true;};
    const failure=(token=revision,value='disconnected')=>{if(!active() || token!==revision)return;revision++;transport=value;render();};
    const run=value=>{if(!active() || !value)return;revision++;activity=['completed','done'].includes(value)?'idle':Object.hasOwn(labels,value)?value:'unknown';render();};
    const snapshot=(data,token)=>{if(!active() || token!==revision)return;success(token);run(data.run?.status || data.last_run?.status || session.run_status || 'idle');};
    async function probe(backgroundOnly=false,includeTitle=true){
      if(!active() || offline){schedule();return;}
      if(controller){
        // Coalesce refresh intent, retaining the strongest requested read scope.
        queuedProbe={backgroundOnly:backgroundOnly && (queuedProbe?.backgroundOnly ?? true),includeTitle:includeTitle || (queuedProbe?.includeTitle ?? false)};
        return;
      }
      // Share this bounded watcher with receipts, even while the run stream is healthy.
      const token=revision;controller=new win.AbortController();const {signal}=controller;
      const titleToken=titleRevision;
      deadline=win.setTimeout(()=>controller?.abort(),10000);
      // A newer state may outdate a failed check, never the end of the sign-in.
      const failed=error=>{if(active()){if(error.status===401)expiredSession();else failure(token);}};
      try{
        // A rejected health read must not drop the shared deadline or single-flight
        // guard while the independent receipt request is still outstanding.
        await Promise.all([
          refreshBackground?.(controller.signal),
          !includeTitle || renaming ? null : refreshTitle(controller.signal,()=>active() && !renaming && titleToken===titleRevision),
          backgroundOnly || stream && transport==='connected' ? null : api.request(`/sessions/${encodeURIComponent(session.id)}/messages?latest=true&limit=1`,{signal}).then(async data=>{if(!Array.isArray(data.items))throw new Error('Invalid conversation snapshot');snapshot(data,token);await refreshMessages?.(data,signal);}).catch(failed)
        ]);
      }catch(error){failed(error);}
      finally{
        win.clearTimeout(deadline);deadline=null;controller=null;
        const queued=queuedProbe;queuedProbe=null;
        if(queued)void probe(queued.backgroundOnly,queued.includeTitle);else schedule();
      }
    }
    const onOffline=()=>{offline=true;revision++;transport='disconnected';render();controller?.abort();};
    const onOnline=()=>{offline=false;revision++;transport='reconnecting';render();void probe();};
    const visible=()=>{if(!doc.hidden){void probe();schedule();}else{win.clearTimeout(timer);timer=null;}};
    // Finishing a run refreshes receipts only. A returning reader also gets new messages.
    const refresh=()=>{void probe(true);},focus=()=>{void probe();};
    win.addEventListener('offline',onOffline);win.addEventListener('online',onOnline);win.addEventListener('focus',focus);doc.addEventListener('visibilitychange',visible);
    render();schedule();
    return {token:()=>revision,success,failure,run,snapshot,rename(pending){titleRevision++;renaming=pending;},background(callback,includeTitle=true){refreshBackground=callback;void probe(true,includeTitle);},messages(callback){refreshMessages=callback;},refresh,destroy(){disposed=true;queuedProbe=null;controller?.abort();win.clearTimeout(timer);win.clearTimeout(deadline);win.removeEventListener('offline',onOffline);win.removeEventListener('online',onOnline);win.removeEventListener('focus',focus);doc.removeEventListener('visibilitychange',visible);}};
  }
  function releasePresenceIdentity() {releasePushIdentity?.();releasePushIdentity=null;pushIdentityKey=null;}
  async function preparePresenceIdentity(data,current) {
    releasePresenceIdentity();pushIdentity={client_id:win.crypto.randomUUID(),sequence:0};
    // The auth API exposes no device ID. Its per-device CSRF fingerprint scopes the
    // non-secret tab record without persisting the credential itself.
    if(!data.csrf_token || !win.crypto.subtle || !win.navigator.locks)return;
    let releaseClaim=null;
    try {
      const bytes=await win.crypto.subtle.digest('SHA-256',new TextEncoder().encode(data.csrf_token));
      if(!current())return;
      const scope=`hermes:${data.user.id}:push-presence:${Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('')}`;
      let candidate;try{candidate=JSON.parse(win.sessionStorage.getItem(scope));}catch{}
      if(!candidate || !/^[a-f0-9-]{36}$/.test(candidate.client_id) || !Number.isSafeInteger(candidate.sequence) || candidate.sequence<0 || candidate.sequence>=Number.MAX_SAFE_INTEGER)candidate=pushIdentity;
      // Browsers can copy sessionStorage into a duplicated/opened tab. A held
      // origin lock ensures that clone receives a fresh ID, not the live tab's ID.
      const claim=id=>new Promise(resolve=>{void win.navigator.locks.request('hermes-push-'+id,{ifAvailable:true},lock=>{
        if(!lock || !current()){resolve(false);return;}
        return new Promise(release=>{releaseClaim=release;resolve(true);});
      }).catch(()=>resolve(false));});
      if(!await claim(candidate.client_id)){candidate=pushIdentity;if(!await claim(candidate.client_id))return;}
      if(!current()){releaseClaim?.();return;}
      win.sessionStorage.setItem(scope,JSON.stringify(candidate));pushIdentity=candidate;pushIdentityKey=scope;releasePushIdentity=releaseClaim;
    }catch{releaseClaim?.();}
  }
  function cancelPresenceRequest() {if(pushRequest){win.clearTimeout(pushRequest.deadline);pushRequest.controller.abort();pushRequest=null;}}
  function watchPushPresence(session,version) {
    const owner=state.user?.id;
    let disposed=false,focused=doc.hasFocus(),live=false,timer=null,pageHidden=false;
    const current=()=>!disposed && !destroyed && owner===state.user?.id && version===routeVersion;
    function send(visible) {
      // A delayed request can arrive after a hide/new view; the server fences sequence.
      // No response callback can renew a lease or act for a later account.
      if(owner!==state.user?.id)return;
      if(pushIdentity.sequence>=Number.MAX_SAFE_INTEGER)return;
      const body={...pushIdentity,sequence:++pushIdentity.sequence,session_id:visible?session.id:null,visible};
      // Persist the high-water mark before dispatch, including best-effort hides.
      if(pushIdentityKey)try{win.sessionStorage.setItem(pushIdentityKey,JSON.stringify(pushIdentity));}catch{pushIdentityKey=null;}
      cancelPresenceRequest();
      const request={controller:new win.AbortController(),deadline:null};pushRequest=request;
      request.deadline=win.setTimeout(()=>{if(pushRequest===request)cancelPresenceRequest();},10000);
      void api.request('/push/presence',{method:'POST',body,signal:request.controller.signal}).catch(error=>{
        if(error.status===401 && current() && pushRequest===request && !request.controller.signal.aborted)expiredSession();
      }).finally(()=>{
        win.clearTimeout(request.deadline);if(pushRequest===request)pushRequest=null;
      });
    }
    function update(heartbeat=false) {
      win.clearTimeout(timer);timer=null;
      if(!current())return;
      const visible=!pageHidden && doc.visibilityState==='visible' && focused && doc.hasFocus();
      if(visible!==live || visible && heartbeat){live=visible;send(visible);}
      if(visible)timer=win.setTimeout(()=>update(true),15000);
    }
    const focus=()=>{focused=true;update();},blur=()=>{focused=false;update();},visibility=()=>update();
    const hide=()=>{pageHidden=true;update();},show=()=>{pageHidden=false;focused=doc.hasFocus();update();};
    win.addEventListener('focus',focus);win.addEventListener('blur',blur);win.addEventListener('pagehide',hide);win.addEventListener('pageshow',show);doc.addEventListener('visibilitychange',visibility);
    update();
    return ()=>{
      if(disposed)return;disposed=true;win.clearTimeout(timer);
      // A blur may already have dispatched the only revoke. Keep its bounded
      // request alive; send(false) below supersedes an outstanding show if needed.
      win.removeEventListener('focus',focus);win.removeEventListener('blur',blur);win.removeEventListener('pagehide',hide);win.removeEventListener('pageshow',show);doc.removeEventListener('visibilitychange',visibility);
      if(live){live=false;send(false);}
    };
  }
  const messageBox=()=>h('textarea',{name:'message',rows:1,placeholder:'Message Hermes','aria-label':'Message Hermes',maxlength:32000});
  // What a reopened chat shows until fresh data arrives: the last view to read
  // and scroll, and a box to go on writing in. Nothing in it can act.
  // An empty box is one row. It opens for typing or a model choice. It closes after a
  // click outside it, never on the press, so nothing moves under the finger.
  function foldBox(composer,textarea,photos=()=>false) {
    // An attribute, not :has(): that is checked again for each change in a long chat.
    const row=()=>{
      const one=composer.dataset.open!=='true' && !textarea.value && !photos();
      composer.toggleAttribute('data-row',one);composer.toggleAttribute('data-ready',Boolean(textarea.value.trim()) || photos());
      // Browsers without field-sizing get the height of the text from here.
      if(win.CSS?.supports?.('field-sizing','content'))return;
      textarea.style.height='';if(one)return;
      textarea.style.height='auto';const tall=textarea.scrollHeight;textarea.style.height=tall?`${tall}px`:'';
    };
    // Focus on the model alone moves nothing: its native list opens where it was pressed.
    const open=event=>{if(event.target.matches(event.type==='change'?'textarea,select':'textarea')){composer.dataset.open='true';row();}};
    const close=event=>{if(!composer.contains(event.target))delete composer.dataset.open;row();};
    row();textarea.addEventListener('input',row);
    for(const type of ['focusin','change'])composer.addEventListener(type,open);
    doc.addEventListener('click',close);
    return {row,stop(){textarea.removeEventListener('input',row);for(const type of ['focusin','change'])composer.removeEventListener(type,open);doc.removeEventListener('click',close);}};
  }
  function savedView(header,sessionId,owner,current) {
    const view=memory.view(owner,sessionId);if(!view)return null;
    view.className='messages saved-view';view.setAttribute('aria-label','Conversation');view.setAttribute('aria-busy','true');
    const draftKey=key(`draft:${sessionId}`),textarea=messageBox(),opened=watchOpened(view),stale=h('div',{class:'stale-view',role:'status',hidden:true});
    const typed=()=>{if(current()){draftOf.set(sessionId,null);drafts.set(sessionId,textarea.value);storage.set(draftKey,textarea.value);}};
    textarea.value=boxText(sessionId);textarea.addEventListener('input',typed);
    const composer=h('form',{class:'composer',onsubmit:event=>event.preventDefault()},h('div',{class:'composer-editor'},textarea),
      h('div',{class:'composer-bottom'},button(icon('plus'),null,'quiet icon-button',{'aria-label':'Add photos or files',disabled:true}),button(icon('send'),null,'send',{'aria-label':'Send message',disabled:true})));
    const fit=foldBox(composer,textarea),beforeBox=stopExtras;stopExtras=()=>{fit.stop();beforeBox?.();};
    content.replaceChildren(header,view,stale,composer);fit.row();
    view.scrollTop=view.scrollHeight;
    return {textarea,marks:()=>readingMarks(view),left:()=>view.scrollHeight-view.scrollTop,
      // Settles when the reader asks again or the connection comes back.
      retry:(error,connection)=>new Promise(resolve=>{
        const bottom=atBottom(view),before=stopExtras,again=button('Retry opening session',()=>finish(),'secondary');
        const finish=()=>{if(again.disabled)return;again.disabled=true;connection?.messages(null);win.removeEventListener('online',finish);view.setAttribute('aria-busy','true');resolve();};
        connection?.messages(finish);win.addEventListener('online',finish);stopExtras=()=>{win.removeEventListener('online',finish);before?.();};
        view.removeAttribute('aria-busy');stale.replaceChildren(h('p',{},`This view may be out of date. ${errorMessage(error)}`),again);stale.hidden=false;
        if(bottom)view.scrollTop=view.scrollHeight;
      }),
      open:openTurns(view),reopen:opened,leave(messages){textarea.removeEventListener('input',typed);fit.stop();opened(messages);}};
  }
  // An answer is seen when it is finished and its page is visible, not when it arrives.
  // PUT, because repeating it is safe: it never submits, steers or stops work.
  const seenRuns=new Set();
  function markSeen(run,version) {
    if(!run?.id || seenRuns.has(run.id) || !['completed','failed','cancelled'].includes(run.status))return;
    const send=()=>{
      const current=!destroyed && version===routeVersion;
      if(current && doc.visibilityState==='hidden')return;
      doc.removeEventListener('visibilitychange',send);if(!current || seenRuns.has(run.id))return;
      seenRuns.add(run.id);
      // A missed mark only leaves the answer new, so it never interrupts the reader.
      void api.request(`/runs/${encodeURIComponent(run.id)}/seen`,{method:'PUT',body:{}})
        .catch(error=>{seenRuns.delete(run.id);if(error.status===401 && !destroyed && version===routeVersion)expiredSession();});
    };
    doc.addEventListener('visibilitychange',send);send();
  }
  async function openSession(session, notificationTarget=null) {
    if(deletions.get(deletionKey(state.user?.id,session.id))==='deleted'){inform('This session was deleted. Its stored history is no longer available.');return;}
    if(!apart() && listShown())listTop=content.scrollTop;
    disconnect();leaveConversation();if(!apart()){leavePage();pageVersion++;}
    approvalHistoryAnchors=null;
    const version = ++routeVersion,owner=state.user?.id;
    const current=()=>!destroyed && version===routeVersion && owner===state.user?.id;
    const resolveTitle=!Object.hasOwn(session,'title');
    if(!apart()){state.view='chats';markTab('chats');}
    state.session=session;openingSession=session.id;enterChat(session.id);
    const title=session.title || (resolveTitle?'Session':'Untitled session');
    // Model and context live in details, so the chat keeps the space.
    const facts=h('dl',{class:'session-facts','aria-label':'Model and context',hidden:true});
    if(sourceName(session.source)){facts.hidden=false;facts.append(h('div',{},h('dt',{},'Started in'),h('dd',{},sourceName(session.source))));}
    const rename=button('Rename',()=>{closeDetails?.();renameSession(session);},'secondary',{'aria-label':'Rename session',disabled:resolveTitle});
    const header=h('header',{class:'topbar conversation-head'},button(icon('back'),()=>back(),'quiet chat-back',{'aria-label':backLabel()}),h('div',{class:'conversation-title'},h('h1',{title},title),h('span',{class:'conversation-status',role:'status','aria-live':'polite'})),
      button(icon('newchat'),e=>action(e.currentTarget,async()=>{
        const here=()=>!destroyed && version===routeVersion && header.isConnected;if(!here())return;
        const created=await api.request('/sessions',{method:'POST',body:{title:'New chat'}});if(here())await openSession(created);
      }),'quiet icon-button',{'aria-label':'New chat',title:'New chat'}),
      button(icon('more'),()=>{
        if(version!==routeVersion || closeDetails)return;
        closeDetails=openSheet('Session details',close=>[h('h2',{},session.title || 'Untitled session'),facts,
          h('div',{class:'actions'},rename,button('Close',()=>close(),'quiet'))],()=>{closeDetails=null;});
      },'quiet icon-button',{'aria-label':'Session details',title:'Session details'}));
    content.classList.add('conversation');if(apart())markOpen();
    const viewOwner=JSON.stringify([owner,state.user?.profile]),early=notificationTarget?null:savedView(header,session.id,viewOwner,current);
    if(!early)content.replaceChildren(header,h('p',{class:'loading'},'Loading…'));
    while(resolveTitle) {
      try {
        const metadata=await api.request(`/sessions/${encodeURIComponent(session.id)}`);
        if(!current())return;
        if(metadata?.id!==session.id || (metadata.title!==null && typeof metadata.title!=='string'))throw new Error('Session metadata unavailable.');
        session.title=metadata.title;
        const heading=header.querySelector('h1');heading.textContent=heading.title=session.title || 'Untitled session';
        rename.disabled=false;
        break;
      } catch(error) {
        if(!current())return;
        if(error.status===401){expiredSession();return;}
        if(early && transientReadFailure(error)){await early.retry(error);if(!current())return;continue;}
        memory.forget(session.id);
        const heading=header.querySelector('h1');heading.textContent=heading.title='Session unavailable';
        content.replaceChildren(header,h('p',{class:'inline-error',role:'status'},errorMessage(error)),button('Retry opening session',()=>{if(current())void action(null,()=>openSession({id:session.id},notificationTarget));},'secondary'));
        return;
      }
    }
    const refreshTitle=async(signal,latest)=>{
      try {
        const metadata=await api.request(`/sessions/${encodeURIComponent(session.id)}`,{signal});
        if(!current() || !latest() || signal.aborted || metadata?.id!==session.id || (metadata.title!==null && typeof metadata.title!=='string'))return;
        session.title=metadata.title;
        const heading=header.querySelector('h1');heading.textContent=heading.title=session.title?.trim() ? session.title : 'Untitled session';
      } catch(error) {if(current() && latest() && !signal.aborted && error.status===401)expiredSession();}
    };
    const connection=watchConversation(session,version,header.querySelector('.conversation-status'),refreshTitle);headerState=connection;
    let initial=connection.token(),result;
    for(;;) {
      try {result=await api.request(`/sessions/${encodeURIComponent(session.id)}/messages?latest=true&turn_boundary=true`);break;}
      catch(error){
        if(!current())return;
        if(error.status===401){expiredSession();return;}
        connection.failure(initial);
        if(early && transientReadFailure(error)){await early.retry(error,connection);if(!current())return;initial=connection.token();continue;}
        // A chat that is gone, or no longer open to this account, shows nothing old.
        memory.forget(session.id);
        content.replaceChildren(header,h('p',{class:'inline-error',role:'status'},errorMessage(error)),
          button('Retry opening session',()=>{if(current())void action(null,()=>openSession({id:session.id},notificationTarget));},'secondary'));
        return;
      }
    }
    if (!current()) return;
    connection.snapshot(result,initial);
    const messages = h('div',{class:'messages','aria-label':'Conversation'});
    let initialRestorePending=true,initialScrollAway=false,recentScrollIntent=-Infinity;
    const scrollKeys=new Set(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' ']);
    const markInitialScrollIntent=event=>{
      if(!initialRestorePending)return;
      if(event.type==='keydown' && !scrollKeys.has(event.key))return;
      recentScrollIntent=win.performance.now();
    };
    const noteInitialScroll=()=>{
      if(!initialRestorePending || win.performance.now()-recentScrollIntent>250)return;
      if(messages.scrollHeight-messages.scrollTop-messages.clientHeight>4)initialScrollAway=true;
    };
    messages.addEventListener('wheel',markInitialScrollIntent,{passive:true});
    messages.addEventListener('touchstart',markInitialScrollIntent,{passive:true});
    messages.addEventListener('pointerdown',markInitialScrollIntent,{passive:true});
    messages.addEventListener('keydown',markInitialScrollIntent);
    messages.addEventListener('scroll',noteInitialScroll,{passive:true});
    const finishInitialRestore=()=>{initialRestorePending=false;recentScrollIntent=-Infinity;};
    const stopInitialRestoreWatch=()=>{
      finishInitialRestore();
      messages.removeEventListener('wheel',markInitialScrollIntent);
      messages.removeEventListener('touchstart',markInitialScrollIntent);
      messages.removeEventListener('pointerdown',markInitialScrollIntent);
      messages.removeEventListener('keydown',markInitialScrollIntent);
      messages.removeEventListener('scroll',noteInitialScroll);
    };
    const shouldFollowInitialRestore=()=>(!notificationTarget || !initialRestorePending)
      && messages.scrollHeight-messages.scrollTop-messages.clientHeight<100
      && !win.getSelection()?.toString() && (!initialRestorePending || !initialScrollAway);
    stopDisclosureReachability=observeDisclosureReachability(messages,current);
    const folds=observeTurnFolds(messages,()=>h('span',{'aria-hidden':'true',class:'disclosure-icon'},icon('chevron')),current,input=>{
      // The box can also hold the kept text of a message that may have been sent.
      if(!textarea.value.trim() && restoreText(input,true))textarea.focus();else inform('The message box already has text. Clear it first, then press Try again.');
    },icon);
    const resultIds=new Set(),saved=trackSaved(messages);
    let reflowBackground=()=>({changed:false,tail:false});
    const reminderIds=new Set();
    function renderReminders(owner) {
      if(!Array.isArray(owner.runtime_reminders))return [];
      const nodes=[];
      for(const item of owner.runtime_reminders){
        if(!item || item.role!=='tool' || item.kind!=='context_compression' || typeof item.id!=='string' || !item.id || typeof item.content!=='string' || !item.content.trim() || reminderIds.has(item.id))continue;
        reminderIds.add(item.id);
        nodes.push(markHistoryNode(renderMessage(item),{...item,run_id:owner.run_id || (owner.role===undefined?owner.id:undefined),session_id:session.id},session.id));
      }
      return nodes;
    }
    function renderPage(items=[]) {
      for(const item of items)if(item.role==='tool' && item.tool_call_id)resultIds.add(item.tool_call_id);
      const rendered=[];
      for(const item of items) {
        saved.note(item);
        if(item.role==='assistant' && Array.isArray(item.public_commentary))for(const entry of item.public_commentary){
          if(typeof entry?.content==='string' && entry.content.trim())rendered.push(markHistoryNode(publicActivity(entry.content,undefined,Object.hasOwn(entry,'timestamp')?entry.timestamp:entry.observed_at),{...entry,role:'assistant',run_id:item.run_id,session_id:item.session_id || session.id},session.id));
        }
        const openCalls=item.role==='assistant' ? (item.tool_calls || []).filter(call=>!call.id || !resultIds.has(call.id)) : [];
        const node=renderMessage(item.role==='assistant' ? {...item,tool_calls:openCalls} : item);
        // The result of an open call can arrive later and then takes its place.
        const callRows=openCalls.length?node.querySelectorAll('.tool-preview'):[];openCalls.forEach((call,i)=>{if(call.id && callRows[i])callRows[i].dataset.openCall=call.id;});
        if(node.nodeType===11 && !node.childNodes.length)continue;
        markHistoryNode(node,item,session.id);folds.saved(node,item);
        // Text that came with tool calls is a step, as it is in the live turn.
        if(item.role==='assistant' && item.tool_calls?.length && node.matches?.('.assistant-message')){
          node.dataset.turnStep='true';
          node.querySelector(':scope > .message-foot')?.remove();
        }
        if(item.role==='assistant' && item.source==='journal' && item.run_id && item.channel!=='commentary')
          deferPublicTail(node,item.public_tail,item.observed_at,{run_id:item.run_id,session_id:item.session_id || session.id,source:item.source});
        const previous=rendered.at(-1);
        if(node.matches?.('.tool-activity') && previous?.matches?.('.tool-activity')) {
          previous.querySelector('.tool-rows').append(...node.querySelector('.tool-rows').children);
          refreshToolActivity(previous);
        } else rendered.push(node);
        if(item.role==='user')rendered.push(...renderReminders(item));
      }
      return rendered;
    }
    messages.append(...renderPage(result.items));folds.refresh();
    let oldestOffset=result.offset ?? 0,loadingOlder=null;
    // Later turns can push the last answer off this page, and two turns can have
    // equal text, so the server names the run only on the page with its answer.
    const noticeAnswer=page=>{if(!result.run && result.last_run?.id && page.answered_run_id===result.last_run.id)markSeen(result.last_run,version);};
    const turnHint=h('p',{class:'caption turn-continuation',hidden:!result.turn_boundary?.truncated},'This turn continues earlier. Load older messages to see the rest.');
    messages.prepend(turnHint);
    let more,latest=null,renderApprovals=()=>{},settleSavedSend=()=>{},approvalHistoryReader=null;
    // One line at the top. Its height stays the same, so the messages do not move.
    const olderStatus=h('p',{class:'sr-only',role:'status'});
    const sayOlder=busy=>{
      if(!more)return;
      olderStatus.textContent=busy?'Loading older messages…':'';
      if(busy)more.setAttribute('aria-busy','true');else more.removeAttribute('aria-busy');
      more.replaceChildren(h('span',{},...(busy?[statusSymbol('running'),'Loading older messages…']:['Load older messages'])));
    };
    const loadOlder=()=>{
      if(loadingOlder)return loadingOlder;
      if(!current() || oldestOffset<=0)return Promise.resolve(false);
      const limit=Math.min(100,oldestOffset),offset=oldestOffset-limit;
      const request=(async()=>{
        const page=await api.request(`/sessions/${encodeURIComponent(session.id)}/messages?limit=${limit}&offset=${offset}&turn_boundary=true`);
        if(!current())return false;
        if(approvalHistoryReader){
          const moved=doc.activeElement!==approvalHistoryReader.focus
            || messages.scrollTop!==approvalHistoryReader.top;
          approvalHistoryReader.moved ||= moved;
          if(notificationTarget?.kind==='approval')approvalTargetReaderMoved ||= moved;
        }
        const previousHeight=messages.scrollHeight,previousTop=messages.scrollTop;
        const viewport=messages.getBoundingClientRect(),readerAnchor=[...messages.children].find(node=>{
          const rect=node.getBoundingClientRect();
          return rect.bottom>viewport.top && rect.top<viewport.bottom && !node.hidden && !node.matches('.turn-fold,.turn-kinds,.turn-failed,.steps-earlier');
        }),readerTop=readerAnchor?.getBoundingClientRect().top;
        const fragment=doc.createDocumentFragment();
        settleSavedSend(page.items);
        const olderNodes=renderPage(page.items?.filter(item=>!saved.hasId(item.id))),earliest=turnHint.nextElementSibling;
        const seam=olderNodes.at(-1);
        if(seam?.matches?.('.tool-activity') && earliest?.matches?.('.tool-activity')) {
          earliest.querySelector('.tool-rows').prepend(...seam.querySelector('.tool-rows').children);
          refreshToolActivity(earliest);olderNodes.pop();
        }
        fragment.append(...olderNodes);latest?.read(fragment);
        turnHint.after(fragment);
        approvalHistoryAnchors=null;
        turnHint.hidden=!page.turn_boundary?.truncated;
        oldestOffset=page.offset ?? offset;noticeAnswer(page);
        // Steps the reader can already see stay open when their turn completes.
        folds.refresh({older:new Set(olderNodes)});
        reflowBackground();
        renderApprovals();
        if(!page.items?.length || oldestOffset===0)more?.remove();
        messages.scrollTop=readerAnchor?.isConnected
          ?messages.scrollTop+readerAnchor.getBoundingClientRect().top-readerTop
          :previousTop+messages.scrollHeight-previousHeight;
        if(approvalHistoryReader){
          approvalHistoryReader.focus=doc.activeElement;approvalHistoryReader.top=messages.scrollTop;
        }
        return Boolean(page.items?.length);
      })();
      const pending=request.finally(()=>{if(loadingOlder===pending){loadingOlder=null;sayOlder(false);}});
      loadingOlder=pending;sayOlder(true);
      return pending;
    };
    let older=null;const olderNote=h('p',{class:'caption older-note',role:'status'},'Older messages could not be loaded. Use the button to try again.');
    if(oldestOffset > 0){
      more=button('Load older messages',e=>action(e.currentTarget,async()=>{try{await loadOlder();}catch(error){if(error.status!==401)older?.stop(error);throw error;}if(olderNote.isConnected)keepPlace(messages,()=>olderNote.remove());older?.resume();}),'older-messages');sayOlder(false);
      messages.prepend(more);
    }
    if (!result.items?.length) messages.append(empty('New chat',''));
    // A reader who scrolled up in the saved view may be looking at an older page.
    for(let pages=0;early && pages<5 && oldestOffset>0;pages++){
      const marks=early.marks();
      if(!marks || marks.some(({node})=>sameNode(messages,node)))break;
      try{if(!await loadOlder())break;connection.success();}
      catch(error){
        if(!current())return;if(error.status===401){expiredSession();return;}
        if(!transientReadFailure(error))break;
        // Without that page their place is not there, so the saved view stays until it loads.
        connection.failure();await early.retry(error,connection);pages--;
      }
      if(!current())return;
    }
    let notificationTargetNode=null,notificationTargetRun=null,notificationTargetRead=null,notificationTargetNotice=null;
    const showRequestTargetNotice=retryable=>{
      notificationTargetNotice?.remove();
      const unavailable=h('section',{class:'clarification-card notification-unavailable',role:'status'},
        h('h3',{},retryable?'Request details could not be loaded':'Request unavailable'),
        h('p',{},retryable?'This request could not be loaded right now. Your chat history is unchanged.'
          :'This request is no longer available in this chat.'));
      if(retryable){
        let retry;
        retry=button('Retry request details',()=>{
          if(!current() || !retry.isConnected || retry.disabled || notificationTargetRead)return;
          retry.disabled=true;
          void restoreRequestTarget();
        },'secondary',{disabled:true});
        unavailable.append(retry);
      }
      messages.append(unavailable);notificationTargetNotice=unavailable;
      unavailable.scrollIntoView?.({block:'center'});
    };
    const restoreRequestTarget=()=>{
      if(notificationTargetRead)return notificationTargetRead;
      const pending=(async()=>{
        let run=notificationTargetRun;
        if(!run){
          try{run=await api.request(`/runs/${encodeURIComponent(notificationTarget.run_id)}`);}
          catch(error){
            if(!current())return;
            if(error.status===401){expiredSession();return;}
            showRequestTargetNotice(transientReadFailure(error));return;
          }
          if(!current())return;
          if(run?.id!==notificationTarget.run_id || run.session_id!==notificationTarget.run_session_id
              || notificationTarget.session_id!==session.id
              || typeof run.input!=='string' || !run.input.trim()){
            showRequestTargetNotice(false);return;
          }
          notificationTargetRun=run;
        }
        const findAnchor=()=>[...messages.querySelectorAll('[data-history-run]')]
          .find(node=>node.dataset.historyRun===run.id && node.dataset.historySession===session.id);
        let anchor=findAnchor(),pages=0;
        while(!anchor && oldestOffset>0 && pages++<100){
          let loaded;
          try{loaded=await loadOlder();}
          catch(error){
            if(!current())return;
            if(error.status===401){expiredSession();return;}
            showRequestTargetNotice(transientReadFailure(error));return;
          }
          if(!current())return;
          if(!loaded)break;
          anchor=findAnchor();
        }
        if(!current() || notificationTargetNode?.isConnected)return;
        notificationTargetNotice?.remove();notificationTargetNotice=null;
        const target=h('article',{class:'message notification-target','data-notification-run':run.id,
          'data-history-run':run.id,'data-history-session':session.id,tabindex:'-1'},
        h('div',{class:'message-author'},run.status==='failed'?'Request needs attention'
          :run.status==='completed'?'Request finished':'Request outcome unavailable',
          messageTime(run.updated_at || run.created_at)),
        h('p',{class:'notification-request-input'},run.input),
        h('strong',{},run.status==='completed'?'Result':'Status'),
        run.status==='completed' && typeof run.output==='string' && run.output.trim()
          ? answerBody(run.output,`journal:${run.id}:assistant`,session.id).body
          : h('p',{class:'notification-request-result'},run.status==='failed'
            ? 'The request failed. Review its session for details.'
            : `The request status is ${typeof run.status==='string'?run.status:'unavailable'}.`));
        messages.querySelector('.empty')?.remove();
        if(anchor)anchor.after(target);else messages.append(target);
        notificationTargetNode=target;
        if(current() && messages.isConnected && target.isConnected){
          target.scrollIntoView?.({block:'center'});target.focus();
        }
      })();
      notificationTargetRead=pending;
      const release=()=>{
        if(notificationTargetRead!==pending)return;
        notificationTargetRead=null;
        const retry=notificationTargetNotice?.querySelector('button');
        if(retry)retry.disabled=false;
      };
      void pending.then(release,release);
      return pending;
    };
    if(notificationTarget?.kind==='request'){
      await restoreRequestTarget();
      if(!current())return;
    }
    const draftKey=key(`draft:${session.id}`);
    const textarea = early?.textarea ?? messageBox(),savedDraft=boxText(session.id);
    if(textarea.value!==savedDraft)textarea.value=savedDraft;
    // Every text that the app itself puts in the box goes through here, so the box opens for it.
    let rowBox=()=>{};const setBox=value=>{textarea.value=value;rowBox();};
    // Moving the box into the fresh composer drops focus, so note it first.
    const typing=early && doc.activeElement===textarea?[textarea.selectionStart,textarea.selectionEnd]:null;
    const selectedPhotos=[];
    let photoSelectionChanged=null;
    const photoInput=h('input',{class:'photo-input',type:'file',hidden:true,multiple:true,'aria-label':'Add photos or files'});
    const addPhotos=button('',()=>photoInput.click(),'quiet icon-button',{'aria-label':'Add photos or files',title:'Add up to four photos or files'});
    addPhotos.append(icon('plus'));
    const photoTray=h('div',{class:'photo-tray',hidden:true,'aria-label':'Selected photos and files'});
    const photoStatus=h('p',{class:'photo-status caption',role:'status','aria-live':'polite',hidden:true});
    const releasePhoto=async photo=>{if(photo.metadata)try{await api.request(attachmentPath(session.id,photo.kind,photo.metadata.id),{method:'DELETE'});}catch{}};
    // Leaving the chat before its photos are uploaded cancels the message. The files stay.
    const dropUploads=photos=>{for(const photo of photos)if(photo.metadata){void releasePhoto(photo);photo.metadata=null;photo.uploadKey=win.crypto.randomUUID();}};
    // Photos of an uncertain message stay as they are until its outcome is known.
    const uncertainPhoto=photo=>sendsOf(session.id,'uncertain').some(record=>record.photos.includes(photo));
    // So do those of a Queue request that is on its way or has no known outcome.
    let queueHolds=()=>false,leaveQueue=()=>{};
    const lockedPhoto=photo=>uncertainPhoto(photo) || queueHolds(photo);
    const clearPhotos=()=>{leaveQueue();for(const record of sendsOf(session.id,'sending'))if(record.attempt.upload_pending)dropUploads(record.photos);for(const photo of selectedPhotos){if(!lockedPhoto(photo))void releasePhoto(photo);dropPreview(photo);}selectedPhotos.length=0;photoTray.replaceChildren();photoTray.hidden=true;photoInput.value='';};
    const removePhoto=(photo,control)=>{
      if(photo.removing)return;
      photo.removing=true;
      control.dataset.locked='true';
      void action(control,async()=>{
        try{
          if(photo.metadata)await api.request(attachmentPath(session.id,photo.kind,photo.metadata.id),{method:'DELETE'});
        }catch(error){
          photo.removing=false;
          photoStatus.hidden=false;
          photoStatus.textContent='Could not remove the attachment. Your text and attachments are retained; try again.';
          renderPhotoSelection();
          throw error;
        }
        if(!current())return;
        const position=selectedPhotos.indexOf(photo);
        if(position<0)return;
        dropPreview(photo);selectedPhotos.splice(position,1);photoStatus.hidden=true;renderPhotoSelection();
      });
    };
    const renderPhotoSelection=()=>{
      photoTray.replaceChildren(...chosenFiles({h,button,icon},selectedPhotos,{remove:removePhoto,locked:photo=>lockedPhoto(photo) || !!photo.removing}));
      photoTray.hidden=!photoTray.childNodes.length;rowBox();
      photoSelectionChanged?.();
    };
    // The photos of a message leave the box with it. What comes back goes before newer ones.
    const takePhotos=photos=>{for(const photo of photos)if(selectedPhotos.includes(photo))selectedPhotos.splice(selectedPhotos.indexOf(photo),1);renderPhotoSelection();};
    const previewOf=file=>{try{return win.URL?.createObjectURL?.(file) || '';}catch{return '';}};
    // show draws the list that has this photo, and is null if none has it any more.
    const attach=(file,show=photo=>selectedPhotos.includes(photo) && renderPhotoSelection)=>{
      const kind=isPhoto(file)?'photo':'file',photo={file,kind,name:file.name || 'File',size:file.size,previewUrl:kind==='photo'?previewOf(file):'',uploadKey:win.crypto.randomUUID(),metadata:null};
      // A picture that only some browsers can read is a file until it has been read.
      if(kind==='file' && isHeic(file))photo.ready=heicPhoto(win,file).then(jpeg=>{
        photo.ready=null;if(!jpeg)return;
        Object.assign(photo,{file:jpeg,kind:'photo'});
        const draw=current() && show(photo);if(draw){photo.previewUrl=previewOf(jpeg);draw();}
      });
      return photo;
    };
    // One that is on the server already. Its file is no longer here, or never was.
    const storedPhoto=({id,kind,name,size,session_id:home=session.id})=>({file:null,kind:kind==='file'?'file':'photo',name:typeof name==='string'?name:'File',size,
      previewUrl:'',uploadKey:'',metadata:{id,status:'pending',url:attachmentURL(home,kind,id)}});
    const isStored=item=>typeof item?.id==='string' && /^[a-f0-9]{32}$/.test(item.id);
    const upload=(photos,say,wanted)=>uploadAll(api,photos,{path:kind=>attachmentPath(session.id,kind),say,wanted});
    const returnPhotos=photos=>{
      for(const photo of photos)if(photo.kind==='photo' && photo.file && !photo.previewUrl)photo.previewUrl=previewOf(photo.file);
      selectedPhotos.unshift(...photos);renderPhotoSelection();
    };
    photoInput.addEventListener('change',()=>{
      const files=[...(photoInput.files || [])];
      photoInput.value='';
      if(!files.length)return;
      const {usable,refused}=usableFiles(files);
      // Attachments on their way can come back, so they count too.
      if(selectedPhotos.length+usable.length+sendsOf(session.id,'sending').reduce((sum,record)=>sum+record.photos.length,0)>MAX_ATTACHMENTS){
        photoStatus.hidden=false;photoStatus.textContent=TOO_MANY;
        return;
      }
      selectedPhotos.push(...usable.map(file=>attach(file)));
      photoStatus.hidden=!refused;photoStatus.textContent=refused;
      renderPhotoSelection();
    });
    const accepted=result.run || result.last_run;
    // A message shows as soon as it is sent. Its key links the one copy on
    // screen to the attempt journal until the server or saved history has it.
    const sentMessages=new Map();let openedText=textarea.value.trim(),emptyChat=null;
    const sendState=record=>{
      const {attempt}=record,sendKey=attempt.idempotency_key,node=sentMessages.get(sendKey);if(!node)return;
      const uncertain=record.state==='uncertain',newest=()=>attempts.get(session.id)?.idempotency_key===sendKey;
      // The journal holds only the newest attempt, so only that one can be retried.
      const retry=uncertain && newest()?button('Retry',()=>{
        if(!current() || !newest())return;
        if(dispatch===submit)return action(send,()=>submit(attempts.get(session.id)));
        inform('This message can be retried when the current run has finished.');
      },'secondary',{'aria-label':'Retry this message'}):null;
      node.querySelector('.send-state')?.remove();node.dataset.sendState=record.state;
      node.append(h('div',{class:'send-state caption',role:'status'},h('span',{},uncertain?'Not confirmed. This message may already have been sent.':'Sending…'),retry));
    };
    const showSent=record=>{
      const {attempt,photos}=record;let node=sentMessages.get(attempt.idempotency_key);
      if(!node){
        for(const older of sentMessages.values())older.querySelector('.send-state button')?.remove();
        node=renderMessage({role:'user',content:attempt.input,session_id:session.id});node.sentAt=record.at;
        const pictures=photos.filter(photo=>photo.kind!=='file'),files=photos.filter(photo=>photo.kind==='file');
        if(pictures.length)node.append(h('div',{class:'message-photos','aria-label':'Attached photos'},...pictures.map(photo=>{
          const src=photo.previewUrl || photo.metadata?.url;
          return src?h('img',{src,alt:'Attached photo'}):h('p',{class:'caption'},'Photo attached');
        })));
        if(files.length)node.append(h('div',{class:'message-files','aria-label':'Attached files'},...files.map(photo=>fileChip({h,icon},photo))));
        sentMessages.set(attempt.idempotency_key,node);
      }
      emptyChat=messages.querySelector('.empty') || emptyChat;emptyChat?.remove();
      // A retry is the same message, so it keeps its place.
      if(node.parentElement!==messages)messages.append(node);
      sendState(record);return node;
    };
    // Messages from elsewhere can have arrived below one whose sending was uncertain.
    const overtaken=node=>{const all=[...messages.children];return all.slice(all.indexOf(node)+1).some(other=>other.matches('.message,[data-history-id]'));};
    const withReminders=node=>{const own=[node];while(own.at(-1).nextElementSibling?.matches('.process-history'))own.push(own.at(-1).nextElementSibling);return own;};
    const withdrawSent=sendKey=>{
      sentMessages.get(sendKey)?.remove();sentMessages.delete(sendKey);
      if(emptyChat && !messages.querySelector('.message,details,.card'))messages.append(emptyChat);
    };
    const savedRun=run=>[...messages.querySelectorAll('[data-turn-start=true][data-history-id]')].some(node=>node.dataset.historyRun===run.id);
    const liveRun=run=>[...messages.querySelectorAll('.live-message')].some(node=>node.dataset.historyRun===run.id);
    // Turns started from this chat. Their saved messages are already on screen.
    const ownRuns=new Map(),ran=(run,input)=>{if(run?.id && !ownRuns.has(run.id))ownRuns.set(run.id,{input:input ?? '',created_at:run.created_at});};
    // Accepted messages whose turn was not followed here, because a newer one was sent.
    // Their answer shows at once if it is there. History brings the whole turn.
    const behind=new Map();
    const answered=run=>run.status==='completed' && typeof run.output==='string' && !!run.output.trim();
    const toEnd=node=>{keepPlace(messages,()=>messages.append(...withReminders(node)));approvalHistoryAnchors=null;};
    const showBehind=(run,node)=>{
      const answer=answered(run)
        ?renderMessage({id:`journal:${run.id}:assistant`,role:'assistant',content:run.output,timestamp:run.updated_at,run_id:run.id,session_id:session.id}):null;
      behind.set(run.id,{node,answer});if(!answer)return;
      keepPlace(messages,()=>{withReminders(node).at(-1).after(answer);folds.refresh();});markSeen(run,version);
    };
    // The copy on screen becomes the saved message, unless history already has it.
    const settleSent=(attempt,run)=>{
      ran(run,attempt.input);
      const node=sentMessages.get(attempt.idempotency_key);if(!node)return null;
      if(savedRun(run)){withdrawSent(attempt.idempotency_key);return null;}
      sentMessages.delete(attempt.idempotency_key);
      const atBottom=messages.scrollHeight-messages.scrollTop-messages.clientHeight<100 && !win.getSelection()?.toString();
      const saved=renderMessage({role:'user',content:attempt.input,timestamp:run.created_at,run_id:run.id,session_id:session.id,attachments:run.attachments});
      const shown='.message-photos,.message-files',attached=saved.querySelectorAll(shown);
      node.querySelector('.message-author').replaceWith(saved.querySelector('.message-author'));
      node.querySelector('.send-state')?.remove();for(const old of node.querySelectorAll(shown))old.remove();node.append(...attached);
      delete node.dataset.sendState;Object.assign(node.dataset,saved.dataset);
      node.after(...renderReminders(run));approvalHistoryAnchors=null;
      if(atBottom)messages.scrollTop=messages.scrollHeight;
      return node;
    };
    const restoreText=(raw,onlyIfEmpty=false)=>{
      const typed=writtenText(session.id,textarea.value);
      // Text the reader found in the box and then changed is already their choice.
      if(!raw.trim() || typed.trim() && (onlyIfEmpty || openedText===raw.trim()))return false;
      const next=unsentText(raw,typed),shift=typed.trim()?next.length-typed.length:0,start=textarea.selectionStart+shift,end=textarea.selectionEnd+shift;
      if(next===typed)return false;
      setBox(next);if(shift)textarea.setSelectionRange(start,end);
      setDraft(session.id,next);return true;
    };
    const sameDraft=attempt=>draftOf.has(session.id)?draftOf.get(session.id)===attempt.idempotency_key:(drafts.get(session.id) ?? textarea.value).trim()===attempt.input;
    // A reply can arrive after this chat was reopened. The open view shows it.
    currentSends={owner:state.user?.id,sessionId:session.id,
      uncertain(record){
        const sendKey=record.attempt.idempotency_key;sendState(record);returnPhotos(record.photos);
        // Only the newest message can be retried from the box. The text of an older one stays in the chat.
        if(attempts.get(session.id)?.idempotency_key===sendKey && restoreText(record.raw,true))draftOf.set(session.id,sendKey);
      },
      rejected(record){
        const sendKey=record.attempt.idempotency_key;withdrawSent(sendKey);returnPhotos(record.photos);restoreText(record.raw);
        // From now on this is the reader's own draft, which no other message may clear.
        if(draftOf.get(session.id)===sendKey)draftOf.set(session.id,null);
      },
      accepted(attempt,run,draftSent){
        if(draftSent)setBox('');
        const node=settleSent(attempt,run);if(!node || liveRun(run))return;
        const later=[...sentMessages.values()].some(other=>node.compareDocumentPosition(other)&4),passed=overtaken(node);
        // An answer that is there already belongs beside its question, also when newer turns have finished.
        if(later || passed && answered(run) || dispatch!==submit || send.disabled){showBehind(run,node);return;}
        if(passed)toEnd(node);
        void trackRun({...run,session_id:session.id},messages,composerAction);
      }};
    const approvalNotice=h('div',{class:'approval-notice',role:'status','aria-live':'polite',hidden:true});
    const approvalCards=new Map(),approvalItems=new Map(),approvalFinals=new Map(),approvalCardViews=new Map(),approvalActionStates=new Map(),approvalDetailReads=new Map(),
      approvalDetailEpochs=new Map();
    let approvalDetailEpoch=0;
    let approvalRevision=0,approvalListRevision=0,approvalPending=new Map(),genericApproval=false,
      currentApprovalRun=accepted?.id || notificationTarget?.run_id,
      currentApprovalRunSession=accepted?.session_id || notificationTarget?.run_session_id || session.id,
      approvalTargetPlaceholder=null,
      approvalTargetTimer=null,approvalTargetFocusedCard=false,approvalTargetPlaceholderFocused=false,
      approvalTargetReadGeneration=0;
    const approvalExpiryTimers=new Map();
    let approvalDetailBatchOffset=0,missingApprovalDetailOffset=0,missingApprovalDetailsRefreshing=false,
      approvalListIncomplete=false;
    const approvalDataFields=[
      'id','run_id','run_session_id','request_id','session_id','status','title','command','action',
      'target','expires_at','executable','choices','error','details_unavailable',
      'description','pattern_key','pattern_keys'
    ];
    const sameApprovalIdentity=(left,right)=>left?.id===right?.id && left.run_id===right.run_id
      && left.request_id===right.request_id && left.session_id===right.session_id
      && left.run_session_id===right.run_session_id;
    const freshRejectedApprovalAuthority=(decision,actionState,detail,authorityRevision)=>
      actionState?.needsFreshAuthority && decision?.needsFreshAuthority
      && decision.retryAuthorityRevision<=authorityRevision
      && decision.status==='rejected' && decision.state===actionState
      && !decision.dispatched && !actionState.dispatched && !actionState.decisionStarted
      && !actionState.pending && !actionState.uncertain
      && decision.owner===owner && decision.canonicalSessionId===session.id
      && sameApprovalIdentity(decision.identity,detail);
    const acceptsApprovalDetail=(decision,actionState,detail,authorityRevision)=>{
      if(!decision)return true;
      if(decision.owner!==owner || decision.canonicalSessionId!==session.id
          || decision.state!==actionState || !sameApprovalIdentity(decision.identity,detail))return false;
      if(finalApprovalStatuses.has(detail.status))return true;
      if(decision.retryAuthorityRevision>authorityRevision)return false;
      if(decision.needsFreshAuthority)
        return freshRejectedApprovalAuthority(decision,actionState,detail,authorityRevision);
      return detail.status!=='unavailable' || !(decision.dispatched || actionState?.uncertain);
    };
    const sameApprovalData=(left,right)=>!!left && approvalDataFields.every(field=>
      JSON.stringify(left[field])===JSON.stringify(right[field]));
    const retainedApprovalDecision=item=>{
      const record=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item));
      return record?.owner===owner && record.canonicalSessionId===session.id
        && sameApprovalIdentity(record.identity,item);
    };
    const approvalDetailGeneration=runId=>approvalDetailEpochs.get(runId) || 0;
    const invalidateApprovalDetails=runId=>{
      approvalDetailEpochs.set(runId,++approvalDetailEpoch);
      if(approvalDetailEpochs.size>1000)for(const oldRunId of approvalDetailEpochs.keys()){
        if(oldRunId!==runId && ![...approvalDetailReads.values()].some(read=>read.runId===oldRunId))
          approvalDetailEpochs.delete(oldRunId);
        if(approvalDetailEpochs.size<=1000)break;
      }
      for(const [key,read] of approvalDetailReads){
        if(read.runId!==runId)continue;
        if(approvalDetailReads.get(key)===read)approvalDetailReads.delete(key);
        read.cancel();
      }
    };
    for(const record of approvalDecisionStates.values()){
      const identity=record.identity;
      if(record.owner!==owner || record.canonicalSessionId!==session.id
          || !(record.dispatched || record.needsFreshAuthority || record.rejectedUnavailable)
          || !identity || !['id','run_id','request_id','run_session_id'].every(field=>
            typeof identity[field]==='string' && identity[field])
          || (identity.session_id!==session.id && identity.session_id!==null))continue;
      const status=record.rejectedUnavailable?'unavailable'
        :record.status==='unknown'?'unknown':record.needsFreshAuthority?'details_unavailable':'pending',
        item={...identity,status,executable:status==='pending',choices:status==='pending'?['once','deny']:[]},key=approvalKey(item);
      approvalItems.set(key,item);
      if(status==='pending'){approvalPending.set(key,item);approvalFinals.delete(key);}
      else approvalFinals.set(key,status);
      approvalActionStates.set(key,record.state);
    }
    const clearApprovalTargetTimer=()=>{
      if(approvalTargetTimer)win.clearTimeout(approvalTargetTimer);
      approvalTargetTimer=null;
    };
    const readApprovalDetail=(approvalId,runId)=>{
      const generation=approvalDetailGeneration(runId),key=JSON.stringify([runId,approvalId,generation]);
      const existing=approvalDetailReads.get(key);
      if(existing)return existing;
      const controller=new win.AbortController();
      const deadline=win.setTimeout(()=>controller.abort(),10000);
      const pending=api.request(`/approvals/${encodeURIComponent(approvalId)}`,{signal:controller.signal})
        .finally(()=>win.clearTimeout(deadline));
      const read={pending,runId,generation,authorityRevision:approvalDecisionAuthorityRevision,cancelled:false,
        valid:()=>!read.cancelled && !controller.signal.aborted
          && approvalDetailGeneration(runId)===generation,
        cancel:()=>{read.cancelled=true;win.clearTimeout(deadline);controller.abort();}};
      approvalDetailReads.set(key,read);
      pending.then(
        ()=>{if(approvalDetailReads.get(key)===read)approvalDetailReads.delete(key);},
        ()=>{if(approvalDetailReads.get(key)===read)approvalDetailReads.delete(key);}
      );
      return read;
    };
    const scheduleApprovalTargetTimer=()=>{
      clearApprovalTargetTimer();
      approvalTargetTimer=win.setTimeout(()=>{
        if(current() && approvalTargetPlaceholder?.isConnected){
          approvalTargetPlaceholder.querySelector('h3').textContent='Approval status is taking longer to load';
          approvalTargetPlaceholder.querySelector('p').textContent='You can continue using this chat while the status is checked.';
        }
      },10000);
    };
    const approvalExpired=item=>Number.isFinite(item?.expires_at) && item.expires_at*1000<=Date.now();
    const clearApprovalExpiry=key=>{
      const entry=approvalExpiryTimers.get(key);
      if(entry)win.clearTimeout(entry.timer);
      approvalExpiryTimers.delete(key);
    };
    const expireApproval=(key,item,card)=>{
      if(!current() || owner!==state.user?.id || state.session?.id!==session.id
          || approvalCards.get(key)!==card || !card.isConnected
          || approvalItems.get(key)!==item || approvalPending.get(key)!==item)return;
      const actionState=approvalActionStates.get(key);
      if(actionState?.decisionStarted || actionState?.uncertain){clearApprovalExpiry(key);return;}
      if(!approvalExpired(item)){scheduleApprovalExpiry(key,item,card);return;}
      if(actionState){actionState.pending=false;actionState.decisionStarted=false;actionState.error='';}
      const decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item));
      if(decision && !decision.dispatched && !decision.needsFreshAuthority)
        approvalDecisionStates.delete(decision.key);
      const finalItem={...item,status:'expired',executable:false,choices:[]};
      approvalPending.delete(key);approvalItems.set(key,finalItem);
      rememberHandledApproval(key,finalItem,'expired',true);approvalFinals.set(key,'expired');
      clearApprovalExpiry(key);approvalRevision++;renderApprovals(key);
    };
    const scheduleApprovalExpiry=(key,item,card)=>{
      const existing=approvalExpiryTimers.get(key);
      if(existing?.item===item)return;
      clearApprovalExpiry(key);
      if(!Number.isFinite(item?.expires_at))return;
      const delay=Math.max(1,Math.ceil(item.expires_at*1000-Date.now()));
      const entry={item,timer:null};
      entry.timer=win.setTimeout(()=>{
        if(approvalExpiryTimers.get(key)!==entry)return;
        approvalExpiryTimers.delete(key);
        expireApproval(key,item,card);
      },Math.min(delay,2147483647));
      approvalExpiryTimers.set(key,entry);
    };
    const approvalHistoryKey=(runId,sessionId)=>JSON.stringify([runId,sessionId]);
    const historyAnchors=()=>{
      if(!approvalHistoryAnchors){
        approvalHistoryAnchors=new Map();
        for(const node of messages.querySelectorAll('[data-history-run]')){
          if(node.matches('.approval-card'))continue;
          const key=approvalHistoryKey(node.dataset.historyRun,node.dataset.historySession);
          if(!approvalHistoryAnchors.has(key))approvalHistoryAnchors.set(key,node);
        }
      }
      return approvalHistoryAnchors;
    };
    let approvalHistoryLoading=null,approvalHistoryOutcome='',approvalHistoryPages=0,
      unplacedApprovals=null,approvalHistoryNotice=null,
      approvalTargetHistoryReady=notificationTarget?.kind!=='approval',approvalTargetReaderBaseline=null,
      approvalTargetReaderMoved=false,approvalTargetFocusInProgress=false;
    // The live answer owns the steps of its run. The user's message only stands
    // in for a saved turn, whose steps carry no approval position.
    const liveApprovalRun=item=>[...messages.querySelectorAll('.live-message')].findLast(node=>node.placeApproval && node.dataset.historyRun===item.run_id);
    const approvalAnchor=item=>liveApprovalRun(item) || historyAnchors().get(approvalHistoryKey(item.run_id,session.id));
    const unplacedApprovalItems=()=>[...approvalCards.keys()].map(key=>approvalItems.get(key))
      .filter(item=>item && !approvalAnchor(item)?.isConnected);
    const showApprovalHistory=()=>{
      if(!unplacedApprovals)return;
      if(!unplacedApprovalItems().length){
        unplacedApprovals.remove();return;
      }
      const labels={loading:'Loading earlier approval requests',error:'Approval history unavailable',
        missing:'Approval request not found in saved history',limited:'Earlier approval history limit reached'};
      approvalHistoryNotice.querySelector('h3').textContent=labels[approvalHistoryOutcome]
        || 'Locating earlier approval requests';
      approvalHistoryNotice.querySelector('p').textContent=
        'These cards are not placed in the request timeline. Their approval status is unchanged.';
      approvalHistoryNotice.querySelector('button').hidden=!['error','limited'].includes(approvalHistoryOutcome);
    };
    const recoverApprovalHistory=()=>{
      if(approvalHistoryLoading)return approvalHistoryLoading;
      if(!current() || !unplacedApprovalItems().length
          || ['error','missing','limited'].includes(approvalHistoryOutcome))return Promise.resolve();
      // One bounded walk serves all cards in this chat, not one walk per approval.
      approvalHistoryLoading=Promise.resolve().then(async()=>{
        const previousOffset=oldestOffset,
          target=notificationTarget?.kind==='approval'
            ?unplacedApprovalItems().find(item=>item.id===notificationTarget.approval_id):null,
          retryFocused=approvalHistoryNotice?.contains(doc.activeElement);
        approvalHistoryOutcome='loading';showApprovalHistory();
        if(target){
          const baseline=approvalTargetReaderBaseline;
          approvalHistoryReader={focus:doc.activeElement,top:messages.scrollTop,
            moved:!baseline || (!retryFocused
              && (doc.activeElement!==baseline.focus || messages.scrollTop!==baseline.top))};
        }
        try{
          while(current() && unplacedApprovalItems().length && oldestOffset>0 && approvalHistoryPages<100){
            const previousOffset=oldestOffset;
            approvalHistoryPages++;
            const loaded=await loadOlder();
            if(!current())return;
            if(!loaded || oldestOffset>=previousOffset){approvalHistoryOutcome='missing';break;}
          }
          if(!current())return;
          if(!approvalHistoryOutcome || approvalHistoryOutcome==='loading')
            approvalHistoryOutcome=unplacedApprovalItems().length
              ?oldestOffset>0?'limited':'missing':'';
        }catch(error){
          if(!current())return;
          if(error.status===401){expiredSession();return;}
          approvalHistoryOutcome='error';
        }finally{
          approvalHistoryLoading=null;
          if(current()){
            showApprovalHistory();
            if(oldestOffset<previousOffset && target && approvalAnchor(target)?.isConnected
                && !approvalHistoryReader?.moved){
              approvalTargetFocusedCard=false;focusApprovalTarget();
            }
          }
          approvalHistoryReader=null;
        }
      });
      return approvalHistoryLoading;
    };
    const placeApprovalCard=(card,item)=>{
      const live=liveApprovalRun(item);
      if(live){live.placeApproval(card,item);showApprovalHistory();return;}
      let index=historyAnchors(),key=approvalHistoryKey(item.run_id,session.id),anchor=index.get(key);
      if(anchor && !anchor.isConnected){
        approvalHistoryAnchors=null;index=historyAnchors();anchor=index.get(key);
      }
      if(anchor){
        if(card.parentNode!==anchor.parentNode || card.previousElementSibling!==anchor)anchor.after(card);
      }else{
        if(!unplacedApprovals){
          approvalHistoryNotice=h('div',{},h('h3'),h('p'),
            button('Retry approval history',()=>{
              if(!current() || approvalHistoryLoading)return;
              approvalHistoryOutcome='';approvalHistoryPages=0;
              if(notificationTarget?.kind==='approval'){
                approvalTargetReaderMoved=false;
                approvalTargetReaderBaseline={focus:doc.activeElement,top:messages.scrollTop};
              }
              void recoverApprovalHistory();
            },'secondary'));
          unplacedApprovals=h('section',{class:'approval-history-unplaced',role:'region',
            'aria-label':'Approvals outside loaded history'},approvalHistoryNotice);
        }
        if(!unplacedApprovals.isConnected)messages.append(unplacedApprovals);
        if(card.parentNode!==unplacedApprovals)unplacedApprovals.append(card);
        showApprovalHistory();
        if(approvalTargetHistoryReady)void recoverApprovalHistory();
      }
      showApprovalHistory();
    };
    const renderApprovalCard=(item,status)=>{
      const key=approvalKey(item);
      let card=approvalCards.get(key);
      if(!card){
        card=h('section',{class:'card approval approval-card','data-approval-id':item.id,
          'data-history-run':item.run_id,'data-history-session':session.id,tabindex:'-1',
          'aria-labelledby':`approval-title-${item.id}`});
        approvalCards.set(key,card);
      }
      let actionState=approvalActionStates.get(key);
      const decisionKey=approvalDecisionKey(owner,session.id,item),
        retainedDecision=approvalDecisionStates.get(decisionKey);
      if(actionState?.retentionBlocked && hasApprovalDecisionCapacity(decisionKey)){
        actionState.retentionBlocked=false;actionState.error='';
      }
      if(!actionState && retainedDecision?.owner===owner && retainedDecision.canonicalSessionId===session.id
          && sameApprovalIdentity(retainedDecision.identity,item))actionState=retainedDecision.state;
      if(!actionState){actionState={pending:false,decisionStarted:false,uncertain:false,error:''};approvalActionStates.set(key,actionState);}
      else approvalActionStates.set(key,actionState);
      let view=approvalCardViews.get(key);
      if(!view || view.item!==item){
        if(actionState.pending && actionState.decisionStarted && view && !sameApprovalIdentity(view.item,item))
          actionState={pending:false,decisionStarted:false,uncertain:true,
            error:'Approval identity changed while a decision was in progress. Check its current status before deciding again.'};
        else if((!actionState.pending || !actionState.decisionStarted) && !actionState.uncertain
            && !actionState.needsFreshAuthority && retainedDecision?.status!=='rejected')
          actionState={pending:false,decisionStarted:false,uncertain:false,error:''};
        approvalActionStates.set(key,actionState);
        const heading=h('h3',{id:`approval-title-${item.id}`});
        const commandText=typeof item.command==='string'?item.command:typeof item.action==='string'?item.action:'';
        const command=h('pre',{class:'review-payload',role:'region',tabindex:'0','aria-label':'Approval action details'},commandText);command.hidden=!commandText;
        const words=approvalWords(item);
        const title=h('p',{class:'approval-title'},typeof item.title==='string' && item.title.trim() || (commandText?words.title:''));title.hidden=!title.textContent.trim();
        const why=h('p',{class:'approval-why'},commandText?words.why:'');why.hidden=!why.textContent;
        const ended=h('div',{class:'approval-ended',hidden:true}),askAgain=()=>button('Ask again',()=>{
          if(!current())return;const box=content.querySelector('.composer textarea');if(!box)return;
          box.value=askedAgain(box.value);
          box.dispatchEvent(new win.Event('input',{bubbles:true}));box.focus();
        },'secondary');
        if(reader?.key===key && reader.command!==commandText)reader.close();
        const targetText=typeof item.target==='string'?item.target:'';
        const target=h('p',{},targetText?['Target: ',targetText]:[]);target.hidden=!targetText;
        const error=h('p',{class:'inline-error',role:'alert'});
        const itemError=h('p',{class:'caption'},typeof item.error==='string'?item.error:'');
        itemError.hidden=typeof item.error!=='string' || !item.error;
        const expires=h('p',{class:'approval-expires'},Number.isFinite(item.expires_at) && status==='pending'?countdown(item):null);
        const detailsUnavailable=h('p',{class:'caption'},'No decision was sent. Review this action in the native client.');
        detailsUnavailable.hidden=item.details_unavailable!==true;
        const decisions=h('div',{class:'actions'});
        const canDecide=status==='pending' && !approvalExpired(item) && item.executable===true && Array.isArray(item.choices)
          && item.choices.includes('once') && item.choices.includes('deny');
        const decide=async choice=>{
          const sameApproval=()=>current() && owner===state.user?.id && state.session?.id===session.id
            && approvalCards.get(key)===card && card.isConnected && approvalPending.get(key)===item
            && approvalItems.get(key)===item && approvalActionStates.get(key)===actionState;
          const sameCurrentApproval=()=>current() && owner===state.user?.id && state.session?.id===session.id
            && approvalCards.get(key)===card && card.isConnected
            && sameApprovalIdentity(item,approvalItems.get(key))
            && approvalActionStates.get(key)===actionState;
          const sameUnsubmittedApproval=()=>current() && owner===state.user?.id && state.session?.id===session.id
            && approvalCards.get(key)===card && card.isConnected
            && approvalActionStates.get(key)===actionState
            && !decisionStarted && !actionState.decisionStarted;
          const sameDispatchedApproval=record=>approvalDecisionStates.get(record.key)===record
            && record.owner===owner && record.canonicalSessionId===session.id
            && sameApprovalIdentity(record.identity,item) && record.state===actionState && record.dispatched;
          if(!sameApproval() || actionState.pending || actionState.uncertain)return;
          if(approvalExpired(item)){expireApproval(key,item,card);return;}
          if(actionState.needsFreshAuthority)return;
          let decisionRecord=approvalDecisionStates.get(decisionKey);
          if(decisionRecord?.dispatched || decisionRecord?.needsFreshAuthority)return;
          if(!decisionRecord || decisionRecord.state!==actionState){
            const identity=approvalDecisionIdentity(owner,session.id,item);
            decisionRecord={...identity,identity,key:decisionKey,state:actionState,
              dispatched:false,needsFreshAuthority:false};
            if(!retainApprovalDecision(decisionKey,decisionRecord)){
              actionState.retentionBlocked=true;
              actionState.error='Too many unresolved approval decisions are active. Resolve one before deciding again.';
              renderApprovals();return;
            }
          }
          const hadFocus=card.contains(doc.activeElement);
          actionState.pending=true;actionState.error='';actionState.retentionBlocked=false;
          decisionRecord.status='verifying';renderApprovals();
          if(hadFocus && (!card.contains(doc.activeElement) || doc.activeElement?.disabled))card.focus({preventScroll:true});
          let decisionStarted=false,decisionAuthGeneration=null,decisionRouteVersion=null;
          try{
            await ceremony('verify');
            if(!sameApproval()){
              if(sameUnsubmittedApproval()){
                actionState.pending=false;actionState.error='';renderApprovals();
              }
              return;
            }
            if(approvalExpired(item)){expireApproval(key,item,card);return;}
            decisionStarted=true;actionState.decisionStarted=true;actionState.dispatched=true;
            decisionRecord.dispatched=true;
            decisionAuthGeneration=authGeneration;decisionRouteVersion=routeVersion;
            await api.request(`/approvals/${encodeURIComponent(item.id)}/decision`,
              {method:'POST',body:{decision:choice}});
            if(!sameDispatchedApproval(decisionRecord))return;
            actionState.pending=false;actionState.decisionStarted=false;actionState.dispatched=false;
            actionState.uncertain=false;actionState.needsFreshAuthority=false;actionState.error='';
            decisionRecord.dispatched=false;decisionRecord.needsFreshAuthority=false;
            decisionRecord.status='resolved';
            const resolved={...item,status:'resolved',executable:false,choices:[]};
            rememberHandledApproval(key,resolved,'resolved');
            approvalDispatchedResult(decisionRecord,'resolved');
          }catch(error){
            if(decisionStarted ? !sameDispatchedApproval(decisionRecord) : !sameUnsubmittedApproval())return;
            if(!decisionStarted){
              actionState.pending=false;actionState.error=errorMessage(error);
              if(error.status===401){expiredSession();return;}
              renderApprovals();return;
            }
            if(error.status===403){
              actionState.pending=false;actionState.decisionStarted=false;actionState.dispatched=false;
              actionState.needsFreshAuthority=true;
              actionState.error='Passkey verification expired. Verify again before deciding.';
            }else if(decisionStarted && [404,409].includes(error.status)){
              actionState.pending=false;actionState.decisionStarted=false;actionState.dispatched=false;
              actionState.needsFreshAuthority=true;
              actionState.error='This approval changed or is no longer pending. Review its current state before deciding.';
            }else{
              actionState.pending=false;actionState.decisionStarted=false;actionState.error=errorMessage(error);
            }
            if(decisionStarted && [403,404,409].includes(error.status)){
              decisionRecord.dispatched=false;decisionRecord.needsFreshAuthority=true;
              decisionRecord.status='rejected';
              decisionRecord.retryAuthorityRevision=++approvalDecisionAuthorityRevision;
              approvalDispatchedResult(decisionRecord,'rejected',actionState.error);
            }else if(decisionStarted){
              actionState.uncertain=true;
              actionState.dispatched=true;decisionRecord.dispatched=true;
              const unresolved={...(approvalItems.get(key) || item),status:'unknown',executable:false,choices:[]};
              decisionRecord.status='unknown';
              rememberHandledApproval(key,unresolved,'unknown');
              approvalDispatchedResult(decisionRecord,'unknown');
            }
            if(error.status===401){
              if(decisionAuthGeneration===authGeneration && state.user?.id===owner
                  && routeVersion===decisionRouteVersion)expiredSession();
              return;
            }
            if(!decisionStarted && sameCurrentApproval())renderApprovals();
          }
        };
        let approve=null,deny=null;
        if(canDecide){
          approve=approveControl(command,commandText,()=>void decide('once'),()=>openReader({key,item,command:commandText,
            approve:()=>void approvalCardViews.get(key)?.decide('once'),deny:()=>void approvalCardViews.get(key)?.decide('deny')}));
          deny=button('Deny',()=>void decide('deny'),'secondary');
          decisions.append(approve,deny);
        }else fitCommand(command,commandText);
        view={item,heading,title,command,target,error,itemError,expires,detailsUnavailable,decisions,approve,deny,canDecide,decide,ended,askAgain};
        dropCommand(approvalCardViews.get(key)?.command);approvalCardViews.set(key,view);
        card.replaceChildren(heading,expires,title,why,command,target,error,itemError,detailsUnavailable,ended,decisions);
      }
      const labels={pending:'Approval required',expired:'Expired',resolved:'Resolved',
        resolved_external:'No longer pending',cancelled:'Cancelled',unknown:'Decision status unknown',
        sending:'Decision pending',unavailable:'Approval unavailable',details_unavailable:'Approval details unavailable'};
      const effectiveStatus=actionState.pending?'sending':actionState.uncertain?'unknown'
        :actionState.needsFreshAuthority && ['pending','sending'].includes(status)?'details_unavailable'
        :status==='pending' && approvalExpired(item)?'expired':status;
      view.heading.textContent=labels[effectiveStatus] || 'Approval unavailable';card.dataset.needed=String(effectiveStatus==='pending');
      view.error.textContent=actionState.error;view.error.hidden=!actionState.error;
      view.itemError.hidden=typeof item.error!=='string' || !item.error;
      view.expires.hidden=!Number.isFinite(item.expires_at) || effectiveStatus!=='pending';
      if(view.expires.hidden)view.expires.replaceChildren();
      else if(!view.expires.childNodes.length)view.expires.append(countdown(item));
      const ran=effectiveStatus!=='expired' || !view.command.textContent;
      if(ran)view.ended.replaceChildren();
      else{
        if(!view.ended.childNodes.length)view.ended.append(h('p',{}),view.askAgain());
        const words=locallyExpiredApproval(key)?'The time limit has passed.':'Hermes did not run the command.',line=view.ended.firstChild;
        if(line.textContent!==words)line.textContent=words;
      }
      view.ended.hidden=ran;
      if(reader?.key===key && effectiveStatus!=='pending')reader.close();
      view.detailsUnavailable.hidden=item.details_unavailable!==true && effectiveStatus!=='details_unavailable';
      view.detailsUnavailable.textContent=actionState.needsFreshAuthority
        ?'Approval status needs to be checked again. No decision is in flight.'
        :'No decision was sent. Review this action in the native client.';
      const canDecide=view.canDecide && !approvalExpired(item) && !actionState.needsFreshAuthority
        && !actionState.retentionBlocked
        && (effectiveStatus==='pending' || actionState.pending) && !actionState.uncertain;
      view.decisions.hidden=!canDecide;
      for(const control of [view.approve,view.deny])if(control)
        control.disabled=actionState.pending || actionState.uncertain || actionState.needsFreshAuthority;
      if(!canDecide && !actionState.pending && !actionState.needsFreshAuthority
          && !actionState.retentionBlocked
          && view.decisions.childNodes.length)view.decisions.replaceChildren();
      const focused=card.contains(doc.activeElement)?doc.activeElement:null;
      placeApprovalCard(card,item);
      if(status==='pending')scheduleApprovalExpiry(key,item,card);
      else clearApprovalExpiry(key);
      if(focused?.isConnected && doc.activeElement!==focused)focused.focus({preventScroll:true});
      if(notificationTarget?.kind==='approval' && item.id===notificationTarget.approval_id){
        clearApprovalTargetTimer();
        removeApprovalTargetPlaceholder();
        if(content.contains(messages))focusApprovalTarget();
      }
      return card;
    };
    renderApprovals=onlyKey=>{
      const count=approvalPending.size;
      const summary=count?`${count} approval${count===1?' requires':'s require'} your review.`
        :genericApproval?'An approval needs your review. Open this chat to check its current state.':'';
      approvalNotice.hidden=!count && !genericApproval && !approvalListIncomplete;
      // The card says it. The words stay for screen readers, which hear about a new request here.
      approvalNotice.classList.toggle('sr-only',count>0 && !approvalListIncomplete);
      approvalNotice.textContent=approvalListIncomplete
        ?`${summary ? `${summary} ` : ''}More than 1,000 approvals are waiting in this chat; some are not shown.`
        :summary;
      if(onlyKey!==undefined){
        const item=approvalItems.get(onlyKey);
        if(item && (item.session_id===session.id || item.run_id===currentApprovalRun
            || retainedApprovalDecision(item)))
          renderApprovalCard(item,approvalPending.has(onlyKey)?'pending':approvalFinals.get(onlyKey) || 'unavailable');
        return;
      }
      for(const [key,item] of approvalItems){
        if(item.session_id!==session.id && item.run_id!==currentApprovalRun
            && !retainedApprovalDecision(item))continue;
        renderApprovalCard(item,approvalPending.has(key)?'pending':approvalFinals.get(key) || 'unavailable');
      }
    };
    const refreshTransitionalApprovalDetails=async()=>{
      const eligible=[...approvalItems].filter(([key,item])=>{
        const actionState=approvalActionStates.get(key);
        const status=actionState?.uncertain?'unknown'
          :actionState?.decisionStarted || actionState?.dispatched?'sending'
            :approvalFinals.get(key) || item.status;
        return item.id && (actionState?.needsFreshAuthority || ['sending','unknown','expired'].includes(status))
          && (item.session_id===session.id || item.run_id===currentApprovalRun
            || retainedApprovalDecision(item));
      });
      const start=eligible.length?approvalDetailBatchOffset%eligible.length:0;
      const targets=eligible.slice(start,start+10);
      if(targets.length<Math.min(10,eligible.length))targets.push(...eligible.slice(0,Math.min(10,eligible.length)-targets.length));
      if(eligible.length)approvalDetailBatchOffset=(start+targets.length)%eligible.length;
      await Promise.all(targets.map(async([key,item])=>{
        const read=readApprovalDetail(item.id,item.run_id);
        try{
          let detail;
          try{detail=await read.pending;}
          catch(error){
            const actionState=approvalActionStates.get(key),
              decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item));
            if(error.status!==404 || !read.valid() || !current() || owner!==state.user?.id
                || state.session?.id!==session.id || approvalItems.get(key)!==item
                || !freshRejectedApprovalAuthority(decision,actionState,item,read.authorityRevision))throw error;
            detail={...item,status:'unavailable',executable:false,choices:[],details_unavailable:false,error:''};
          }
          if(!read.valid())return;
          if(!current() || owner!==state.user?.id || state.session?.id!==session.id
              || approvalItems.get(key)!==item || !detail || !sameApprovalIdentity(item,detail)
              || typeof detail.status!=='string')return;
          const actionState=approvalActionStates.get(key),
            currentStatus=actionState?.uncertain?'unknown':approvalFinals.get(key) || item.status,
            decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item)),
            freshRejectedAuthority=freshRejectedApprovalAuthority(decision,actionState,detail,read.authorityRevision);
          if(detail.status==='pending' && freshRejectedAuthority){
            decision.needsFreshAuthority=false;actionState.needsFreshAuthority=false;
            approvalItems.set(key,detail);approvalPending.set(key,detail);approvalFinals.delete(key);
            renderApprovals();return;
          }
          if(!acceptsApprovalDetail(decision,actionState,detail,read.authorityRevision))return;
          let status=freshRejectedAuthority && ['unavailable','details_unavailable'].includes(detail.status)?detail.status
            :actionState?.uncertain && !finalApprovalStatuses.has(detail.status)
            ?'unknown':preferredApprovalStatus(detail.status,currentStatus,locallyExpiredApproval(key));
          if(status===currentStatus && !finalApprovalStatuses.has(detail.status))return;
          const next={...(status===detail.status?detail:item),status,executable:false,choices:[]};
          approvalItems.set(key,next);approvalPending.delete(key);
          if(status!=='details_unavailable')rememberHandledApproval(key,next,status);
          approvalFinals.set(key,status);clearApprovalExpiry(key);
          if(detail.status==='unavailable' && freshRejectedAuthority)decision.rejectedUnavailable=true;
          if(finalApprovalStatuses.has(detail.status) || detail.status==='unavailable')
            settleApprovalDecision(owner,session.id,item,status);
          else if(status==='unknown')markApprovalDecisionUncertain(owner,session.id,item);
          if(finalApprovalStatuses.has(detail.status) && actionState){
            actionState.pending=false;actionState.decisionStarted=false;actionState.uncertain=false;actionState.error='';
          }
          renderApprovals();
        }catch(error){if(read.valid() && current() && error.status===401)expiredSession();}
      }));
    };
    const refreshMissingApprovalDetails=async(listedKeys,revision,listRevision)=>{
      if(missingApprovalDetailsRefreshing)return;
      const decisionAuthorityRevision=approvalDecisionAuthorityRevision;
      const eligible=[...approvalItems].filter(([key,item])=>{
        const actionState=approvalActionStates.get(key);
        return item.id && !listedKeys.has(key) && !handledApprovals.has(key)
          && (approvalPending.has(key) || approvalFinals.get(key)==='details_unavailable')
          && (item.session_id===session.id || item.run_id===currentApprovalRun
            || retainedApprovalDecision(item))
          && !actionState?.decisionStarted && !actionState?.uncertain && !actionState?.needsFreshAuthority;
      });
      if(!eligible.length)return;
      const start=missingApprovalDetailOffset%eligible.length,
        count=Math.min(10,eligible.length),
        targets=Array.from({length:count},(_,index)=>eligible[(start+index)%eligible.length]);
      missingApprovalDetailOffset=(start+count)%eligible.length;
      missingApprovalDetailsRefreshing=true;
      try{
        await Promise.all(targets.map(async([key,item])=>{
          const actionState=approvalActionStates.get(key),wasPending=!!actionState?.pending;
          const sameRead=()=>current() && owner===state.user?.id && state.session?.id===session.id
            && revision===approvalRevision && listRevision===approvalListRevision
            && approvalItems.get(key)===item && !handledApprovals.has(key)
            && approvalActionStates.get(key)===actionState
            && !!actionState?.pending===wasPending && !actionState?.decisionStarted && !actionState?.uncertain;
          const read=readApprovalDetail(item.id,item.run_id);
          let detail;
          try{detail=await read.pending;}
          catch(error){
           if(!read.valid() || !sameRead())return;
           if(error.status===401){expiredSession();return;}
           if(error.status!==404)return;
           if(actionState?.needsFreshAuthority)return;
           detail={...item,status:'unavailable'};
          }
          if(!read.valid() || !sameRead() || !detail || !sameApprovalIdentity(item,detail)
              || !['pending','details_unavailable','sending','unknown','unavailable',...finalApprovalStatuses].includes(detail.status))return;
          const status=detail.status==='pending' && approvalExpired(detail)?'expired':detail.status,
            live=status==='pending' || status==='details_unavailable',
            next=live?detail:{...detail,status,executable:false,choices:[],details_unavailable:false,
              error:approvalDetailsUnavailable(detail) || approvalDetailsUnavailable(item)?'':detail.error};
          const decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item));
          if(status==='unavailable' && decision
              && (decision.dispatched || decision.needsFreshAuthority || actionState?.uncertain)){
            if(!freshRejectedApprovalAuthority(decision,actionState,detail,
                Math.min(decisionAuthorityRevision,read.authorityRevision)))return;
            decision.rejectedUnavailable=true;
            settleApprovalDecision(owner,session.id,item,status);
          }
          if(live && actionState?.pending)return;
          let authorityChanged=false;
          if(status==='pending' && actionState?.needsFreshAuthority){
            const decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item));
            if(decision?.needsFreshAuthority
                && decision.retryAuthorityRevision<=Math.min(decisionAuthorityRevision,read.authorityRevision)
                && decision.owner===owner && decision.canonicalSessionId===session.id
                && sameApprovalIdentity(decision.identity,detail)){
              decision.needsFreshAuthority=false;actionState.needsFreshAuthority=false;
              authorityChanged=true;
            }
          }
          if(sameApprovalData(item,next)){
            if(authorityChanged)renderApprovals();
            return;
          }
          if(actionState?.pending){actionState.pending=false;actionState.error='';}
          approvalItems.set(key,next);
          if(status==='pending'){
            approvalPending.set(key,next);approvalFinals.delete(key);
          }else{
            approvalPending.delete(key);approvalFinals.set(key,status);clearApprovalExpiry(key);
            if(!live)rememberHandledApproval(key,next,status,status==='expired' && detail.status==='pending');
          }
          renderApprovals();
        }));
      }finally{missingApprovalDetailsRefreshing=false;}
    };
    const reconcileApprovals=async()=>{
      const decisionAuthorityRevision=approvalDecisionAuthorityRevision;
      const revision=++approvalRevision;
      void refreshTransitionalApprovalDetails();
      try{
        const data=await api.request('/approvals',{query:{session_id:session.id}});
        if(!current() || revision!==approvalRevision || !Array.isArray(data?.items)
            || !data.items.every(item=>item && ['id','run_id'].every(field=>
              typeof item[field]==='string' && item[field])))return;
        approvalListRevision++;
        approvalListIncomplete=data.complete===false;
        const items=data.items.filter(item=>{
          const key=approvalKey(item),actionState=approvalActionStates.get(key);
          const upgradesPlaceholder=approvalFinals.get(key)==='details_unavailable'
            && item.status==='pending' && sameApprovalIdentity(approvalItems.get(key),item)
            && !actionState?.pending && !actionState?.uncertain;
          return (item.run_id===currentApprovalRun || item.session_id===session.id)
            && !handledApprovals.has(key) && (!approvalFinals.has(key) || upgradesPlaceholder);
        });
        const activeItems=[];
        for(const item of items){
          if(approvalDetailsUnavailable(item)){
            const key=approvalKey(item);
            approvalItems.set(key,item);approvalPending.delete(key);approvalFinals.set(key,'details_unavailable');
            continue;
          }
          if(item.status==='pending'){
            const decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item));
            if(decision?.needsFreshAuthority && decision.owner===owner
                && decision.canonicalSessionId===session.id
                && sameApprovalIdentity(decision.identity,item)
                && decision.retryAuthorityRevision<=decisionAuthorityRevision){
              decision.needsFreshAuthority=false;
            }
          }
          if(!approvalExpired(item)){activeItems.push(item);continue;}
          const key=approvalKey(item),actionState=approvalActionStates.get(key);
          if(actionState?.decisionStarted || actionState?.uncertain){
            activeItems.push(approvalPending.get(key) || item);
            continue;
          }
          const finalStatus=finalApprovalStatuses.has(item.status)?item.status:'expired',
            finalItem={...item,status:finalStatus,executable:false,choices:[]};
          approvalItems.set(key,finalItem);approvalFinals.set(key,finalStatus);
          rememberHandledApproval(key,finalItem,finalStatus,!finalApprovalStatuses.has(item.status));clearApprovalExpiry(key);
        }
        const next=new Map(activeItems.map(item=>{
          const key=approvalKey(item),previous=approvalPending.get(key) || approvalItems.get(key);
          const unchanged=sameApprovalData(previous,item);
          const actionState=approvalActionStates.get(key),
            decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item)),
            preservesRejected=actionState?.needsFreshAuthority && decision?.state===actionState
              && sameApprovalIdentity(decision.identity,item);
          const sameIdentity=sameApprovalIdentity(previous,item);
          if(previous && !unchanged && !(sameIdentity && actionState?.pending && actionState.decisionStarted)
              && !actionState?.uncertain && !preservesRejected)
            approvalActionStates.set(key,{pending:false,decisionStarted:false,uncertain:false,error:''});
          return [key,unchanged?previous:item];
        }));
        for(const item of activeItems){
         const decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item));
         if(decision && !decision.needsFreshAuthority
             && sameApprovalIdentity(decision.identity,item))decision.state.needsFreshAuthority=false;
        }
        const listedKeys=new Set(data.items.map(approvalKey));
        for(const [key,item] of approvalPending)if(!next.has(key) && !listedKeys.has(key)
            && !approvalFinals.has(key) && !handledApprovals.has(key))next.set(key,item);
        approvalPending=next;
        for(const [key,item] of next){approvalItems.set(key,item);approvalFinals.delete(key);}
        genericApproval=false;renderApprovals();
        void refreshMissingApprovalDetails(listedKeys,revision,approvalListRevision);
        if(next.size)connection.run('waiting_for_approval');
      }catch(error){if(current() && error.status===401)expiredSession();}
    };
    approvalState={
      reconcile:reconcileApprovals,
      run(id,runSessionId){currentApprovalRun=id;currentApprovalRunSession=runSessionId || session.id;renderApprovals();},
      decision(record,status,error){
        if(!current() || !record || record.owner!==owner || record.canonicalSessionId!==session.id
            || approvalDecisionStates.get(record.key)!==record)return false;
        const key=approvalKey(record.identity),existing=approvalItems.get(key);
        if(!existing || !sameApprovalIdentity(existing,record.identity))return false;
        const actionState=record.state;
        approvalActionStates.set(key,actionState);
        if(status==='resolved'){
          const finalItem={...existing,status:'resolved',executable:false,choices:[]};
          approvalRevision++;approvalPending.delete(key);approvalItems.set(key,finalItem);
          approvalFinals.set(key,'resolved');clearApprovalExpiry(key);
        }else if(status==='unknown'){
          const unresolved={...existing,status:'unknown',executable:false,choices:[]};
          approvalRevision++;approvalItems.set(key,unresolved);approvalPending.delete(key);
          approvalFinals.set(key,'unknown');
        }else{
          actionState.pending=false;actionState.decisionStarted=false;actionState.dispatched=false;
          actionState.uncertain=false;actionState.needsFreshAuthority=true;actionState.error=error || '';
          approvalRevision++;renderApprovals();void reconcileApprovals();return true;
        }
        renderApprovals();return true;
      },
      event(item,runId,runSessionId){
        const sourceSessionId=runSessionId || currentApprovalRunSession;
        if(typeof runId!=='string' || !runId || typeof sourceSessionId!=='string' || !sourceSessionId
            || (Object.hasOwn(item,'run_id') && item.run_id!==runId)
            || (item.run_session_id!=null && item.run_session_id!==sourceSessionId)
            || (item.session_id!=null && item.session_id!==sourceSessionId))return false;
        let value={...item,run_id:runId,
          run_session_id:item.run_session_id || item.session_id || sourceSessionId,session_id:session.id},
          key=approvalKey(value);
        const priorStatus=approvalFinals.get(key);
        if(version!==routeVersion || handledApprovals.has(key)
            || (approvalFinals.has(key) && !(priorStatus==='details_unavailable' && item.status==='pending')))return false;
        if(priorStatus==='details_unavailable')approvalFinals.delete(key);
        const previous=approvalItems.get(key);
        if(sameApprovalData(previous,value))value=previous;
        approvalRevision++;
        if(value.id || value.request_id){
          approvalItems.set(key,value);
          if(approvalDetailsUnavailable(value)){
            approvalPending.delete(key);approvalFinals.set(key,'details_unavailable');
          }else{approvalPending.set(key,value);approvalFinals.delete(key);}
        }
        else genericApproval=true;
        renderApprovals();return true;
      },
      finish(runId,status){
        if(status==='unknown'){
          invalidateApprovalDetails(runId);
          approvalRevision++;
          for(const [key,item] of approvalItems)if(item.run_id===runId
              && (approvalPending.has(key) || approvalFinals.get(key)==='details_unavailable')){
            const decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item)),
              actionState=decision?.state || approvalActionStates.get(key);
            if(decision?.dispatched || actionState?.dispatched || actionState?.uncertain)continue;
            if(actionState){actionState.pending=false;actionState.decisionStarted=false;}
            if(decision && !decision.needsFreshAuthority)approvalDecisionStates.delete(decision.key);
            const unavailable={...item,status:'details_unavailable',expires_at:null,executable:false,
              choices:[],details_unavailable:true,error:'Approval details are temporarily unavailable.'};
            approvalPending.delete(key);approvalItems.set(key,unavailable);
            approvalFinals.set(key,'details_unavailable');
          }
          renderApprovals();return;
        }
        approvalRevision++;
        for(const [key,item] of approvalItems)if(item.run_id===runId
            && (approvalPending.has(key) || approvalFinals.get(key)==='details_unavailable')){
          const actionState=approvalActionStates.get(key),
            finalStatus=actionState?.decisionStarted?'sending':actionState?.uncertain?'unknown':'unavailable';
          const finalItem={...item,status:finalStatus,executable:false,choices:[],
            ...(approvalDetailsUnavailable(item)?{details_unavailable:false,error:''}:{})};
          rememberHandledApproval(key,finalItem,finalStatus);
          approvalPending.delete(key);approvalItems.set(key,finalItem);approvalFinals.set(key,finalStatus);
          if(actionState?.pending && !actionState.decisionStarted && !actionState.uncertain){
            actionState.pending=false;
            const decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item));
            if(decision && !decision.dispatched && !decision.needsFreshAuthority)
              approvalDecisionStates.delete(decision.key);
          }
        }
        genericApproval=false;renderApprovals();
      }
    };
    const observeApprovalTargetReader=()=>{
      if(approvalTargetFocusInProgress || approvalHistoryReader || approvalTargetReaderMoved
          || !approvalTargetReaderBaseline)return;
      if(doc.activeElement!==approvalTargetReaderBaseline.focus
          || messages.scrollTop!==approvalTargetReaderBaseline.top)approvalTargetReaderMoved=true;
    };
    doc.addEventListener('focusin',observeApprovalTargetReader);
    messages.addEventListener('scroll',observeApprovalTargetReader,{passive:true});
    const removeApprovalTargetPlaceholder=()=>{
      if(!approvalTargetPlaceholder)return;
      observeApprovalTargetReader();
      approvalTargetPlaceholder.remove();approvalTargetPlaceholder=null;
    };
    const focusApprovalTarget=()=>{
      if(!current())return;
      const card=[...approvalCards.values()].find(node=>node.dataset.approvalId===notificationTarget?.approval_id);
      if(card){
        if(approvalTargetFocusedCard)return;
        approvalTargetFocusedCard=true;
        if(approvalTargetReaderMoved)return;
        approvalTargetFocusInProgress=true;
        try{
          card.scrollIntoView?.({block:'center'});card.focus();
          approvalTargetReaderBaseline={focus:card,top:messages.scrollTop};
        }finally{approvalTargetFocusInProgress=false;}
      }else if(approvalTargetPlaceholder && !approvalTargetPlaceholderFocused){
        approvalTargetPlaceholderFocused=true;
        approvalTargetFocusInProgress=true;
        try{
          approvalTargetPlaceholder.scrollIntoView?.({block:'center'});approvalTargetPlaceholder.focus();
          approvalTargetReaderBaseline={focus:approvalTargetPlaceholder,top:messages.scrollTop};
        }finally{approvalTargetFocusInProgress=false;}
      }
    };
    const restoreApprovalTargetHistory=async item=>{
      const key=approvalKey(item),sameTarget=()=>current()
        && sameApprovalIdentity(approvalItems.get(key),item);
      if(!sameTarget())return;
      approvalTargetHistoryReady=true;
      await recoverApprovalHistory();
      if(!sameTarget())return;
      renderApprovals();focusApprovalTarget();
    };
    const resolveApprovalTarget=async target=>{
      const targetReadGeneration=++approvalTargetReadGeneration,
        currentTargetRead=()=>current() && approvalTargetReadGeneration===targetReadGeneration;
      const matches=item=>item?.id===target.approval_id && item.run_id===target.run_id
        && item.request_id===target.request_id && item.session_id===session.id
        && item.run_session_id===target.run_session_id && typeof item.status==='string';
      const retryTarget=(heading='Approval status changed',
        message='The approval changed while its status was loading. Check its current state again.')=>{
        if(!approvalTargetPlaceholder)return;
        approvalTargetPlaceholder.setAttribute('role','region');
        approvalTargetPlaceholder.setAttribute('aria-label','Approval status');
        approvalTargetPlaceholder.replaceChildren(h('h3',{},heading),h('p',{},message),
          button('Retry status',event=>{
            if(!current() || !event.currentTarget.isConnected || !approvalTargetPlaceholder?.isConnected)return;
            approvalTargetFocusedCard=false;approvalTargetReaderMoved=false;approvalTargetReaderBaseline=null;
            approvalTargetPlaceholderFocused=false;
            approvalTargetPlaceholder.setAttribute('role','status');
            approvalTargetPlaceholder.removeAttribute('aria-label');
            approvalTargetPlaceholder.replaceChildren(h('h3',{},'Checking approval status'),
              h('p',{},'This chat is ready. Approval details are loading.'));
            scheduleApprovalTargetTimer();
            focusApprovalTarget();
            void resolveApprovalTarget(target);
          },'secondary'));
        focusApprovalTarget();
      };
      let detailRead=null;
      const acceptsTargetDetail=item=>{
        const key=approvalKey(item);
        return acceptsApprovalDetail(approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item)),
          approvalActionStates.get(key),item,detailRead?.authorityRevision ?? -Infinity);
      };
      const preserveTargetDecision=async item=>{
        removeApprovalTargetPlaceholder();
        renderApprovals();focusApprovalTarget();
        await restoreApprovalTargetHistory(approvalItems.get(approvalKey(item)) || item);
      };
      try{
        let item=[...approvalItems.values()].find(matches),detailRevision=null,detailListRevision=null;
        if(!item){
          detailRevision=approvalRevision;
          detailListRevision=approvalListRevision;
          detailRead=readApprovalDetail(target.approval_id,target.run_id);
          item=await detailRead.pending;
          if(!currentTargetRead())return;
          if(!detailRead.valid()){
            retryTarget('Approval status check interrupted',
              'This chat is ready. Approval status could not be confirmed.');
            return;
          }
        }
        if(!currentTargetRead())return;
        if(matches(item)){
          const key=approvalKey(item);
          if(!acceptsTargetDetail(item)){await preserveTargetDecision(item);return;}
          let existing=approvalItems.get(key);
          if(handledApprovals.has(key)){
            const retained=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item));
            if((retained?.dispatched || retained?.needsFreshAuthority)
                && !finalApprovalStatuses.has(item.status)
                && !freshRejectedApprovalAuthority(retained,approvalActionStates.get(key),item,
                  detailRead?.authorityRevision ?? -Infinity)){
              removeApprovalTargetPlaceholder();
              renderApprovals();focusApprovalTarget();
              await restoreApprovalTargetHistory(existing || item);return;
            }
            const cached=handledApprovalDetails.get(key);
            const cachedItem=cached && sameApprovalIdentity(cached,item)?cached:null;
            const finalStatus=finalApprovalStatuses.has(item.status)?item.status
              :cachedItem?.status==='unavailable'?'unavailable'
                :preferredApprovalStatus(item.status,cachedItem?.status,locallyExpiredApproval(key));
            const finalItem={...(finalStatus===item.status?item:cachedItem || item),status:finalStatus,executable:false,choices:[]};
            const actionState=approvalActionStates.get(key);
            if(finalApprovalStatuses.has(item.status) || finalStatus==='unavailable')
              settleApprovalDecision(owner,session.id,item,finalStatus);
            else if(finalStatus==='unknown')markApprovalDecisionUncertain(owner,session.id,item);
            if(finalApprovalStatuses.has(item.status) && actionState){
              actionState.pending=false;actionState.decisionStarted=false;actionState.uncertain=false;actionState.error='';
            }
            approvalItems.set(key,finalItem);approvalPending.delete(key);
            approvalFinals.set(key,finalStatus);
            rememberHandledApproval(key,finalItem,finalStatus,
              locallyExpiredApproval(key) && finalStatus==='expired' && !finalApprovalStatuses.has(item.status));
            clearApprovalExpiry(key);
            removeApprovalTargetPlaceholder();
            renderApprovals();focusApprovalTarget();
            await restoreApprovalTargetHistory(finalItem);return;
          }
          const listChanged=detailListRevision!==null && detailListRevision!==approvalListRevision;
          if(detailRevision!==null && (detailRevision!==approvalRevision || listChanged) && item.status==='pending'){
            const latest=approvalItems.get(key);
            if(approvalPending.has(key) && matches(latest))item=latest;
            else if(existing && matches(existing)){
              removeApprovalTargetPlaceholder();
              renderApprovals();focusApprovalTarget();
              await restoreApprovalTargetHistory(existing);return;
            }else if(listChanged){
              for(let recheck=0;recheck<2;recheck++){
                const revalidatedListRevision=approvalListRevision,revalidatedRevision=approvalRevision,
                  revalidatedItem=approvalItems.get(key),revalidatedPending=approvalPending.get(key),
                  revalidatedHandled=handledApprovals.has(key),revalidatedDetails=handledApprovalDetails.get(key);
                const latestRead=detailRead=readApprovalDetail(target.approval_id,target.run_id),
                  latestDetail=await latestRead.pending;
                if(!currentTargetRead() || !latestRead.valid())return;
                const actionState=approvalActionStates.get(key);
                if(revalidatedItem!==approvalItems.get(key) || revalidatedPending!==approvalPending.get(key)
                    || revalidatedHandled!==handledApprovals.has(key) || revalidatedDetails!==handledApprovalDetails.get(key)
                    || actionState?.pending || actionState?.decisionStarted || actionState?.uncertain){
                  renderApprovals();focusApprovalTarget();return;
                }
                if(revalidatedRevision!==approvalRevision || revalidatedListRevision!==approvalListRevision){
                  if(recheck===0)continue;
                  retryTarget();return;
                }
                if(!matches(latestDetail)){
                  if(approvalTargetPlaceholder){
                    approvalTargetPlaceholder.querySelector('h3').textContent='Approval unavailable';
                    approvalTargetPlaceholder.querySelector('p').textContent='This approval is no longer pending in this chat.';
                  }
                  clearApprovalTargetTimer();focusApprovalTarget();return;
                }
                item=latestDetail;detailRevision=approvalRevision;detailListRevision=approvalListRevision;
                break;
              }
            }else{
              approvalTargetPlaceholder?.querySelector('h3') && (approvalTargetPlaceholder.querySelector('h3').textContent='Approval unavailable');
              if(approvalTargetPlaceholder){
                approvalTargetPlaceholder.querySelector('p').textContent='This approval is no longer pending in this chat.';
                clearApprovalTargetTimer();
              }
              focusApprovalTarget();return;
            }
          }
          if(!acceptsTargetDetail(item)){await preserveTargetDecision(item);return;}
          existing=approvalItems.get(key);
          const actionState=approvalActionStates.get(key),
            freshFinal=finalApprovalStatuses.has(item.status),
            previousStatus=actionState?.uncertain?'unknown':approvalFinals.get(key) || existing?.status,
            nextStatus=actionState?.uncertain && !freshFinal?'unknown'
              :freshFinal?item.status
                :approvalFinals.get(key)==='unavailable' || existing?.status==='unavailable'
                  ?'unavailable':preferredApprovalStatus(item.status,previousStatus,locallyExpiredApproval(key));
          const unchanged=sameApprovalData(existing,item),statusOverridden=nextStatus!==item.status;
          if(statusOverridden)item={...(existing || item),status:nextStatus,executable:false,choices:[]};
          else if(unchanged)item=existing;
          if(freshFinal && actionState){
            actionState.pending=false;actionState.decisionStarted=false;actionState.uncertain=false;actionState.error='';
          }else if(!statusOverridden && !unchanged && !actionState?.uncertain
              && item.status!=='pending' && actionState && !actionState.decisionStarted){
            actionState.pending=false;actionState.decisionStarted=false;actionState.uncertain=false;actionState.error='';
          }else if(!statusOverridden && !unchanged && item.status==='pending'
              && !actionState?.pending && !actionState?.uncertain){
            approvalActionStates.set(key,{pending:false,decisionStarted:false,uncertain:false,error:''});
          }
          if(item.status==='unavailable'){
            const decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item));
            if(freshRejectedApprovalAuthority(decision,actionState,item,detailRead?.authorityRevision ?? -Infinity))
              decision.rejectedUnavailable=true;
          }
          if(freshFinal || item.status==='unavailable')
            settleApprovalDecision(owner,session.id,item,nextStatus);
          else if(nextStatus==='unknown')markApprovalDecisionUncertain(owner,session.id,item);
          approvalItems.set(key,item);
          if(item.status==='pending'){
            approvalPending.set(key,item);approvalFinals.delete(key);
          }else if(item.status==='details_unavailable'){
            approvalPending.delete(key);approvalFinals.set(key,'details_unavailable');
          }else{
            approvalPending.delete(key);
            rememberHandledApproval(key,item,item.status,
              locallyExpiredApproval(key) && item.status==='expired' && !freshFinal);
            approvalFinals.set(key,item.status);
          }
          removeApprovalTargetPlaceholder();
          renderApprovals();focusApprovalTarget();
          await restoreApprovalTargetHistory(item);
        }else{
          approvalTargetPlaceholder?.querySelector('h3') && (approvalTargetPlaceholder.querySelector('h3').textContent='Approval unavailable');
          if(approvalTargetPlaceholder){
            approvalTargetPlaceholder.querySelector('p').textContent='This approval is no longer pending in this chat.';
            clearApprovalTargetTimer();
          }
          focusApprovalTarget();
        }
      }catch(error){
        if(!currentTargetRead())return;
        if(error.status===401){expiredSession();return;}
        if(error.name==='AbortError' || (detailRead && !detailRead.valid())){
          retryTarget('Approval status check interrupted',
            'This chat is ready. Approval status could not be confirmed.');
          return;
        }
        const unavailable=[404,409,410].includes(error.status);
        if(unavailable){
          const key=approvalKey({...target,id:target.approval_id});
          const item=approvalPending.get(key),actionState=approvalActionStates.get(key);
          if(item && matches(item) && approvalItems.get(key)===item && !handledApprovals.has(key)
              && !finalApprovalStatuses.has(approvalFinals.get(key))
              && !actionState?.decisionStarted && !actionState?.uncertain
              && acceptsTargetDetail({...item,status:'unavailable'})){
            const finalItem={...item,status:'unavailable',executable:false,choices:[]};
            const decision=approvalDecisionStates.get(approvalDecisionKey(owner,session.id,item));
            if(freshRejectedApprovalAuthority(decision,actionState,item,detailRead?.authorityRevision ?? -Infinity))
              decision.rejectedUnavailable=true;
            settleApprovalDecision(owner,session.id,item,'unavailable');
            if(actionState)approvalActionStates.set(key,{pending:false,decisionStarted:false,uncertain:false,error:''});
            approvalRevision++;approvalPending.delete(key);approvalItems.set(key,finalItem);
            rememberHandledApproval(key,finalItem,'unavailable');
            approvalFinals.set(key,'unavailable');clearApprovalExpiry(key);renderApprovals();
          }
        }
        if(approvalTargetPlaceholder){
          if(unavailable){
            approvalTargetPlaceholder.querySelector('h3').textContent='Approval unavailable';
            approvalTargetPlaceholder.querySelector('p').textContent='This approval is no longer pending in this chat.';
          }else retryTarget('Approval status unavailable','This chat is ready. Approval status could not be confirmed.');
        }
        clearApprovalTargetTimer();
        focusApprovalTarget();
      }
    };
    win.addEventListener('focus',reconcileApprovals);
    stopExtras=()=>{
      approvalRevision++;win.removeEventListener('focus',reconcileApprovals);
      doc.removeEventListener('focusin',observeApprovalTargetReader);
      messages.removeEventListener('scroll',observeApprovalTargetReader);
      clearApprovalTargetTimer();
      for(const read of approvalDetailReads.values())read.cancel();
      approvalDetailReads.clear();
      for(const {timer} of approvalExpiryTimers.values())win.clearTimeout(timer);
      approvalExpiryTimers.clear();
    };
    void reconcileApprovals();
    if(notificationTarget?.kind==='approval'){
      const target=notificationTarget;
      approvalTargetPlaceholder=h('section',{class:'card approval approval-card notification-unavailable',
        role:'status',tabindex:'-1'},h('h3',{},'Checking approval status'),
        h('p',{},'This chat is ready. Approval details are loading.'));
      messages.append(approvalTargetPlaceholder);
      scheduleApprovalTargetTimer();
      void resolveApprovalTarget(target);
    }
    let pending=attempts.get(session.id);
    try {pending ||= JSON.parse(storage.get(key(`attempt:${session.id}`)));}catch{}
    if(pending && !Array.isArray(pending.attachment_ids) && pending.upload_pending!==true){
      pending={...pending,attachment_ids:[],legacy_text:true};
      attempts.set(session.id,pending);storage.set(key(`attempt:${session.id}`),JSON.stringify(pending));
    }
    const savedSend=(sendKey,items)=>items?.some(item=>item.role==='user' && item.kind!=='guidance' && item.idempotency_key===sendKey);
    // History has this message, so nothing of it is left to send.
    const forgetSend=sendKey=>{
      withdrawSent(sendKey);takePhotos(sends.get(sendKey)?.photos || []);endSend(sendKey);
      const attempt=attempts.get(session.id);if(attempt?.idempotency_key!==sendKey)return false;
      if(sameDraft(attempt)){setBox('');drafts.delete(session.id);storage.set(draftKey,null);}
      clearAttempt(session.id,sendKey);return true;
    };
    settleSavedSend=items=>{
      // Earlier uncertain messages count too. Only the newest one is in the journal.
      for(const sendKey of [...sentMessages.keys()])if(savedSend(sendKey,items) && forgetSend(sendKey))photoStatus.hidden=true;
    };
    if(pending)attempts.set(session.id,pending);
    for(const sendKey of new Set([...sendsOf(session.id).map(record=>record.attempt.idempotency_key),pending?.idempotency_key]))
      if(sendKey && (accepted?.idempotency_key===sendKey || savedSend(sendKey,result.items)))forgetSend(sendKey);
    pending=attempts.get(session.id);
    if(pending?.upload_pending===true && !Array.isArray(pending.attachment_ids)){
      const record=sends.get(pending.idempotency_key),raw=record?.raw ?? ownText(pending.input);
      // This marker proves that no run was dispatched. The files are still here unless the
      // page was loaded again. They come back as new entries, which the old upload cannot touch.
      const files=record?.photos.length && record.photos.every(photo=>photo.file)?record.photos.map(photo=>photo.file):[];
      selectedPhotos.push(...files.map(file=>attach(file)));
      endSend(pending.idempotency_key);clearAttempt(session.id,pending.idempotency_key);restoreText(raw);
      pending=null;
      photoStatus.hidden=false;
      photoStatus.textContent=files.length?'The message was not sent, because the chat was closed during the upload. Your text and attachments are ready to send again.'
        :'Attachments could not be restored. Your draft is retained; select them again before sending.';
    }
    // After a reload only the journal knows the message, and nobody waits for its answer.
    if(pending?.idempotency_key && pending.input && !sends.has(pending.idempotency_key)){
      const ids=Array.isArray(pending.attachment_ids) && pending.attachment_ids.length<=MAX_ATTACHMENTS?pending.attachment_ids:[];
      sends.set(pending.idempotency_key,{owner:state.user?.id,sessionId:session.id,attempt:pending,state:'uncertain',at:Date.now()/1000,
        raw:textarea.value.trim()===pending.input?textarea.value:ownText(pending.input),
        photos:ids.map(id=>{const file=pending.attached_files?.[id];return {...file,id,kind:file?'file':'photo'};}).filter(isStored).map(storedPhoto)});
    }
    for(const record of sendsOf(session.id)){
      for(const photo of record.photos){
        if(photo.metadata)photo.metadata.url=attachmentURL(session.id,photo.kind,photo.metadata.id);
        if(record.state==='returned' && photo.file && photo.kind==='photo')photo.previewUrl=previewOf(photo.file);
      }
      if(!['sending','accepted'].includes(record.state))selectedPhotos.push(...record.photos);
      if(record.state==='returned')sends.delete(record.attempt.idempotency_key);else showSent(record);
    }
    renderPhotoSelection();
    let draftRevision=0;
    textarea.addEventListener('input',()=>{if(version!==routeVersion)return;draftRevision++;draftOf.set(session.id,null);drafts.set(session.id,textarea.value);storage.set(draftKey,textarea.value);});
    // Capability gated steering never falls back to submitting a new turn.
    let steeringRun=null,steeringEnabled=false,steeringBusy=false,steeringStatus='idle',steeringStop=null,controlsRevision=0,clearedSteer=null,placeGuidance=null,runStep='',runStarted=null;
    const steeringOwner=state.user?.id,steeringOutcomes=new Map();
    let currentSteer=null;
    const steerRetries=h('div',{class:'steering-retries'});
    const renderSteerRetries=()=>{steerRetries.replaceChildren();if(destroyed || version!==routeVersion || state.user?.id!==steeringOwner || state.session?.id!==session.id || !steeringRun || !steeringEnabled || steeringStatus!=='running')return;for(const attempt of steeringOutcomes.values()){if(attempt.status!=='unknown' || !attempt.idempotency_key || !attempt.input)continue;const runId=steeringRun;const retry=button('Retry this steering request',()=>{if(version===routeVersion && state.user?.id===steeringOwner && steeringRun===runId && steeringOutcomes.get(attempt.idempotency_key)===attempt)void steer(attempt);},'secondary',{'aria-label':'Retry this steering request',style:'min-height:44px;min-width:44px;max-width:100%;white-space:normal'});retry.disabled=!steeringEnabled || steeringStatus!=='running' || steeringBusy;const shown=[...messages.querySelectorAll('[data-guidance-key]')].some(node=>node.dataset.guidanceRun===steeringRun && node.dataset.guidanceKey===attempt.idempotency_key);steerRetries.append(h('div',{},shown?null:h('span',{},attempt.input),retry));}};
    const reconcileSteering=attempt=>{const prior=steeringOutcomes.get(attempt.idempotency_key);if(prior && (['not_delivered','rejected'].includes(prior.status) || Number(prior.updated_at)>Number(attempt.updated_at)))return prior;steeringOutcomes.set(attempt.idempotency_key,attempt);return attempt;};
    const steerHelp=h('p',{class:'steering-help caption',role:'status',hidden:true});
    const steerStatus=h('div',{class:'steering-status caption',role:'status','aria-live':'polite',hidden:true});
    const separateStop=button('Stop',e=>action(e.currentTarget,()=>steeringStop?.()),'steering-stop',{'aria-label':'Stop run',title:'Stop this run. Actions already started are not undone.',hidden:true});
    // What runs now, for how long, and Stop. It is outside the messages, so it does not scroll away.
    const runRing=statusSymbol('running'),runWords=h('span',{class:'run-step'}),runTime=h('time',{class:'run-time'}),runLine=h('div',{class:'run-line',hidden:true},runRing,runWords,runTime);
    const showRun=()=>{
      const waits=['waiting_for_approval','waiting_for_clarification'].includes(steeringStatus);
      runRing.toggleAttribute('hidden',waits);
      const text=waits?'Paused':steeringStatus==='stopping'?'Stopping':['queued','submitted'].includes(steeringStatus)?'Queued':runStep || 'Working';
      if(runWords.textContent!==text)runWords.textContent=text;
    };
    const provisionalGuidance=new WeakSet();
    const displayAttempt=(attempt,previouslyAccepted=false,ordered=false)=>{
      const runId=attempt.run_id || steeringRun;
      let bubble=[...messages.querySelectorAll('[data-guidance-key]')].find(node=>node.dataset.guidanceRun===runId && (node.dataset.guidanceKey===attempt.idempotency_key || attempt.id && node.dataset.guidanceId===attempt.id));
      if(!bubble && (attempt.status==='accepted_unconfirmed' || previouslyAccepted) && placeGuidance && attempt.idempotency_key && attempt.input){
        bubble=renderMessage({role:'user',kind:'guidance',content:attempt.input,run_id:runId,idempotency_key:attempt.idempotency_key,steering_id:attempt.id,steering_status:attempt.status,timestamp:attempt.created_at});placeGuidance(bubble);
        if(!ordered)provisionalGuidance.add(bubble);
      }
      // POST/controls placement is provisional until the first ordered SSE/replay event.
      // Reuse the node and establish its tool boundary once; later receipts only update status.
      if(bubble && ordered && provisionalGuidance.delete(bubble))placeGuidance(bubble);
      if(bubble){if(attempt.id){bubble.dataset.guidanceId=attempt.id;bubble.id=`journal:${runId}:steering:${attempt.id}`;}bubble.querySelector('.guidance-status').textContent=guidanceLabel(attempt.status);steerStatus.hidden=true;steerStatus.textContent='';return;}
      steerStatus.hidden=false;steerStatus.textContent=`${attempt.status==='accepted_unconfirmed'?'Accepted — delivery unconfirmed':attempt.status==='not_delivered'?'Not delivered — retained guidance; retry explicitly':attempt.status==='rejected'?'Steering rejected — draft retained':'Steering outcome unknown — draft retained; retry only explicitly'}: ${attempt.input || ''}`;};
    const refreshSteering=async()=>{
      const runId=steeringRun,revision=++controlsRevision;if(!runId)return;
      try{const controls=await api.request(`/runs/${encodeURIComponent(runId)}/controls`);if(version!==routeVersion || steeringRun!==runId || revision!==controlsRevision)return;steeringEnabled=controls.steering===true;const latest=controls.attempts?.filter(a=>(!a.run_id || a.run_id===runId) && (!a.session_id || a.session_id===session.id) && (!a.user_id || a.user_id===steeringOwner)).map(reconcileSteering).at(-1);if(latest){displayAttempt(latest);if(latest.status==='not_delivered' && clearedSteer?.key===latest.idempotency_key && clearedSteer.revision===draftRevision && !textarea.value){setBox(latest.input || '');drafts.set(session.id,textarea.value);storage.set(draftKey,textarea.value);clearedSteer=null;}}}catch{if(version!==routeVersion || steeringRun!==runId || revision!==controlsRevision)return;steeringEnabled=false;}
      composerAction.set(steeringStatus,steeringStop);
    };
    async function steer(retryAttempt){
      if(version!==routeVersion || state.user?.id!==steeringOwner || !steeringEnabled || steeringStatus!=='running' || steeringBusy || !steeringRun)return;
      if(selectedPhotos.length){steerStatus.hidden=false;steerStatus.textContent='Attachments cannot be sent as guidance to an active run. Choose Queue to send them after it.';return;}
      const input=retryAttempt?.input || textarea.value.trim();if(!input)return;
      const runId=steeringRun,submittedRevision=draftRevision,attemptKey=key(`steer:${session.id}:${runId}`);
      controlsRevision++;
      const previous=currentSteer?.revision===draftRevision && steeringOutcomes.get(currentSteer.key);
      const attempt=retryAttempt || (previous?.status==='unknown' && previous.input===input?previous:{input,idempotency_key:win.crypto.randomUUID()});
      const serialized=JSON.stringify(attempt);storage.set(attemptKey,serialized);
      if(storage.get(attemptKey)!==serialized){steerStatus.hidden=false;steerStatus.textContent='Steering not sent — browser storage unavailable. Guidance retained; Stop remains available.';return;}
      currentSteer=retryAttempt?(currentSteer?.key===attempt.idempotency_key && currentSteer.revision===submittedRevision?currentSteer:null):{key:attempt.idempotency_key,revision:submittedRevision};steeringBusy=true;composerAction.set(steeringStatus,steeringStop);
      try{
        const result=await api.request(`/runs/${encodeURIComponent(runId)}/steer`,{method:'POST',body:{input,idempotency_key:attempt.idempotency_key}});
        if(version!==routeVersion || steeringRun!==runId)return;
        const saved=reconcileSteering({...attempt,...result});storage.set(attemptKey,JSON.stringify(saved));displayAttempt(saved);
        if(!retryAttempt && saved.status==='accepted_unconfirmed' && draftRevision===submittedRevision && textarea.value.trim()===input){clearedSteer={key:attempt.idempotency_key,revision:draftRevision};setBox('');drafts.delete(session.id);storage.set(draftKey,null);}
      }catch(error){if(version!==routeVersion || steeringRun!==runId)return;displayAttempt(reconcileSteering({...attempt,status:'unknown'}));if(error.status===401)expiredSession();}
      finally{if(version===routeVersion && steeringRun===runId){steeringBusy=false;composerAction.set(steeringStatus,steeringStop);}}
    }
    let dispatch=submit;
    // Between two queued messages a direct message would jump the line, and a text that
    // may be in the queue already needs its own key. There Send can only mean Queue.
    const between=()=>dispatch===submit && (!!queue?.pending() || !!uploading || !!unconfirmed());
    const activate=event=>{if(version===routeVersion && send.isConnected)return dispatch===choose?choose(event):action(send,()=>between()?enqueue():dispatch?.());};
    const send = button(icon('send'),activate,'send',{'aria-label':'Send message',title:'Send message'});
    const composerAction={activity(place){placeGuidance=place;},step(text){runStep=text;showRun();},receive(attempt,previouslyAccepted=false){if(version!==routeVersion || state.user?.id!==steeringOwner || attempt.run_id && attempt.run_id!==steeringRun || attempt.session_id && attempt.session_id!==session.id || attempt.user_id && attempt.user_id!==steeringOwner || !attempt.idempotency_key || !attempt.input)return;displayAttempt(reconcileSteering(attempt),previouslyAccepted,true);renderSteerRetries();},attach(run){runStep='';runStarted=run.created_at;currentSteer=null;steeringOutcomes.clear();steerRetries.replaceChildren();steeringRun=run.id;steeringEnabled=false;steeringBusy=false;clearedSteer=null;steerStatus.hidden=true;void refreshSteering();},refresh:refreshSteering,set(status,stop){
      // The server allows guidance only while a run is running, so ask again when it starts or goes on.
      const goesOn=status==='running' && ['queued','submitted','waiting_for_approval','waiting_for_clarification'].includes(steeringStatus);
      steeringStatus=status;steeringStop=stop;renderSteerRetries();if(goesOn)void refreshSteering();
      const active=['queued','submitted','running','waiting_for_approval','waiting_for_clarification','stopping'].includes(status);
      const idle=['idle','completed','done','failed','cancelled','stopped'].includes(status);
      const supported=steeringEnabled && (active || status==='unknown');
      // The time counts only while the line shows.
      runLine.hidden=!active;if(active)showRun();
      if(runTime.dataset.startedAt!==(active && Number.isFinite(runStarted)?String(runStarted):undefined))countUp(runTime,active?runStarted:null);
      if(active)runLine.append(separateStop);else separateStop.remove();
      separateStop.hidden=false;separateStop.disabled=!active || status==='stopping' || !stop;separateStop.dataset.locked=String(separateStop.disabled);
      steerHelp.hidden=!supported || status!=='running' || !steeringBusy;steerHelp.textContent=steerHelp.hidden?'':'Sending guidance…';
      dispatch=active?choose:idle?submit:null;send.dataset.state=status;
      // A run that starts or ends can bring messages that another device queued.
      const wasActive=runActive;runActive=active;
      if(active && !wasActive)void queue?.refresh();
      else if(finalStates.has(status))queue?.settle(wasActive);
      showSend();
    }};
    let queue=null,queueBusy=false,uploading=null,runActive=false,showQueued=async()=>{};
    const queueKey=key(`queue:${session.id}`),queueOwner=state.user?.id;
    // During a run Send asks how: behind this run, or to it. Nothing is sent before a choice.
    const option=(name,run)=>{const why=h('span',{id:`send-${name.toLowerCase()}-help`}),node=button('',()=>{if(choices.hidden)return;closeChoices(textarea);void run();},'quiet',{'aria-label':name,'aria-describedby':why.id});node.append(h('strong',{},name),why);return node;};
    const queueOption=option('Queue',()=>enqueue()),guideOption=option('Guide',()=>steer());
    const choices=h('div',{class:'send-choices',id:'send-choices',role:'group','aria-label':'How to send',hidden:true},queueOption,guideOption);
    for(const node of [choices,send])node.addEventListener('mousedown',event=>{if(dispatch===choose || between())event.preventDefault();}); // Keep the keyboard open.
    const outside=event=>{if(!choices.contains(event.target) && !send.contains(event.target))closeChoices();};
    const escape=event=>{if(event.key!=='Escape')return;event.preventDefault();closeChoices();};
    // A hidden button cannot keep the focus, so it goes back to where the owner can go on.
    function closeChoices(next=send){
      if(choices.hidden)return;
      const held=choices.contains(doc.activeElement);
      choices.hidden=true;send.setAttribute('aria-expanded','false');doc.removeEventListener('click',outside);doc.removeEventListener('keydown',escape);
      if(held)(next.disabled?textarea:next).focus({preventScroll:true});
    }
    function choose(event){
      if(!choices.hidden){closeChoices();return;}
      if(!textarea.value.trim() && !selectedPhotos.length){textarea.focus({preventScroll:true});return;}
      choices.hidden=false;send.setAttribute('aria-expanded','true');doc.addEventListener('click',outside);doc.addEventListener('keydown',escape);
      if(!event?.detail)[queueOption,guideOption].find(node=>!node.disabled)?.focus({preventScroll:true}); // Opened with a key, not with a finger.
    }
    const beforeChoices=stopExtras;stopExtras=()=>{closeChoices();beforeChoices?.();};
    // Every Queue request without a known outcome, oldest first. None is ever dropped to
    // make room: its key is the only way to try the same message again without a copy.
    const UNCONFIRMED=5,judged=new Set();let turn=0;
    const storedAttempts=()=>{try{const kept=JSON.parse(storage.get(queueKey));return Array.isArray(kept)?kept:[];}catch{return [];}};
    const storeAttempts=list=>storage.set(queueKey,list.length?JSON.stringify(list):null);
    // One that was still uploading was never sent. It only marks files that a reload loses.
    const queueAttempts=()=>storedAttempts().filter(attempt=>!attempt.upload_pending);
    const filesOf=attempt=>Array.isArray(attempt.attachments)?attempt.attachments.filter(isStored).slice(0,MAX_ATTACHMENTS):[];
    // This text with these attachments may already be in the queue. Until that is known only
    // Queue may repeat it, because Queue uses the same key and the server adds one key only once.
    const unconfirmed=()=>{
      const words=textarea.value.trim() || selectedPhotos.length && usualWords(selectedPhotos);
      return queueAttempts().find(attempt=>{
        const ids=filesOf(attempt).map(item=>item.id);
        return attempt.input===words && ids.length===selectedPhotos.length && selectedPhotos.every(photo=>ids.includes(photo.metadata?.id));
      });
    };
    // Its attachments stay in the box, so nothing else can go before its outcome is known.
    const stillOpen=()=>queueAttempts().find(attempt=>filesOf(attempt).length);
    queueHolds=photo=>!!uploading?.photos.includes(photo) || !!photo.metadata && queueAttempts().some(attempt=>filesOf(attempt).some(item=>item.id===photo.metadata.id));
    leaveQueue=()=>{
      if(!uploading)return;
      // Without its mark the message was cleared, so nothing of it comes back.
      if(storedAttempts().some(attempt=>attempt.idempotency_key===uploading.key))
        leftFromQueue.set(session.id,{cut:true,items:uploading.photos.map(photo=>photo.file?{file:photo.file}:{stored:{id:photo.metadata.id,kind:photo.kind,name:photo.name,size:photo.size}})});
      dropUploads(uploading.photos.filter(photo=>photo.file));
    };
    const keptWords=files=>files?'Your text and attachments are kept.':'Your text is kept.';
    const askAgain=()=>`Not confirmed. ${keptWords(selectedPhotos.length)} Send it again; it will be added only once.`;
    const showSend=()=>{
      if(version!==routeVersion)return;
      const asks=dispatch===choose,behind=between(),status=steeringStatus;
      const label=asks?'Choose how to send':behind?'Queue message':dispatch===submit || status==='sending'?'Send message':'Run outcome unknown';
      send.disabled=!dispatch || behind && queueBusy;send.dataset.locked=String(send.disabled);
      send.setAttribute('aria-label',label);send.title=label;
      if(!asks || !textarea.value.trim() && !selectedPhotos.length)closeChoices();
      if(asks){send.setAttribute('aria-controls',choices.id);send.setAttribute('aria-expanded',String(!choices.hidden));}
      else{send.removeAttribute('aria-controls');send.removeAttribute('aria-expanded');}
      // The server offers steering only for a running run, so what the run waits for comes first.
      const refused=status==='waiting_for_approval'?'Answer the approval first':status==='waiting_for_clarification'?'Answer the question first':status==='stopping'?'This run is stopping':
        status!=='running'?'This run has not started yet':!steeringEnabled?'Not available for this run':steeringBusy?'Sending guidance…':selectedPhotos.length?'Only text can be sent to this run':'';
      queueOption.disabled=queueBusy;queueOption.lastChild.textContent='Send after this run ends';
      // A disabled button loses the focus, so move it first.
      if(refused && doc.activeElement===guideOption)(queueOption.disabled?send:queueOption).focus({preventScroll:true});
      guideOption.disabled=!!refused;guideOption.lastChild.textContent=refused || 'Send to this run now';
    };
    const queueSaid=(text,retry=null)=>{
      const shown=photoStatus.querySelector('button'),held=photoStatus.contains(doc.activeElement);
      if(retry && !photoStatus.hidden && shown?.dataset.key===retry.idempotency_key)return;  // It may have the focus.
      photoStatus.hidden=!text;photoStatus.textContent=text;
      if(retry)photoStatus.append(' ',button('Retry',()=>void enqueue(retry),'secondary',{'aria-label':'Retry the earlier message','data-key':retry.idempotency_key}));
      if(held)textarea.focus({preventScroll:true});
    };
    // Says what is still open: the message in the box, else an earlier one whose attachments are there.
    const sayOpen=(otherwise='')=>{
      const attempt=stillOpen();
      if(unconfirmed())queueSaid(askAgain());
      else if(attempt)queueSaid('An earlier message with attachments is not confirmed yet. Retry it first; it will be added only once.',attempt);
      else queueSaid(otherwise);
    };
    // The answer to one request is known. A request that was cleared has no say any
    // more. The chat may have been opened again since.
    const settleQueued=(sendKey,accepted)=>{
      const kept=queueAttempts(),attempt=kept.find(item=>item.idempotency_key===sendKey);if(!attempt)return;
      storeAttempts(storedAttempts().filter(item=>item.idempotency_key!==sendKey));    // A newer upload keeps its mark.
      const files=filesOf(attempt),own=files.length?ownText(attempt.input):attempt.input,open=currentQueue?.key===queueKey?currentQueue:null;
      // What waits in the queue leaves the box. A refused message gives its attachments back.
      if(accepted)open?.take(files);
      else if(!open && files.length)leftFromQueue.set(session.id,{items:files.map(stored=>({stored}))});
      if(accepted && (open?open.text():boxText(session.id))?.trim()===own){open?.empty();drafts.delete(session.id);storage.set(draftKey,null);}
      open?.settled();
    };
    // A reply that was lost: the list or the server's record of the key names the request.
    const confirmQueued=view=>{
      if(view.receipt)judged.add(view.receipt.idempotency_key);
      if(queueBusy)return;
      const known=[...view.items,view.sent,view.receipt?.state && view.receipt].map(item=>item?.idempotency_key);
      for(const attempt of queueAttempts())if(known.includes(attempt.idempotency_key))settleQueued(attempt.idempotency_key,true);
      if(view.receipt && [unconfirmed(),stillOpen()].some(attempt=>attempt?.idempotency_key===view.receipt.idempotency_key))sayOpen();
    };
    async function enqueue(retry=null){
      if(version!==routeVersion || queueBusy)return;
      const words=textarea.value.trim(),photos=[...selectedPhotos];if(!retry && !words && !photos.length)return;
      let attempt=retry || unconfirmed();const again=!!attempt,kept=keptWords(again?filesOf(attempt).length:photos.length);
      if(!attempt){
        const open=queueAttempts().length;
        if(stillOpen()){sayOpen();return;}
        if(photos.some(uncertainPhoto)){queueSaid('The last message may have been sent already. Retry it before you queue another one.');return;}
        if(photos.some(photo=>photo.removing)){queueSaid('The attachments changed before queueing. The remaining ones are ready.');return;}
        if(open>=UNCONFIRMED){queueSaid(`Message was not queued. ${kept} ${open} earlier messages are not confirmed yet. Queue one of them again, or use Clear local drafts in Settings.`);return;}
        if(!modelControls.canSubmit()){queueSaid('Saved model choice could not be checked. Reload before queueing.');return;}
        const selection=modelControls.selection(),shown=modelControls.shownDefault();
        attempt={input:words,idempotency_key:win.crypto.randomUUID(),...(selection?{selection}:{}),...(shown?{default_model:shown}:{})};
      }
      const sendKey=attempt.idempotency_key;queueBusy=true;
      try{
        if(!again && photos.length){
          uploading={key:sendKey,photos};renderPhotoSelection();
          storeAttempts([...queueAttempts(),{...attempt,upload_pending:true}]);
          try{if(!await upload(photos,queueSaid,current)){dropUploads(photos.filter(photo=>photo.file));return;}}
          catch(error){
            if(!current())return;
            storeAttempts(queueAttempts());
            if(error.status===401){expiredSession();return;}
            queueSaid(`Message was not queued. ${kept} ${error.message || 'Try again.'}`);return;
          }
          Object.assign(attempt,{input:words || usualWords(photos),attachments:photos.map(({metadata,kind,name,size})=>({id:metadata.id,kind,name,size}))});
        }
        const files=filesOf(attempt);
        // The same key goes with every try of the same message, also after a reload. Without
        // a stored key a lost reply could not be told from a new message.
        const list=[...queueAttempts().filter(item=>item.idempotency_key!==sendKey),attempt];storeAttempts(list);
        if(storage.get(queueKey)!==JSON.stringify(list)){storeAttempts(list.slice(0,-1));queueSaid(`Message was not queued, because this browser could not store it. ${kept}`);return;}
        uploading=null;showSend();if(files.length)queueSaid('Queueing message with attachments…');
        const {attachments:_,...request}=attempt;
        await queue.add({...request,...(files.length?{attachments:files.map(item=>item.id)}:{})});
        if(queueOwner===state.user?.id)settleQueued(sendKey,true);
      }catch(error){
        if(queueOwner!==state.user?.id)return;
        // Only these answers come after the server has looked for an earlier try.
        let refused=[400,404,409,413,422].includes(error.status);
        // A refused second try says nothing about the first one. Its record does.
        const known=refused && again?await queue.receipt(sendKey):null;
        if(queueOwner!==state.user?.id)return;
        if(known){settleQueued(sendKey,true);return;}
        refused&&=known===null;
        if(refused)settleQueued(sendKey,false);
        if(version!==routeVersion)return;
        if(error.status===401){expiredSession();return;}
        if(error.status===422)void modelControls.reload(); // Show the model that a new try would use.
        // An earlier message comes back whole, in front of what is in the box now.
        if(refused && retry)restoreText(filesOf(attempt).length?ownText(attempt.input):attempt.input);
        if(refused)queueSaid(`Message was not queued. ${kept} ${error.message || ''}`);else sayOpen(askAgain());
        if(!refused)queue.settle(true);   // Ask soon whether it arrived.
      }finally{queueBusy=false;uploading=null;if(current())renderPhotoSelection();}
    }
    // Words and attachments decide together whether the box still has an open message.
    const boxChanged=()=>{if(!queueBusy && stillOpen())sayOpen();showSend();};
    textarea.addEventListener('input',()=>{closeChoices();boxChanged();});
    photoSelectionChanged=boxChanged;
    const modelOwner=state.user?.id;
    let lastTelemetry=null,telemetrySeq=0;
    // Newest request wins; route/account checks happen in renderTelemetry.
    const loadTelemetry=()=>{const seq=++telemetrySeq,owner=state.user?.id;void api.request(`/sessions/${encodeURIComponent(session.id)}/telemetry`).then(data=>{if(seq===telemetrySeq && owner===state.user?.id)renderTelemetry(data);}).catch(error=>{if(version===routeVersion && error.status===401)expiredSession();});};
    const modelControls=createModelControls({doc,win,api,sessionId:session.id,userId:modelOwner,isCurrent:()=>version===routeVersion && state.user?.id===modelOwner,onChange:()=>{showPicks();if(lastTelemetry)renderTelemetry(lastTelemetry);}});
    modelControls.element.className='model-control-button';
    modelControls.reasoningElement.className='model-control-button reasoning-control';
    // A short label over the native list, which keeps the full names.
    const pick=(select,kind)=>h('label',{class:`pick ${kind}`,hidden:true},h('span',{'aria-hidden':'true'}),icon('chevron'),select);
    const modelPick=pick(modelControls.element,'model'),effortPick=pick(modelControls.reasoningElement,'effort');
    const showPicks=()=>{
      const shown=modelControls.shown(),effort=shown?.effort;
      modelPick.firstChild.textContent=shown?modelName(shown.model):'Choose model';
      effortPick.firstChild.textContent=effort?effort==='xhigh'?'Extra high':effort[0].toUpperCase()+effort.slice(1):'Effort';
      for(const node of [modelPick,effortPick]){const select=node.lastChild;node.hidden=select.hidden;node.toggleAttribute('data-locked',select.disabled);}
    };
    for(const node of [modelPick,effortPick])node.addEventListener('change',showPicks);
    const syncModelLock=()=>{
      if(version!==routeVersion || state.user?.id!==modelOwner)return;
      let currentAttempt=attempts.get(session.id);
      try {currentAttempt ||= JSON.parse(storage.get(`hermes:${modelOwner}:attempt:${session.id}`));}catch{}
      modelControls.setLocked(!!currentAttempt);
    };
    currentModelSync=(owner,sessionId)=>{if(owner===modelOwner && sessionId===session.id)syncModelLock();};
    const modelObserver=new win.MutationObserver(syncModelLock);modelObserver.observe(send,{attributes:true,attributeFilter:['disabled','data-state']});syncModelLock();
    win.addEventListener('focus',refreshSteering);
    const previousExtras=stopExtras;stopExtras=()=>{steeringRun=null;clearPhotos();win.removeEventListener('focus',refreshSteering);modelObserver.disconnect();modelControls.destroy();previousExtras?.();};
    async function submit(retry=null) {
      if(!retry && !textarea.value.trim() && !selectedPhotos.length)return;
      if(!retry && (unconfirmed() || stillOpen())){sayOpen();return;}
      let previous=attempts.get(session.id);
      try { previous ||= JSON.parse(storage.get(key(`attempt:${session.id}`))); } catch {}
      // A message without text keeps the words that it was first sent with.
      const input=retry?.input || textarea.value.trim() || Array.isArray(previous?.attachment_ids) && !ownText(previous.input) && previous.input
        || usualWords(selectedPhotos);
      if(Array.isArray(previous?.attachment_ids)){
        const submittedPhotos=selectedPhotos.filter(photo=>previous.attachment_ids.includes(photo.metadata?.id));
        const changedPhotoSelection=submittedPhotos.length!==selectedPhotos.length
          || submittedPhotos.length!==previous.attachment_ids.length;
        if(changedPhotoSelection || ((previous.attachment_ids.length || previous.legacy_text) && previous.input!==input)){
          photoStatus.hidden=false;
          photoStatus.textContent='This send has an uncertain outcome. Retry the original text and attachments unchanged; remove any newly selected ones before retrying.';
          throw new Error('The original text and attachments must be retried unchanged while the send outcome is uncertain.');
        }
      }
      if(previous?.input===input && sends.get(previous.idempotency_key)?.state==='sending')throw new Error('This message is still being sent. Wait for its result before you send it again.');
      if(selectedPhotos.some(photo=>photo.removing)){
        photoStatus.hidden=false;photoStatus.textContent='The attachments changed before sending. The remaining ones are ready to send.';
        return;
      }
      if(previous?.input!==input && !modelControls.canSubmit())throw new Error('Saved model choice could not be checked. Reload before sending.');
      const selection=modelControls.selection();
      const attempt=previous?.input===input ? previous : {input,idempotency_key:win.crypto.randomUUID(),upload_pending:true,...(selection?{selection}:{} )};
      const submittedPhotos=Array.isArray(attempt.attachment_ids)
        ? selectedPhotos.filter(photo=>attempt.attachment_ids.includes(photo.metadata?.id))
        : [...selectedPhotos];
      attempts.set(session.id,attempt);storage.set(key(`attempt:${session.id}`),JSON.stringify(attempt));syncModelLock();
      const owner=state.user?.id;
      const sendKey=attempt.idempotency_key,earlier=sends.get(sendKey);
      // The box empties now; the stored draft keeps the text until the outcome is known.
      const took=!retry || sameDraft(attempt) && textarea.value.trim()===input,raw=took?textarea.value:earlier?.raw ?? ownText(input);
      const record={owner,sessionId:session.id,attempt,raw,photos:submittedPhotos,state:'sending',at:earlier?.at ?? Date.now()/1000};
      sends.delete(sendKey);sends.set(sendKey,record);takePhotos(submittedPhotos);
      if(took){if(raw.trim())setDraft(session.id,raw);draftOf.set(session.id,sendKey);setBox('');openedText='';}
      // Gone when history already showed the message, after a deletion and after signing out.
      const open=()=>owner===state.user?.id?sends.get(sendKey):null;
      const openView=()=>owner===state.user?.id && currentSends?.owner===owner && currentSends.sessionId===session.id?currentSends:null;
      const notSent=()=>{
        const own=open();if(!own)return;
        const view=openView(),typed=writtenText(session.id,boxText(session.id));
        sends.delete(sendKey);clearAttempt(session.id,sendKey);
        if(view){view.rejected(own);return;}
        if(own.raw.trim())setDraft(session.id,unsentText(own.raw,typed));
        if(own.photos.length){for(const photo of own.photos)dropPreview(photo);own.state='returned';sends.set(sendKey,own);}
      };
      if(!overtaken(showSent(record)))messages.scrollTop=messages.scrollHeight;
      composerAction.set('sending');connection.run('sending');const token=connection.token();
      let run,runDispatched=false;try{
        if(!await upload(submittedPhotos,text=>{photoStatus.hidden=false;photoStatus.textContent=text;},current)){dropUploads(submittedPhotos);notSent();return;}
        // A text message says by itself that it is being sent.
        photoStatus.hidden=!submittedPhotos.length;
        photoStatus.textContent=submittedPhotos.length?'Sending message with attachments…':'';
        const attachments=Array.isArray(attempt.attachment_ids)
          ? attempt.attachment_ids : submittedPhotos.map(photo=>photo.metadata.id);
        attempt.attachment_ids=attachments;
        // After a reload the files of an uncertain message are shown from here.
        const files=submittedPhotos.filter(photo=>photo.kind==='file').map(photo=>[photo.metadata.id,{name:photo.name,size:photo.size}]);
        if(files.length)attempt.attached_files=Object.fromEntries(files);
        delete attempt.upload_pending;
        attempts.set(session.id,attempt);storage.set(key(`attempt:${session.id}`),JSON.stringify(attempt));
        const {attachment_ids: savedAttachmentIds,attached_files: savedFiles,legacy_text: savedLegacyText,...requestAttempt}=attempt;
        runDispatched=true;
        run=await api.request('/runs',{method:'POST',body:{session_id:session.id,...requestAttempt,...(attachments.length?{attachments}:{})}});
        connection.success(token);
      }catch(error){
        connection.failure(token);
        // Upload errors cannot admit a run, even if the upload response was lost.
        const rejectedBeforeAdmission=!runDispatched || [400,413,422,507].includes(error.status)
          || error.status===503 && ['photos_disabled_before_admission','photos_unavailable_before_admission'].includes(error.code)
          || error.status===409 && error.code==='attachment_error';
        // The status lines take room from the chat. A reader at the bottom keeps the bottom.
        const followed=version===routeVersion && messages.scrollHeight-messages.scrollTop-messages.clientHeight<100 && !win.getSelection()?.toString();
        if(followed)(win.requestAnimationFrame || (next=>next()))(()=>{if(version===routeVersion)messages.scrollTop=messages.scrollHeight;});
        if(rejectedBeforeAdmission){if(!runDispatched && !current())dropUploads(submittedPhotos);notSent();}
        else{const own=open();if(own){own.state='uncertain';openView()?.uncertain(own);}}
        if(version===routeVersion){
          photoStatus.hidden=false;
          photoStatus.textContent=rejectedBeforeAdmission
            ? `Message was not sent. ${submittedPhotos.length?'Your text and attachments are retained.':'Your text is retained.'} ${error.message || 'Correct the issue and try again.'}`
            : `The send outcome is uncertain. ${submittedPhotos.length?'Your text and attachments are retained':'Your text is retained'}; retry the original request unchanged. ${error.message || ''}`;
          composerAction.set('idle');syncModelLock();
        }
        throw error;
      }
      if(owner!==state.user?.id)return;
      photoStatus.hidden=true;photoStatus.textContent='';
      storage.set(key(`run:${session.id}`),run.id,true);
      // Only the submitted draft goes. Anything typed since then stays.
      const draftSent=attempts.get(session.id)?.idempotency_key===sendKey && sameDraft(attempt);
      if(draftSent){drafts.delete(session.id);storage.set(draftKey,null);}
      clearAttempt(session.id,sendKey);
      if(version!==routeVersion){
        const view=openView(),own=open();
        // The chat is being opened, and its history may have been read before this. It settles the message once it is there.
        if(!view && own && openingSession===session.id){own.state='accepted';own.run=run;return;}
        view?.accepted(attempt,run,draftSent);endSend(sendKey);return;
      }
      syncModelLock();
      const settled=settleSent(attempt,run);endSend(sendKey);
      loadTelemetry();
      // Saved history already shows this run and its answer.
      if(!settled && (savedRun(run) || liveRun(run))){if(finalStates.has(run.status))storage.set(key(`run:${session.id}`),null,true);composerAction.set(run.status,steeringStop);connection.run(run.status);return;}
      if(settled && overtaken(settled)){
        // It had already run, so its answer belongs where it stands. A turn that starts now goes to the end.
        if(answered(run)){
          showBehind(run,settled);storage.set(key(`run:${session.id}`),null,true);composerAction.set(run.status,steeringStop);connection.run(run.status);return;
        }
        toEnd(settled);
      }
      await trackRun({...run,session_id:session.id},messages,composerAction);
    }
    const expand=button(icon('expand'),()=>{
      const start=textarea.selectionStart,end=textarea.selectionEnd;
      const scrollTop=messages.scrollTop,atBottom=messages.scrollHeight-messages.scrollTop-messages.clientHeight<100;
      const done=button('Done',()=>closeEditor?.(),'primary',{'aria-label':'Done'});
      const dialog=h('section',{class:'editor-dialog',role:'dialog','aria-modal':'true','aria-label':'Message editor','data-editor-dialog':true},h('h2',{},'Message editor'),textarea,done);
      const overlay=h('div',{class:'dialog-overlay editor-overlay'},dialog);
      const shell=root.querySelector('.app-shell');shell?.setAttribute('inert','');
      closeEditor=(focus=true)=>{const a=textarea.selectionStart,b=textarea.selectionEnd;editorSlot.prepend(textarea);overlay.remove();rowBox();shell?.removeAttribute('inert');closeEditor=null;messages.scrollTop=atBottom?messages.scrollHeight:scrollTop;if(focus && textarea.isConnected){textarea.focus();textarea.setSelectionRange(a,b);}};
      dialog.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();closeEditor?.();}if(event.key==='Tab'){if(event.shiftKey && doc.activeElement===textarea){event.preventDefault();done.focus();}else if(!event.shiftKey && doc.activeElement===done){event.preventDefault();textarea.focus();}}});
      root.append(overlay);textarea.focus();textarea.setSelectionRange(start,end);
    },'quiet icon-button',{'aria-label':'Expand editor',title:'Expand editor'});
    const editorSlot=h('div',{class:'composer-editor'},textarea,expand);
    const composer=h('form',{class:'composer',onsubmit:e=>{e.preventDefault();if(dispatch && !between())activate();}},editorSlot,photoTray,photoStatus,photoInput,steerHelp,steerStatus,steerRetries,h('div',{class:'composer-bottom'},addPhotos,modelPick,effortPick,send),choices);
    queue=createMessageQueue({doc,win,api,h,button,icon,root,sessionId:session.id,current,active:()=>!!steeringRun && !finalStates.has(steeringStatus) && steeringStatus!=='idle',
      place:change=>keepPlace(messages,change),choice:async()=>{if(!await modelControls.reload() || !modelControls.canSubmit())return null;const selection=modelControls.selection(),shown=modelControls.shownDefault();return selection || shown?{selection,...(shown?{default_model:shown}:{})}:null;},
      // First the text in the box, then each one that has no answer yet, then in turn.
      lookup(){const open=queueAttempts(),fresh=item=>item && !judged.has(item.idempotency_key),mine=unconfirmed();return queueBusy || !open.length?null:(fresh(mine)?mine:open.find(fresh) || open.at(-1-turn++%open.length)).idempotency_key;},
      unasked:()=>queueAttempts().some(item=>!judged.has(item.idempotency_key)),leave:()=>textarea.focus({preventScroll:true}),
      photos:{stored:storedPhoto,attach,upload,release:releasePhoto,drop:dropPreview,usualWords,
        typed:item=>item.attachments?.length?ownText(item.input):item.input},
      changed:view=>{confirmQueued(view);showSend();},sent:item=>void showQueued(item.run_id),expired:expiredSession,announce:text=>inform(text,true)});
    currentQueue={key:queueKey,text:()=>selectedPhotos.length?null:textarea.value,empty(){setBox('');},settled(){renderPhotoSelection();if(!uploading)sayOpen();},
      take(files){const gone=selectedPhotos.filter(photo=>files.some(item=>item.id===photo.metadata?.id));gone.forEach(dropPreview);takePhotos(gone);}};
    // The attachments of an open request come back, and those of a message that was not queued.
    const unqueued=leftFromQueue.get(session.id),cut=storedAttempts().length>queueAttempts().length;leftFromQueue.delete(session.id);
    if(cut)storeAttempts(queueAttempts());
    selectedPhotos.push(...queueAttempts().flatMap(filesOf).map(storedPhoto),...(unqueued?.items || []).map(item=>item.file?attach(item.file):storedPhoto(item.stored)));
    renderPhotoSelection();
    if(unqueued?.cut || cut)queueSaid(unqueued?'The message was not queued, because the chat was closed during the upload. Your text and attachments are ready to queue again.'
      :'Attachments could not be restored. Your draft is retained; select them again before queueing.');
    const fit=foldBox(composer,textarea,()=>selectedPhotos.length>0),beforeBox=stopExtras;rowBox=fit.row;stopExtras=()=>{fit.stop();beforeBox?.();};
    const renderTelemetry=data=>{
      if(version!==routeVersion || !data)return;
      lastTelemetry=data;
      const c=data.context || {},number=value=>Number.isFinite(value) && value>=0;
      const known=value=>typeof value==='string' && value.trim() && !['unknown','unavailable','not available'].includes(value.trim().toLowerCase()) ? value.trim() : null;
      const used=number(c.used_tokens)?c.used_tokens:null,limit=number(c.limit_tokens) && c.limit_tokens>0?c.limit_tokens:null;
      const count=value=>value.toLocaleString('en-US'),lines=[];
      const metadata=data.metadata || {},when=[c.estimated?'estimated':'',c.source==='last_request'?'last request':''].filter(Boolean).map(text=>`, ${text}`).join('');
      // Native session model is creation-time only; prefer the last run's recorded choice, else the next message's model.
      const next=metadata.freshness==='last_run'?null:modelControls.effective?.(),model=known(next?next.model:data.model),provider=known(next?next.provider:data.provider);
      const moment=next?', next message':metadata.freshness==='last_run'?', last message':metadata.freshness==='persisted'?', at the start':'';
      if(model)lines.push(['Model',modelName(model)+moment]);
      if(provider)lines.push(['Provider',provider]);
      if(used!==null)lines.push(['Context used',`${count(used)}${limit?` of ${count(limit)}`:''} tokens${when}`]);
      else if(limit)lines.push(['Context size',`${count(limit)} tokens`]);
      const usage=[number(data.usage?.input_tokens)?`${count(data.usage.input_tokens)} in`:null,number(data.usage?.output_tokens)?`${count(data.usage.output_tokens)} out`:null].filter(Boolean);
      if(usage.length)lines.push(['Tokens in total',usage.join(', ')]);
      // A session opened from a notification or a card comes without its source.
      const started=sourceName(session.source || known(data.started_in));
      if(started)lines.push(['Started in',started]);
      facts.hidden=!lines.length;
      facts.replaceChildren(...lines.map(([label,value])=>h('div',{},h('dt',{},label),h('dd',{},value))));
    };
    const jump=button('',null,'jump-latest',{hidden:true});
    // The fresh view takes the place of the saved one: same reader, same draft.
    const marks=early?.marks() ?? null,left=early?.left();
    let placed=!marks;const place=()=>{if(!placed)placed=restoreMarks(messages,marks);};
    // Text has a height only in the page, so a saved draft is measured again here.
    content.replaceChildren(header,approvalNotice,olderStatus,messages,h('div',{class:'jump-slot'},jump),queue.element,runLine,composer);rowBox();
    if(early){early.leave(messages);folds.restore(early.open);}if(typing){textarea.focus({preventScroll:true});textarea.setSelectionRange(...typing);}
    keepView=()=>{if(deletions.has(deletionKey(owner,session.id)))memory.forget(session.id);else memory.keep(viewOwner,session.id,messages);};
    latest=observeLatest(messages,jump,icon,current);composerAction.replayed=article=>latest.read(article);composerAction.finished=folds.finish;composerAction.hold=folds.hold;composerAction.steps=folds.steps;
    if(notificationTarget?.kind==='approval')focusApprovalTarget();
    stopPushPresence=watchPushPresence(session,version);
    const backgroundCards=new Map();
    let backgroundItems=new Map();
    const backgroundOwner=state.user?.id,backgroundProfile=state.user?.profile;
    const backgroundCurrent=()=>!destroyed && version===routeVersion && backgroundOwner===state.user?.id && backgroundProfile===state.user?.profile && state.session===session && !deletions.has(deletionKey(backgroundOwner,session.id));
    const backgroundText=(value,max)=>typeof value==='string' && value.length<=max && value.trim().length>0;
    let backgroundOmitted=null;
    const clearBackground=()=>{for(const card of backgroundCards.values())card.remove();backgroundCards.clear();backgroundItems.clear();backgroundOmitted?.remove();backgroundOmitted=null;};
    reflowBackground=()=>{
      if(!backgroundCurrent())return {changed:false,tail:false};
      const groups=new Map();let changed=false,tail=false;
      const selection=win.getSelection(),focus=doc.activeElement;
      const selected=selection && !selection.isCollapsed ? {anchor:selection.anchorNode,start:selection.anchorOffset,focus:selection.focusNode,end:selection.focusOffset} : null;
      // Keep row references through group splits; native history is never
      // reordered, and re-reading every growing receipt sibling is quadratic.
      const history=[...messages.children].filter(node=>!node.dataset.backgroundId && node!==backgroundOmitted && !node.matches('.turn-fold,.turn-kinds,.turn-failed,.steps-earlier')).flatMap(node=>node.matches('.tool-activity')?[...node.querySelector('.tool-rows').children]:[node]);
      const liveRuns=history.filter(node=>node.matches('.live-message'));
      // Resolve every retained prefix and split before recording anchors: a
      // later receipt can insert native text before an earlier receipt's anchor.
      for(const [id,item] of backgroundItems){
        const live=liveRuns.find(node=>node.dataset.historyRun===item.origin_run_id && node.dataset.historySession===(item.origin_session_id || item.session_id));
        if(live)live.prepareBackground?.(Object.hasOwn(item,'event_at')?item.event_at:item.created_at,backgroundCards.get(id).parentElement!==live);
        const placement=backgroundPlacement(messages,item,history);
        // Split only the background boundary, retaining native row/disclosure
        // identities. Tool rendering itself remains owned by the tool renderer.
        const row=placement.before,rows=row?.parentElement;
        if(rows?.matches('.tool-rows') && (rows.parentElement.parentElement===messages || rows.parentElement.parentElement?.matches('.live-message'))){
          const original=rows.parentElement;
          if(row!==rows.firstElementChild){
            const later=toolActivity();
            Object.assign(later.dataset,row.dataset);
            later.querySelector('.tool-rows').append(...[...rows.children].slice([...rows.children].indexOf(row)));
            original.after(later);refreshToolActivity(original);refreshToolActivity(later);
            changed=true;
          }
        }
      }
      for(const [id,item] of backgroundItems){
        const card=backgroundCards.get(id),placement=backgroundPlacement(messages,item,history);
        const rows=placement.before?.parentElement;
        if(rows?.matches('.tool-rows') && (rows.parentElement.parentElement===messages || rows.parentElement.parentElement?.matches('.live-message')))placement.before=rows.parentElement;
        const caption=card.querySelector('.background-placement');
        if(caption.textContent!==placement.label){caption.textContent=placement.label;caption.hidden=!placement.label;changed=true;}
        card.dataset.placement=placement.mode;
        const parent=placement.before?.parentNode || placement.parent || messages;
        const before=placement.before || (parent===messages?backgroundOmitted:null),boundary=before || parent;
        if(!groups.has(boundary))groups.set(boundary,{parent,before,cards:[]});
        groups.get(boundary).cards.push(card);
      }
      for(const {parent,before,cards} of groups.values()){
        const time=card=>{const item=backgroundItems.get(card.dataset.backgroundId),value=Object.hasOwn(item,'event_at')?item.event_at:item.created_at;return Number.isFinite(value)?value:Infinity;};
        // Only background peers are ordered. Ties/unknown times retain the
        // endpoint's stable snapshot order, never a guessed native sequence.
        cards.sort((a,b)=>time(a)-time(b));
        let following=before;
        for(const card of [...cards].reverse()){
          if(card.parentNode!==parent || card.nextElementSibling!==following){
            const fresh=!card.isConnected;
            parent.insertBefore(card,following);changed=true;
            if(fresh && (!before || before===backgroundOmitted) && card.dataset.placement!=='pending')tail=true;
          }
          following=card;
        }
      }
      for(const article of messages.querySelectorAll('.live-message'))article.backgroundPlaced?.();
      folds.refresh();
      // Moving an existing disclosure must not discard a report selection or
      // keyboard focus (insertBefore does so in browsers without moveBefore).
      if(focus?.isConnected && doc.activeElement!==focus)focus.focus({preventScroll:true});
      if(selected?.anchor?.isConnected && selected.focus?.isConnected &&
         (selection.anchorNode!==selected.anchor || selection.anchorOffset!==selected.start || selection.focusNode!==selected.focus || selection.focusOffset!==selected.end))
        selection.setBaseAndExtent(selected.anchor,selected.start,selected.focus,selected.end);
      return {changed,tail};
    };
    composerAction.background=reflowBackground;
    const refreshBackground=async signal=>{
      if(!backgroundCurrent() || signal.aborted)return;
      try{
        const data=await api.request(`/sessions/${encodeURIComponent(session.id)}/background`,{signal});
        if(!backgroundCurrent() || signal.aborted || !Array.isArray(data?.items))return;
        // Receipts are public summaries, not native messages or agent context.
        // The backend is oldest-first. Select newest eligible receipts, then
        // restore chronological display; never truncate a child report.
        const selected=new Map();let size=0,olderOmitted=false,largeOmitted=false;
        for(let i=data.items.length-1;i>=0;i--){
          const item=data.items[i];
          if(!item || item.kind!=='background_result' || item.session_id!==session.id || item.agent_context_state!=='not_injected' || !backgroundText(item.id,1024) || !backgroundText(item.source_event_id,1024) || !backgroundText(item.title,1000) || typeof item.body!=='string' || !item.body.trim() || !Number.isFinite(item.created_at) || item.created_at<0 || selected.has(item.id))continue;
          if(item.body.length>262144){largeOmitted=true;continue;}
          if(selected.size===200){olderOmitted=true;break;}
          if(size+item.body.length>2097152){olderOmitted=true;continue;}
          selected.set(item.id,item);size+=item.body.length;
        }
        const next=new Map([...selected].reverse());
        // The endpoint is a snapshot, not native-history pagination. A reset or
        // deleted receipt must disappear, while unchanged nodes stay untouched.
        const atBottom=messages.scrollHeight-messages.scrollTop-messages.clientHeight<=4;
        const follow=atBottom && !win.getSelection()?.toString();
        // overflow-anchor is disabled for the transcript. Keep a surviving
        // visible node fixed when window eviction removes content above it.
        const viewport=messages.getBoundingClientRect();
        // Sticky live headings do not move with transcript content and cannot
        // anchor a reader when an earlier segment changes height.
        const candidates=[...messages.children].flatMap(node=>node.matches('.live-message')?[...node.children].filter(child=>!child.matches('.message-author,.message-foot')):[node]).filter(node=>!node.matches('.turn-fold,.turn-kinds,.turn-failed,.steps-earlier'));
        const anchor=candidates.find(node=>{
          if(node===backgroundOmitted || node.dataset.backgroundId && !next.has(node.dataset.backgroundId))return false;
          const rect=node.getBoundingClientRect();return rect.bottom>viewport.top && rect.top<viewport.bottom;
        });
        const anchorTop=anchor?.getBoundingClientRect().top;
        const selection=win.getSelection();
        const selectedTop=selection?.toString() && messages.contains(selection.anchorNode)
          ? selection.getRangeAt(0).getBoundingClientRect?.().top : undefined;
        let changed=false;
        for(const [id,card] of backgroundCards)if(!next.has(id)){card.remove();backgroundCards.delete(id);changed=true;}
        backgroundItems=next;
        for(const [id,item] of next){
          if(backgroundCards.has(id))continue;
          const card=h('details',{class:'card background-result','data-background-id':id,'aria-label':'Background result'},h('summary',{},disclosure(),h('strong',{class:'background-label'},'Background result'),item.title.trim()==='Background result'?null:h('span',{class:'background-title'},item.title),messageTime(Object.hasOwn(item,'event_at')?item.event_at:item.created_at)),renderMarkdown(doc,item.body),h('p',{class:'caption background-placement',hidden:true}),h('p',{class:'caption'},'No follow-up was run automatically.'));
          messages.querySelector('.empty')?.remove();backgroundCards.set(id,card);changed=true;
        }
        const placement=reflowBackground();changed ||= placement.changed;
        const omittedText=[olderOmitted?'Older background results are omitted from this view.':null,largeOmitted?'Some reports are too large to show here.':null,olderOmitted || largeOmitted?'Full reports remain stored with this session.':null].filter(Boolean).join(' ');
        if(omittedText){
          if(!backgroundOmitted){backgroundOmitted=h('p',{class:'caption background-omitted'});messages.querySelector('.empty')?.remove();messages.append(backgroundOmitted);}
          if(backgroundOmitted.textContent!==omittedText){backgroundOmitted.textContent=omittedText;changed=true;}
        }else if(backgroundOmitted){backgroundOmitted.remove();backgroundOmitted=null;changed=true;}
        if(changed){
          if(follow && placement.tail)messages.scrollTop=messages.scrollHeight;
          else if(Number.isFinite(selectedTop) && selection?.toString())messages.scrollTop+=selection.getRangeAt(0).getBoundingClientRect().top-selectedTop;
          else if(anchor?.isConnected)messages.scrollTop+=anchor.getBoundingClientRect().top-anchorTop;
        }
      }catch(error){
        if(!backgroundCurrent() || signal.aborted)return;
        // Older backends have no endpoint; removed targets must not leave stale
        // receipts behind. Transient errors retain the last verified snapshot.
        if(error.status===401)expiredSession();
        else if([403,404,410].includes(error.status))clearBackground();
      }
    };
    // Opening already resolved missing metadata; only the initial receipt read reuses it.
    connection.background(refreshBackground,!resolveTitle);
    // Messages that reached this chat from WhatsApp or the CLI. The ordinary
    // checks notice them; a page is read only when something is new.
    const latestOf=page=>`${page.total}:${page.items?.at(-1)?.id}`;
    let synced=latestOf(result),gap=false,continued=null;
    const notice=(name,text,label,press)=>h('div',{class:`stale-view ${name}`,role:'status'},h('p',{},text),button(label,()=>{if(current())void action(null,press);},'secondary'));
    const showContinued=id=>{
      if(continued || typeof id!=='string' || !id || id===session.id)return;
      continued=notice('continued-view','This chat continues in a newer session, because its context was compressed.','Open newer session',()=>openSession({id}));
      keepPlace(messages,()=>jump.parentElement.after(continued));
    };
    // The element of a turn this chat ran itself, when a saved message is its question.
    const ownTurn=item=>{
      const last=id=>{
        let end=[...messages.children].findLast(node=>node.dataset.historyRun===id && !node.matches('.notification-target')) || null;
        // Of a saved turn only the question may carry the run, so go on to its end.
        if(end && !end.matches('.live-message'))for(let next=end.nextElementSibling;next && next.dataset.turnStart!=='true' && !next.matches('.live-message,.delegation-result');next=next.nextElementSibling)if(next.dataset.historyId)end=next;
        return end;
      };
      if(item.run_id){const node=last(item.run_id);if(node && ownRuns.has(item.run_id))ownRuns.get(item.run_id).saved=item.id;return node;}
      for(const [id,run] of ownRuns){
        if(run.saved!==undefined && run.saved!==item.id || run.input.trim()!==String(item.content).trim())continue;
        const node=last(id),ended=node?turnEnd(node):NaN;
        if(!node || item.timestamp<run.created_at-5 || item.timestamp>ended+5)continue;
        run.saved=item.id;return node;
      }
      return null;
    };
    // The question of such a turn stands only for itself, so the rest of the turn counts as new.
    const joinBehind=items=>{
      const asks=item=>item.role==='user' && item.kind!=='guidance';
      for(const [at,item] of items.entries()){
        if(!behind.size)return;
        if(!asks(item))continue;
        if(!saved.hasId(item.id))ownTurn(item);
        const id=[...behind.keys()].find(id=>ownRuns.get(id)?.saved===item.id);if(id===undefined)continue;
        const {node,answer}=behind.get(id),next=items.findIndex((other,i)=>i>at && asks(other)),turn=items.slice(at+1,next<0?items.length:next);
        node.dataset.historyId=String(item.id);saved.note(item);
        // The answer shown early stays until history has it.
        if(answer && !turn.some(other=>other.role==='assistant' && other.channel!=='commentary' && !other.tool_calls?.length))continue;
        answer?.remove();behind.delete(id);
      }
    };
    const turnEnd=node=>Number(node.querySelector(':scope > .message-body')?.dataset.historyTime);
    // The answer is saved before its run ends. Should it ever be later, its words tell.
    const inTurn=(node,item)=>{
      if(!node.matches('.live-message'))return undefined;
      if(item.run_id)return item.run_id===node.dataset.historyRun;
      const late=item.timestamp-turnEnd(node);if(Number.isNaN(late))return undefined;
      return late<=0 || late<=5 && item.role==='assistant' && typeof item.content==='string' && item.content.trim()===node.answerText?.trim();
    };
    const unfinished=()=>[...messages.querySelectorAll('.live-message')].some(node=>node.dataset.historyFinal!=='true')
      || [...sentMessages.values()].some(node=>node.dataset.sendState==='sending');
    const addNew=groups=>{
      messages.querySelector('.empty')?.remove();const added=new Set();
      for(const {after,items} of groups){
        const results=new Set(items.filter(item=>item.role==='tool').map(item=>item.tool_call_id));
        for(const row of messages.querySelectorAll('[data-open-call]')){
          if(!results.has(row.dataset.openCall))continue;
          const card=row.closest('.tool-activity');row.remove();refreshToolActivity(card);
          if(card.hidden && card!==after)card.remove();
        }
        const nodes=renderPage(items);
        if(nodes[0]?.matches('.tool-activity') && after?.matches('.tool-activity')){
          after.querySelector('.tool-rows').append(...nodes.shift().querySelector('.tool-rows').children);refreshToolActivity(after);
        }
        for(const node of nodes)added.add(node);
        if(after)after.after(...nodes);else messages.prepend(...nodes);
      }
      approvalHistoryAnchors=null;folds.refresh({older:added});reflowBackground();renderApprovals();
    };
    const addOutside=async(data,signal)=>{
      if(!current())return;
      showContinued(data.continued_in);
      if(gap || latestOf(data)===synced || unfinished())return;
      const read=query=>api.request(`/sessions/${encodeURIComponent(session.id)}/messages?${query}&turn_boundary=true`,{signal});
      const page=await read('latest=true');let {items=[],offset=0}=page,far=false;
      for(let pages=1;offset>0 && !saved.meets(items,ownTurn) && !far;pages++){
        const limit=Math.min(100,offset),earlier=pages<MAX_PAGES?await read(`limit=${limit}&offset=${offset-limit}`):null;
        if(earlier?.items?.length){items=[...earlier.items,...items];offset=earlier.offset ?? offset-limit;}else far=true;
      }
      // A run that started meanwhile comes first. The next check looks again.
      if(!current() || signal.aborted || unfinished())return;
      // From here on this check counts as done, so each new message is shown or the notice is.
      synced=latestOf(page);
      const missed=()=>{gap=true;keepPlace(messages,()=>messages.append(notice('history-gap','More new messages arrived than can be added here.','Reopen chat to see them',()=>openSession(session))));};
      if(far || saved.size() && items.length && !saved.meets(items,ownTurn)){missed();return;}
      try{
        // Settled copies above the reader go away here too, so the place is held around all of it.
        keepPlace(messages,()=>{
          settleSavedSend(items);joinBehind(items);
          const sent=new Map([...sentMessages.values()].map(node=>[node,node.sentAt]));
          const groups=saved.place(items,ownTurn,{first:offset,oldest:oldestOffset,sent,covers:inTurn});
          if(groups.length)addNew(groups);
        });
      }catch(error){missed();throw error;}
    };
    connection.messages(addOutside);showContinued(result.continued_in);
    // A queued message became a run on the server. Add what history has first: a
    // reader who was away may have missed whole turns. Then follow the run itself.
    let followed=result.run?.id ?? result.last_run?.id,following=false;
    showQueued=async id=>{
      if(!current() || following || id===followed || ownRuns.has(id) || unfinished())return;
      following=true;
      try{
        const data=await api.request(`/sessions/${encodeURIComponent(session.id)}/messages?latest=true&limit=1`);
        if(!current() || unfinished())return;
        await addOutside(data,new win.AbortController().signal);
        if(!current() || unfinished())return;
        const run=data.run;
        if(!run){if(data.last_run?.id===id)followed=id;return;}
        followed=run.id;if(savedRun(run) || liveRun(run) || ownRuns.has(run.id))return;
        messages.querySelector('.empty')?.remove();approvalHistoryAnchors=null;ran(run,run.input);
        keepPlace(messages,()=>messages.append(renderMessage({role:'user',content:run.input,timestamp:run.created_at,run_id:run.id,session_id:session.id,attachments:run.attachments}),...renderReminders(run)));
        void trackRun({...run,session_id:run.session_id || session.id},messages,composerAction,data.tool_replay);
      }catch(error){if(current() && error.status===401)expiredSession();}
      finally{following=false;}
    };
    void queue.refresh();
    loadTelemetry();
    content.classList.add('conversation');
    older=observeOlder(messages,{current,more:()=>oldestOffset>0,load:loadOlder,
      failed:error=>{if(error.status===401)expiredSession();else keepPlace(messages,()=>turnHint.before(olderNote));}});
    const priorExtras=stopExtras;stopExtras=()=>{queue.destroy();older.destroy();latest.destroy();folds.destroy();stopInitialRestoreWatch();priorExtras?.();};
    messages.scrollTop=marks?messages.scrollHeight-left:messages.scrollHeight;
    if(marks){initialScrollAway=true;place();}
    if(notificationTargetNode){
      notificationTargetNode.scrollIntoView?.({block:'center'});notificationTargetNode.focus();
    }else if(notificationTarget?.kind==='approval'){
      const card=[...approvalCards.values()].find(node=>node.dataset.approvalId===notificationTarget.approval_id);
      card?.scrollIntoView?.({block:'center'});card?.focus();
    }
    if(!result.run && result.last_run){composerAction.attach(result.last_run);noticeAnswer(result);}
    if(Object.hasOwn(result,'run')) {
      if(result.run) {
        messages.querySelector('.empty')?.remove();
        approvalHistoryAnchors=null;ran(result.run,result.run.input);
        messages.append(renderMessage({role:'user',content:result.run.input,timestamp:result.run.created_at,run_id:result.run.id,session_id:session.id,attachments:result.run.attachments}),...renderReminders(result.run));
        if(!notificationTarget && !marks)messages.scrollTop=messages.scrollHeight;
        const tracking=trackRun(result.run,messages,composerAction,result.tool_replay,{follow:shouldFollowInitialRestore,finish:finishInitialRestore});
        // The reader may have been inside the running turn, which is only drawn now.
        early?.reopen(messages);place();await tracking;
      } else if(result.last_run?.status==='unknown') {
        composerAction.set('unknown');
        inform('Outcome unknown. Check the session before submitting again; Hermes will not replay this action.',true);
      } else storage.set(key(`run:${session.id}`),null,true);
    } else {
      const runId=storage.get(key(`run:${session.id}`),true);
      if(runId) {try {
        const run=await api.request(`/runs/${encodeURIComponent(runId)}`);
        if(version===routeVersion)await trackRun(run,messages,composerAction,null,{follow:shouldFollowInitialRestore,finish:finishInitialRestore});
      }catch(error){if(version===routeVersion){if(error.status===401)expiredSession();else inform(errorMessage(error),true);}}}
    }
    // Accepted while this chat was opening, and not in the history that was read.
    if(current())for(const {attempt,run} of sendsOf(session.id,'accepted')){currentSends.accepted(attempt,run,false);endSend(attempt.idempotency_key);}
  }
  const finalStates = new Set(['completed','done','failed','cancelled','stopped','unknown']);
  async function trackRun(run,messages,composerAction,replay=null,initialRestore={}) {
    disconnect();
    const version=routeVersion,connection=headerState;
    const viewedSessionId=state.session.id;
    const sessionId=run.session_id || state.session.id;
    const atTail=()=>messages.scrollHeight-messages.scrollTop-messages.clientHeight<100 && !win.getSelection()?.toString();
    const followTail=()=>initialRestore.follow?.() ?? atTail();
    composerAction.attach?.(run);
    storage.set(key(`run:${sessionId}`),run.id,true);
    const output=h('div',{class:'message-body'});
    let tools=toolActivity();
    let splitTools=false;
    const commentaryIds=new Set();
    const publicText=data=>![data.channel,data.phase].some(value=>['analysis','reasoning'].includes(value)) && !['analysis','reasoning','reasoning_content'].some(key=>Object.hasOwn(data,key)) && typeof (data.text ?? data.delta)==='string' ? (data.text ?? data.delta) : '';
    // Streamed text stays raw until the run ends. Trailing blank lines wait out
    // of sight in heldBlank until more text follows them.
    let deltaChunks=[],heldBlank=[],snapshotText='',answer=null,answeredAt=null;
    const streamedText=()=>snapshotText+deltaChunks.map(chunk=>chunk.text).join('');
    const retainPublic=(text,time,chunks)=>{if(!text.trim())return;output.before(markHistoryNode(publicActivity(text,chunks,time),{timestamp:time,run_id:run.id,session_id:sessionId},sessionId));splitTools=true;};
    const flushPublic=()=>{if(output.textContent.trim()){retainPublic(streamedText(),output.dataset.historyTime===undefined?undefined:Number(output.dataset.historyTime),deltaChunks);output.textContent='';deltaChunks=[];heldBlank=[];snapshotText='';delete output.dataset.historyTime;}};
    // The finished answer reads the same as it does after reopening the chat.
    const showAnswer=text=>{
      answer=article.answerText=text;deltaChunks=[];heldBlank=[];snapshotText='';
      // Moved one by one: an answer can hold more blocks than a call takes arguments.
      const shown=answerBody(text,`journal:${run.id}:assistant`,viewedSessionId),rendered=shown.body;output.replaceChildren();
      while(rendered.firstChild)output.append(rendered.firstChild);
      output.classList.add('markdown');
      article.querySelector(':scope > .message-foot')?.remove();
      if(text.trim())output.after(answerFoot(answeredAt,copyButton(shown.copy)));
    };
    const pendingTools=[];
    let currentStatus=run.status || 'submitted',stopPending=false;
    const stop=async()=>{
      if(version!==routeVersion || !article.isConnected || stopPending || !['queued','submitted','running','waiting_for_approval','waiting_for_clarification'].includes(currentStatus))return;
      clarificationRevision++;stopPending=true;composerAction.set('stopping');
      for(const item of clarificationRecords.values())
        if(item.status==='pending')renderClarification(item);
      try{
        const result=await api.request(`/runs/${encodeURIComponent(run.id)}/stop`,{method:'POST',body:{}});
        if(version!==routeVersion || finalStates.has(currentStatus) || !article.isConnected)return;
        apply({...result,status:result.status || 'stopping'});
        inform('Stop requested. This does not undo actions that have already started.');
      }catch(error){
        if(version!==routeVersion || finalStates.has(currentStatus) || !article.isConnected)return;
        stopPending=false;composerAction.set(currentStatus,stop);
        for(const item of clarificationRecords.values())
          if(item.status==='pending')renderClarification(item);
        throw error;
      }
    };
    const article=h('article',{class:'message assistant-message live-message','data-history-run':run.id,'data-history-session':run.session_id},h('div',{class:'message-author'},h('span',{class:'sr-only'},'Hermes')),tools,output);
    const clarificationOwner=state.user?.id;
    const clarificationCards=new Map(),clarificationTimes=new Map();
    const clarificationRecords=new Map();
    let currentClarificationQuestion=null,currentClarificationCreatedAt=null;
    let clarificationRevision=0,clarificationReconcileSequence=0;
    const clarificationSubmitting=new Set();
    const clarificationRetryTimes=new Map();
    let clarificationAvailable=false,clarificationUnavailable=false;
    const renderClarification=data=>{
      if(!data || data.run_id!==run.id || data.session_id!==sessionId
          || typeof data.question_id!=='string' || !/^[a-f0-9]{32}$/.test(data.question_id)
          || typeof data.question!=='string' || !data.question.trim()
          || !['pending','sending','answered','cancelled','expired','unknown'].includes(data.status)
          || !Number.isFinite(data.updated_at))return;
      const previous=clarificationTimes.get(data.question_id);
      if(Number.isFinite(previous?.updated_at)
          && (previous.updated_at>data.updated_at
              || previous.updated_at===data.updated_at
                  && ['answered','cancelled','expired','unknown'].includes(previous.status)
                  && data.status==='pending'))return;
      const followTail=messages.scrollHeight-messages.scrollTop-messages.clientHeight<100
        && !win.getSelection()?.toString();
      clarificationTimes.set(data.question_id,{updated_at:data.updated_at,status:data.status});
      clarificationRecords.set(data.question_id,data);
      let card=clarificationCards.get(data.question_id);
      if(!card){
        flushPublic();
        card=h('section',{class:'clarification-card','data-clarification-id':data.question_id,'aria-labelledby':`clarification-title-${data.question_id}`});
        clarificationCards.set(data.question_id,card);output.before(card);
      }
      const heading=h('h3',{id:`clarification-title-${data.question_id}`},'Question');
      const question=h('p',{class:'clarification-question'},data.question);
      let body;
      if(data.status==='pending' && clarificationAvailable && !stopPending
          && currentStatus==='waiting_for_clarification'
          && currentClarificationQuestion===data.question_id){
        const form=h('form',{class:'clarification-form',onsubmit:event=>{event.preventDefault();void sendClarification(data,form,submit,feedback);}});
        const inputs=[];
        let otherInput=null,otherText=null,freeText=null;
        if(Array.isArray(data.choices) && data.choices.length){
          const fieldset=h('fieldset',{class:'clarification-options'});
          fieldset.append(h('legend',{},data.multi_select?'Select one or more answers':'Choose an answer'));
          for(const [index,choice] of data.choices.entries()){
            if(typeof choice!=='string' || !choice.trim() || choice.length>512)continue;
            const input=h('input',{type:data.multi_select?'checkbox':'radio',
              name:`clarification-${data.question_id}`,value:choice});
            inputs.push(input);
            fieldset.append(h('label',{class:'clarification-option'},input,
              h('span',{},choice),index===0?h('span',{class:'clarification-recommended'},'Recommended'):null));
          }
          const otherType=data.multi_select?'checkbox':'radio';
          otherInput=h('input',{type:otherType,name:`clarification-${data.question_id}`,
            value:'__other__'});
          if(!data.multi_select)inputs.push(otherInput);
          otherText=h('input',{type:'text',maxlength:32768,autocomplete:'off',
            'aria-label':'Other answer',placeholder:'Write another answer'});
          otherText.addEventListener('focus',()=>{otherInput.checked=true;});
          inputs.push(...(data.multi_select?[otherInput]:[]));
          fieldset.append(h('label',{class:'clarification-option'},otherInput,
            h('span',{},'Other'),otherText));
          form.append(fieldset);
        }else{
          freeText=h('textarea',{rows:2,maxlength:32768,
            'aria-label':'Your answer',placeholder:'Write your answer'});
          form.append(h('label',{class:'clarification-free-text'},h('span',{},'Your answer'),freeText));
        }
        const feedback=h('p',{class:'clarification-feedback',role:'status','aria-live':'polite'});
        const submit=button('Submit answer',null,'primary',{type:'submit'});
        form.append(submit,feedback);
        body=form;
        const sendClarification=async(item,currentForm,control,statusNode)=>{
          const selected=[...currentForm.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked')];
          let answer,other=false;
          if(freeText)answer=freeText.value.trim();
          else if(data.multi_select){
            const choices=selected.filter(input=>input!==otherInput).map(input=>input.value);
            if(otherInput.checked){const value=otherText.value.trim();if(value)choices.push(value);other=true;}
            answer=choices;
          }else{
            const choice=selected[0];
            if(choice===otherInput){answer=otherText.value.trim();other=true;}
            else answer=choice?.value;
          }
          if((typeof answer==='string' && !answer) || (Array.isArray(answer) && !answer.length)
              || answer===undefined || (typeof answer==='string' && answer.length>32768)
              || (Array.isArray(answer) && (answer.length>5 || answer.some(value=>value.length>32768)))){
            statusNode.textContent='Choose or enter an answer before submitting.';
            return;
          }
          if(other && !otherText.value.trim()){
            statusNode.textContent='Enter your other answer before submitting.';
            otherText.focus();return;
          }
          if(stopPending || currentStatus!=='waiting_for_clarification'
              || currentClarificationQuestion!==item.question_id)return;
          const answerRevision=++clarificationRevision;
          const sameRoute=()=>version===routeVersion && state.user?.id===clarificationOwner
            && state.session?.id===viewedSessionId && run.id===article.dataset.historyRun
            && article.isConnected;
          const answerStillCurrent=()=>sameRoute()
            && clarificationRevision===answerRevision && !stopPending
            && currentStatus==='waiting_for_clarification'
            && currentClarificationQuestion===item.question_id;
          clarificationSubmitting.add(item.question_id);
          for(const field of currentForm.elements)field.disabled=true;
          control.disabled=true;statusNode.textContent='Submitting answer…';
          try{
            const result=await api.request(`/runs/${encodeURIComponent(run.id)}/clarifications/${encodeURIComponent(item.question_id)}/answer`,
              {method:'POST',body:{answer,other}});
            if(!sameRoute())return;
            if(result?.question_id!==item.question_id || result?.run_id!==run.id
                || !['answered','unknown'].includes(result.status)
                || !Number.isFinite(result.updated_at))throw new Error('Clarification acknowledgement was invalid.');
            if(result.status==='answered'){
              const continuationIsCurrent=answerStillCurrent();
              renderClarification({...item,status:'answered',
                answer:result.answer ?? answer,other:typeof result.other==='boolean'?result.other:other,
                updated_at:result.updated_at});
              if(continuationIsCurrent){
                currentClarificationQuestion=null;
                currentClarificationCreatedAt=null;
                apply({status:'running'});connection?.run('running');
              }
            }else if(answerStillCurrent()){
              renderClarification({...item,status:'unknown',answer,other,
                updated_at:result.updated_at});
            }
          }catch(error){
            if(!sameRoute())return;
            if(error.status===401){expiredSession();return;}
            if(!answerStillCurrent())return;
            if(error.status===422 && error.message==='Invalid clarification answer'){
              for(const field of currentForm.elements)field.disabled=false;
              statusNode.textContent='That answer did not pass validation. Review your selections and Other text, then correct it here.';
              return;
            }
            if(error.status===503 && error.code==='clarification_not_sent'){
              clarificationUnavailable=true;
              for(const field of currentForm.elements)field.disabled=false;
              statusNode.textContent='Clarification is unavailable. This answer was not sent; your draft is retained. Retry only when clarification is available.';
              return;
            }
            if(error.status===409 || error.status===404){
              const reconciled=await reconcileClarifications({preserveQuestionId:item.question_id});
              if(!sameRoute() || clarificationRevision!==answerRevision || stopPending)return;
              if(reconciled?.status)apply({status:reconciled.status});
              const current=reconciled?.items?.find(value=>
                value.question_id===item.question_id);
              if(current?.status==='pending' && currentClarificationQuestion===item.question_id
                  && reconciled.available===true && reconciled.status==='waiting_for_clarification'
                  && !stopPending){
                for(const field of currentForm.elements)field.disabled=false;
                statusNode.textContent='Answer was not sent; this question is still waiting. Review your draft and submit again to retry.';
                return;
              }
              if(current?.status==='pending'){
                for(const field of currentForm.elements)field.disabled=false;
                control.disabled=true;
                statusNode.textContent='Answer was not sent. Clarification is unavailable or the current run no longer permits an answer; your draft is retained.';
                return;
              }
              if(!current){
                for(const field of currentForm.elements)field.disabled=false;
                control.disabled=true;
                statusNode.textContent='Answer was not sent, but the current question could not be verified. Your draft is retained; reopen this session to check.';
              }
              return;
            }
            renderClarification({...item,status:'unknown',answer,other,updated_at:item.updated_at+0.001});
          }finally{
            clarificationSubmitting.delete(item.question_id);
          }
        };
      }else{
        const labels={pending:'Waiting for an answer',sending:'Submitting answer…',
          answered:'Answered',cancelled:'Cancelled',expired:'Expired',
          unknown:'Answer status unknown'};
        body=h('div',{class:'clarification-state',role:'status','aria-live':'polite'},
          h('strong',{},labels[data.status] || 'Clarification unavailable'));
        if(data.status==='answered' && (typeof data.answer==='string' || Array.isArray(data.answer)))
          body.append(h('p',{class:'clarification-answer'},'Answer: ',
            Array.isArray(data.answer)?data.answer.join(', '):data.answer));
        if(['sending','unknown'].includes(data.status)
            && (typeof data.answer==='string' || Array.isArray(data.answer)))
          body.append(h('p',{class:'clarification-answer'},'Attempted answer: ',
            Array.isArray(data.answer)?data.answer.join(', '):data.answer));
        if(data.status==='sending')body.append(h('p',{},'Checking the answer acknowledgement. Do not submit again.'));
        if(data.status==='unknown')body.append(h('p',{},'The answer cannot be confirmed. Reopen the session to check; it will not be resent automatically.'));
        if(data.status==='expired')body.append(h('p',{},'The question expired before an answer was accepted.'));
        if(data.status==='cancelled')body.append(h('p',{},'The question was cancelled with the run.'));
        if(data.status==='pending' && clarificationAvailable)
          body.append(h('p',{},'This question is no longer current or the run cannot accept an answer.'));
        if(data.status==='pending' && clarificationUnavailable)
          body.append(h('p',{},'Clarification controls are unavailable. No answer was sent.'));
      }
      card.replaceChildren(heading,question,body);
      if(followTail)messages.scrollTop=messages.scrollHeight;
    };
    const reconcileClarifications=async({preserveQuestionId=null}={})=>{
      const revision=clarificationRevision;
      const sequence=++clarificationReconcileSequence;
      try{
        const result=await api.request(`/runs/${encodeURIComponent(run.id)}/clarifications`);
        if(version!==routeVersion || state.user?.id!==clarificationOwner
            || state.session?.id!==viewedSessionId || run.id!==article.dataset.historyRun
            || !article.isConnected || stopPending || clarificationRevision!==revision
            || sequence!==clarificationReconcileSequence
            || !Array.isArray(result?.items))return null;
        clarificationAvailable=result.available===true;
        clarificationUnavailable=!clarificationAvailable;
        const validStatuses=['queued','submitted','running','waiting_for_approval',
          'waiting_for_clarification','stopping','completed','done','failed',
          'cancelled','stopped','unknown'];
        const status=result.run_id===run.id && validStatuses.includes(result.status)
          ?result.status:null;
        if(status)currentStatus=status;
        const newestTime=Math.max(...result.items.map(item=>item.created_at)
          .filter(Number.isFinite));
        const newest=result.items.filter(item=>item.created_at===newestTime);
        currentClarificationQuestion=status==='waiting_for_clarification'
          && newest.length===1 && newest[0].status==='pending'
          ?newest[0].question_id:null;
        currentClarificationCreatedAt=currentClarificationQuestion
          ?newest[0].created_at:null;
        for(const item of result.items){
          const preservePending=item.status==='pending'
            && currentClarificationQuestion===item.question_id
            && status==='waiting_for_clarification' && clarificationAvailable
            && (item.question_id===preserveQuestionId
              || clarificationSubmitting.has(item.question_id));
          if(preservePending){
            clarificationTimes.set(item.question_id,{updated_at:item.updated_at,status:item.status});
            clarificationRecords.set(item.question_id,item);
            clarificationRetryTimes.set(item.question_id,item.updated_at);
          }else renderClarification(item);
        }
        if(!clarificationAvailable && currentStatus==='waiting_for_clarification'){
          const notice=h('section',{class:'clarification-card clarification-unavailable',role:'status'},
            h('strong',{},'Clarification unavailable'),
            h('p',{},'This native runtime cannot confirm or answer the pending question. No answer was sent.'));
          article.append(notice);
        }
        return {...result,status};
      }catch(error){
        if(version!==routeVersion || state.user?.id!==clarificationOwner
            || state.session?.id!==viewedSessionId || !article.isConnected
            || clarificationRevision!==revision
            || sequence!==clarificationReconcileSequence)return null;
        clarificationUnavailable=true;
        if(error.status===401)expiredSession();
        if(currentStatus==='waiting_for_clarification'){
          article.append(h('section',{class:'clarification-card clarification-unavailable',role:'status'},
            h('strong',{},'Clarification status unavailable'),
            h('p',{},'The pending question could not be verified. Reopen this session to check; no answer was sent.')));
        }
        return null;
      }
    };
    // An approval belongs at the step that asked for it. Its event marks that
    // step; a card found first by a status read takes the current step.
    const approvalSteps=new Map();
    const insertApproval=(card,place)=>{
      const follow=followTail(),focused=card.contains(doc.activeElement)?doc.activeElement:null;
      place();
      if(focused && doc.activeElement!==focused)focused.focus({preventScroll:true});
      if(follow)messages.scrollTop=messages.scrollHeight;
    };
    const endStep=()=>{if(article.dataset.historyFinal!=='true')flushPublic();splitTools=true;};
    const markApproval=id=>{
      if(typeof id!=='string' || !id || approvalSteps.has(id))return;
      const step=doc.createComment('approval'),card=[...article.children].find(node=>node.dataset.approvalId===id);
      approvalSteps.set(id,step);
      // Only cards still waiting for their own event may stand in between. A
      // recorded step, with or without its card yet, came before this one.
      let next=card?.nextSibling;while(next?.matches?.('.approval-card') && !approvalSteps.has(next.dataset.approvalId))next=next.nextSibling;
      // Nothing happened since the card took this step, so it need not move.
      if(card && next===output && !output.textContent.trim()){card.after(step);return;}
      const follow=!seeding && followTail();
      endStep();output.before(step);
      if(card)insertApproval(card,()=>step.after(card));
      if(follow)messages.scrollTop=messages.scrollHeight;
    };
    article.placeApproval=(card,item)=>{
      if(card.parentNode===article)return;
      const step=approvalSteps.get(item.id);
      if(step)insertApproval(card,()=>step.after(card));
      else insertApproval(card,()=>{endStep();output.before(card);});
    };
    article.backgroundPlaced=()=>{tools=[...article.children].filter(node=>node.matches('.tool-activity')).at(-1) || tools;splitTools=output.previousElementSibling!==tools;};
    article.prepareBackground=(time,fresh)=>{
      const crossing=Number.isFinite(time) && deltaChunks.some(chunk=>Number.isFinite(chunk.observed_at) && chunk.observed_at<=time) && deltaChunks.some(chunk=>Number.isFinite(chunk.observed_at) && chunk.observed_at>time);
      if(!finalStates.has(currentStatus) && (fresh || crossing))flushPublic();
    };
    const showSteps=following=>{
      composerAction.steps?.(article,following);
      composerAction.step?.(pendingTools.at(-1)?.el.querySelector('.tool-line').textContent || '');
    };
    composerAction.activity?.(node=>{const atBottom=followTail();flushPublic();output.before(node);splitTools=true;if(atBottom)messages.scrollTop=messages.scrollHeight;});
    const wasAtBottom=followTail();
    approvalHistoryAnchors=null;messages.append(article);
    if(wasAtBottom)messages.scrollTop=messages.scrollHeight;
    let seeding=true;
    const renderTool=data=>{
      const atBottom=!seeding && followTail();
      const name=data.name || data.tool || data.tool_name || 'Tool';
      const id=data.tool_call_id || data.toolCallId;
      const status=toolStatus(data);
      const index=pendingTools.findIndex(item=>id ? item.id===id : item.name===name);
      const summary=data.summary || (index>=0 && status!=='running' ? pendingTools[index].summary : '');
      const next=markHistoryNode(toolPreview({...data,summary}),{timestamp:data.observed_at,run_id:run.id,session_id:sessionId},sessionId);
      if(index>=0 && status!=='running') {
        const card=pendingTools[index].el.closest('.tool-activity');
        // A completion changes outcome, not the original receipt boundary.
        delete next.dataset.historyTime;for(const [key,value] of Object.entries(pendingTools[index].el.dataset))if(key.startsWith('history') || key==='stepEarlier')next.dataset[key]=value;
        pendingTools[index].el.replaceWith(next);pendingTools.splice(index,1);if(!seeding)refreshToolActivity(card);
      } else {
        flushPublic();
        if(splitTools){tools=toolActivity();output.before(tools);splitTools=false;}
        tools.querySelector('.tool-rows').append(next);
        if(status==='running')pendingTools.push({id,name,summary,el:next});
      }
      if(!seeding){refreshToolActivity(tools);showSteps(atBottom);}
      if(atBottom)messages.scrollTop=messages.scrollHeight;
    };
    const renderCommentary=data=>{
      const text=publicText(data);if(!text || (data.id && commentaryIds.has(data.id)))return;
      const atBottom=!seeding && followTail();
      flushPublic();retainPublic(text,data.observed_at);if(data.id)commentaryIds.add(data.id);
      if(!seeding)showSteps(atBottom);
      if(atBottom)messages.scrollTop=messages.scrollHeight;
    };
    const renderDelta=data=>{
      const text=publicText(data),blank=!text.trim(),first=!snapshotText && !deltaChunks.length;
      // Blank text before the first words only separates them from earlier steps.
      if(!text || first && blank)return;
      const atBottom=!seeding && followTail(),[start,end]=visibleRange(text),full=first?text.slice(start):text;
      if(first)markHistoryNode(output,{timestamp:data.observed_at,run_id:run.id,session_id:sessionId},sessionId);
      if(!blank){for(const held of heldBlank)held.node.data=held.full;heldBlank=[];}
      const node=doc.createTextNode(blank && heldBlank.length?'':text.slice(first?start:0,end));
      if(node.data!==full)heldBlank.push({node,full});
      deltaChunks.push({text,observed_at:data.observed_at,node});output.append(node);
      if(atBottom)messages.scrollTop=messages.scrollHeight;
    };
    const seeded=replay?.run_id===run.id && Array.isArray(replay.events) && Number.isSafeInteger(replay.cursor) && replay.cursor>=0;
    const replayCursor=seeded?replay.cursor:0;
    const steps=seeded && Array.isArray(replay.approval_steps)?replay.approval_steps.filter(step=>Number.isSafeInteger(step?.id) && step.id>0 && step.id<=replayCursor):[];
    const markApprovalsBefore=id=>{while(steps.length && steps[0].id<id)markApproval(steps.shift().approval_id);};
    if(seeded)for(const event of replay.events){
      if(!Number.isSafeInteger(event.id) || event.id<=0 || event.id>replayCursor || !event.data || typeof event.data!=='object')continue;
      markApprovalsBefore(event.id);
      const data={...event.data,observed_at:event.observed_at};
      if(event.name==='tool')renderTool(data);
      else if(event.name==='commentary')renderCommentary(data);
      else if(event.name==='delta')renderDelta(data);
      else if(event.name==='steering')composerAction.receive?.(event.data,true);
      else if(event.name==='clarification')renderClarification({...event.data,observed_at:event.observed_at});
    }
    markApprovalsBefore(Infinity);
    seeding=false;
    if(seeded){for(const card of article.querySelectorAll('.tool-activity'))refreshToolActivity(card);showSteps(true);composerAction.replayed?.(article);}
    approvalState?.run(run.id,sessionId);
    const apply=current=>{
      const statusChanged=current.status && current.status!==currentStatus;
      if(statusChanged)clarificationRevision++;
      const terminal=finalStates.has(current.status);
      // Finishing redraws the turn. A reader who is elsewhere keeps their place.
      // The run line goes or comes below, which changes the height of the messages.
      const atBottom=followTail(),release=terminal && !atBottom?composerAction.hold?.():null;
      // Without a recorded end, the answer has no time. The start is never shown as one.
      if(terminal && messageTime(current.updated_at))answeredAt=current.updated_at;
      currentStatus=current.status || currentStatus;
      if(statusChanged && (currentStatus==='stopping' || finalStates.has(currentStatus))){
        for(const item of clarificationRecords.values())
          if(item.status==='pending')renderClarification(item);
      }
      composerAction.set(stopPending && !finalStates.has(currentStatus)?'stopping':currentStatus,stop);
      connection?.run(current.status);
      if(current.status==='running')void approvalState?.reconcile();
      // Only a terminal output supersedes streamed text. Active snapshots may
      // carry stale output; committed Progress already lives outside this tail.
      if(current.output != null && (finalStates.has(current.status) || !deltaChunks.length)){
        if(finalStates.has(current.status))deferPublicTail(output,deltaChunks,current.updated_at,{run_id:run.id,session_id:sessionId});
        const text=typeof current.output==='string' ? current.output : JSON.stringify(current.output);
        if(finalStates.has(current.status))showAnswer(text);
        else{
          // Hold back the snapshot's own trailing blank lines too, so text that
          // streams after it keeps its paragraph break.
          snapshotText=text.trim()?text:'';
          const [start,end]=visibleRange(snapshotText),full=snapshotText.slice(start),node=doc.createTextNode(snapshotText.slice(start,end));
          heldBlank=node.data===full?[]:[{node,full}];output.replaceChildren(node);
        }
        delete output.dataset.historyTime;markHistoryNode(output,{timestamp:current.updated_at,run_id:run.id,session_id:sessionId},sessionId);
      }else if(finalStates.has(current.status))showAnswer(answer ?? streamedText());
      if(current.error)inform(typeof current.error==='string' ? current.error : 'The run failed.',true);
      if(finalStates.has(current.status)) {
        article.dataset.historyFinal='true';
        markSeen({id:run.id,status:current.status},version);
        approvalState?.finish(run.id,current.status);
        void composerAction.refresh?.();
        for(const item of pendingTools.splice(0)){
          const next=toolPreview({name:item.name,summary:item.summary,status:'unknown'});
          for(const [key,value] of Object.entries(item.el.dataset))if(key.startsWith('history'))next.dataset[key]=value;
          item.el.replaceWith(next);
        }
        for(const card of article.querySelectorAll('.tool-activity'))refreshToolActivity(card);
        composerAction.finished?.(article,{status:current.status,error:current.error,started:run.created_at,finished:current.updated_at,input:run.input},atBottom);
        disconnect();
        connection?.refresh();
        if(current.status==='unknown')inform('Outcome unknown. Check the session before submitting again; Hermes will not replay this action.',true);
        else storage.set(key(`run:${sessionId}`),null,true);
      }
      if(atBottom)messages.scrollTop=messages.scrollHeight;else release?.();
    };
    const reconciledClarifications=await reconcileClarifications();
    if(version!==routeVersion || state.user?.id!==clarificationOwner
        || state.session?.id!==viewedSessionId || run.id!==article.dataset.historyRun
        || !article.isConnected){
      initialRestore.finish?.();
      return;
    }
    if(reconciledClarifications?.status)
      run={...run,status:reconciledClarifications.status};
    apply(run);
    if(wasAtBottom && version===routeVersion && messages.isConnected && !win.getSelection()?.toString())messages.scrollTop=messages.scrollHeight;
    initialRestore.finish?.();
    if(finalStates.has(currentStatus))return;
    const events=win.EventSource ? new win.EventSource(`/hermes/app-api/runs/${encodeURIComponent(run.id)}/events`) : {addEventListener(){},close(){}};
    stream=events;
    const connectionNotice={};
    let previousNotice=null;
    const connectionInfo=(message,error)=>{
      if(noticeOwner!==connectionNotice)previousNotice={message:notice.textContent,error:notice.classList.contains('error'),owner:noticeOwner};
      inform(message,error,connectionNotice);
    };
    let timer=null,deadline=null,controller=null,disposed=false,polling=false,retryDelay=15000,errorRecoveryStarted=false;
    const wake=()=>{if(timer!==null)win.clearTimeout(timer);timer=null;void reconcile();};
    const visible=()=>{if(doc.visibilityState!=='hidden')wake();};
    win.addEventListener('pageshow',wake);win.addEventListener('focus',wake);doc.addEventListener('visibilitychange',visible);
    cancelTracking=()=>{disposed=true;controller?.abort();if(deadline!==null)win.clearTimeout(deadline);if(timer!==null)win.clearTimeout(timer);timer=null;win.removeEventListener('pageshow',wake);win.removeEventListener('focus',wake);doc.removeEventListener('visibilitychange',visible);};
    const schedule=(delay=retryDelay)=>{if(!disposed && timer===null)timer=win.setTimeout(reconcile,delay);};
    async function reconcile(){
      timer=null;
      if(disposed || version!==routeVersion || polling)return;
      polling=true;
      const token=connection?.token();
      controller=new win.AbortController();
      deadline=win.setTimeout(()=>controller?.abort(),10000);
      try {
        const current=await api.request(`/runs/${encodeURIComponent(run.id)}`,{signal:controller.signal});
        if(disposed || version!==routeVersion)return;
        if(current.id!==run.id || (current.session_id && current.session_id!==sessionId))throw new Error('Run identity mismatch.');
        // Fresh terminal reads still reconcile offline; newer events defer them to the next poll.
        const currentRevision=token===connection?.token();
        if(connection?.success(token))connection.run(current.status);
        if(currentRevision && ['queued','running','waiting_for_approval','waiting_for_clarification','stopping'].includes(current.status))
          void approvalState?.reconcile();
        if(currentRevision && (finalStates.has(current.status) || current.status==='stopping')) {recovered();apply(current);}
      } catch(error) {
        if(!disposed && version===routeVersion) {
          const currentRevision=token===connection?.token();
          connection?.failure(token);
          if(error.status===401)expiredSession();
          else if(error.status===404 && currentRevision){
            apply({status:'failed'});
            // Only a queued message that Hermes refused leaves no run. It never was a turn.
            const returned=run.idempotency_key?.startsWith('queue-');
            if(returned)for(const node of [...messages.children])if(node.dataset.historyRun===run.id)node.remove();
            inform(returned?'Hermes did not start this message. It is back in the queue.':'This run is no longer available. Check the session before sending again.',true);
          }
        }
      } finally {
        win.clearTimeout(deadline);deadline=null;controller=null;
        polling=false;retryDelay=Math.min(retryDelay*2,30000);schedule();
      }
    }
    const recovered=()=>{
      if(events===stream && noticeOwner===connectionNotice)inform(previousNotice?.message || '',previousNotice?.error || false,previousNotice?.owner ?? null);
      previousNotice=null;
    };
    events.onopen=()=>{if(events!==stream)return;connection?.success();connection?.refresh();recovered();};
    // Keep IDs with this rendered run, across EventSource reconnects, not across views.
    const renderedIds=new Set();
    const on=(name,fn)=>events.addEventListener(name,event=>{
      if(events!==stream || !event.data || (event.lastEventId && (renderedIds.has(event.lastEventId) || (Number.isSafeInteger(Number(event.lastEventId)) && Number(event.lastEventId)<=replayCursor))))return;
      try {
        const data=JSON.parse(event.data);
        connection?.success();recovered();
        fn(data);
        composerAction.background?.();
        if(event.lastEventId)renderedIds.add(event.lastEventId);
      }catch{inform('A live update could not be read. Reopen the session to check the saved result.',true);}
    });
    on('status',data=>{
      apply(data);
      if(data.status==='waiting_for_approval')void approvalState?.reconcile();
    });
    on('steering',data=>{composerAction.receive?.(data);void composerAction.refresh?.();});
    on('steer',data=>{composerAction.receive?.(data);void composerAction.refresh?.();});
    on('commentary',renderCommentary);
    on('delta',renderDelta);
    on('tool',renderTool);
    on('approval',data=>{
      if(data.run_id===undefined || data.run_id===run.id)markApproval(data.id);
      if(!approvalState?.event(data,run.id,sessionId))return;
      apply({status:'waiting_for_approval'});connection?.run('waiting_for_approval');if(data.id || data.request_id)void approvalState.reconcile();
    });
    on('clarification',data=>{
      if(data.run_id!==run.id || data.session_id!==sessionId
          || !Number.isFinite(data.updated_at))return;
      const previous=clarificationTimes.get(data.question_id);
      if(previous && (data.updated_at<previous.updated_at
          || data.updated_at===previous.updated_at && data.status!==previous.status))return;
      if(['pending','sending','unknown'].includes(data.status)
          && (data.updated_at<=clarificationRetryTimes.get(data.question_id)
            || clarificationSubmitting.has(data.question_id)
              && currentClarificationQuestion===data.question_id
              && currentStatus==='waiting_for_clarification' && !stopPending))return;
      clarificationRevision++;
      if(data.status==='pending'){
        const previousQuestion=currentClarificationQuestion;
        if(currentClarificationQuestion===data.question_id
            || currentClarificationQuestion===null
            || Number.isFinite(data.created_at)
                && Number.isFinite(currentClarificationCreatedAt)
                && data.created_at>currentClarificationCreatedAt){
          currentClarificationQuestion=data.question_id;
          currentClarificationCreatedAt=data.created_at;
        }else if(data.created_at===currentClarificationCreatedAt
            && currentClarificationQuestion!==data.question_id){
          currentClarificationQuestion=null;
          currentClarificationCreatedAt=null;
        }
        if(previousQuestion && previousQuestion!==currentClarificationQuestion){
          const previous=clarificationRecords.get(previousQuestion);
          if(previous?.status==='pending')renderClarification(previous);
        }
        apply({status:'waiting_for_clarification'});
        connection?.run('waiting_for_clarification');
      }
      renderClarification(data);
      if(data.status==='answered'){
        const continuationIsCurrent=!stopPending
          && currentStatus==='waiting_for_clarification'
          && currentClarificationQuestion===data.question_id;
        if(continuationIsCurrent){
          currentClarificationQuestion=null;
          currentClarificationCreatedAt=null;
          apply({status:'running'});
          connection?.run('running');
        }
      }else if(['cancelled','expired','unknown'].includes(data.status)
          && currentClarificationQuestion===data.question_id){
        currentClarificationQuestion=null;
        currentClarificationCreatedAt=null;
      }
    });
    on('done',data=>apply({...data,status:data.status || 'completed'}));
    on('error',data=>{apply({...data,status:'failed'});inform(data.message || data.error || 'The run failed.',true);});
    events.onerror=()=>{if(events===stream){
      connection?.failure(undefined,'reconnecting');
      connectionInfo('Live connection interrupted. Reconnecting to the same run; your message will not be sent again.',true);
      if(!errorRecoveryStarted){
        errorRecoveryStarted=true;
        if(!polling){if(timer!==null)win.clearTimeout(timer);timer=null;schedule(1000);}
      }
    }};
    if(!win.EventSource)connectionInfo('Live updates are unavailable. Checking the saved run automatically.',false);
    schedule();
  }
  let leftTimer=null,reader=null,closeDetails=null;
  function tickLeft() {
    const nodes=root.querySelectorAll('[data-expires-at],[data-started-at]');
    for(const node of nodes){const text=node.dataset.startedAt?timeSince(Number(node.dataset.startedAt)):timeLeft(Number(node.dataset.expiresAt));if(node.textContent!==text)node.textContent=text;}
    if(!nodes.length && leftTimer!==null){win.clearInterval(leftTimer);leftTimer=null;}
  }
  // The clock of the phone can be behind the server, so a run never starts in the future.
  const timeSince=started=>{const now=Date.now()/1000;return now-started<1?'0s':workedFor(started,now);};
  const everySecond=()=>{if(leftTimer===null)leftTimer=win.setInterval(tickLeft,1000);};
  function countUp(node,started) {
    if(!Number.isFinite(started)){delete node.dataset.startedAt;node.textContent='';return;}
    node.dataset.startedAt=String(started);node.textContent=timeSince(started);everySecond();
  }
  const countdown=item=>{
    everySecond();
    return h('time',{class:'approval-left','data-expires-at':String(item.expires_at)},timeLeft(item.expires_at));
  };
  const askedAgain=text=>[text.trimEnd(),'The approval request expired. Please ask me again.'].filter(Boolean).join('\n');
  // A command is long when its card cannot show all of it in 6 lines, at the width and
  // text size it really has. Only without a layout is that an estimate.
  const commandViews=new WeakMap(),resizedCommands=new Set();let fitFrame=0;
  const isLong=(pre,text)=>{
    const line=pre.getClientRects().length?parseFloat(win.getComputedStyle(pre).lineHeight):NaN;
    return line>0?Math.round(pre.scrollHeight/line)>6 || pre.scrollHeight>pre.clientHeight+1:commandLines(text)>6;
  };
  function fitCommands(nodes) {
    const cut=nodes.filter(pre=>pre.hasAttribute('data-cut'));
    // All reads together: a long chat is laid out once here, not once for each card.
    for(const pre of cut)pre.removeAttribute('data-cut');
    const long=nodes.map(pre=>isLong(pre,commandViews.get(pre).text));
    for(const pre of cut)pre.setAttribute('data-cut','');
    const changed=nodes.map((pre,i)=>[pre,long[i]]).filter(([pre,value])=>pre.hasAttribute('data-cut')!==value);
    const show=()=>{for(const [pre,value] of changed){pre.toggleAttribute('data-cut',value);commandViews.get(pre).show?.(value);}};
    const view=changed[0]?.[0].closest('.messages');if(view)keepPlace(view,show);else show();
    return long;
  }
  const commandSizes=win.ResizeObserver?new win.ResizeObserver(entries=>{
    for(const {target} of entries)resizedCommands.add(target);
    fitFrame ||= win.requestAnimationFrame(()=>{fitFrame=0;const nodes=[...resizedCommands].filter(pre=>pre.isConnected);resizedCommands.clear();fitCommands(nodes);});
  }):null;
  const watchedCommands=new Set();
  function fitCommand(pre,text,show) {commandViews.set(pre,{text,show});fitCommands([pre]);commandSizes?.observe(pre);watchedCommands.add(pre);}
  function dropCommand(pre) {if(pre){commandSizes?.unobserve(pre);resizedCommands.delete(pre);watchedCommands.delete(pre);}}
  function dropCommands() {for(const pre of [...watchedCommands])if(!side?.contains(pre))dropCommand(pre);}
  function approveControl(pre,text,approve,review) {
    const control=button('Approve once',()=>{
      // Measured again on the press, so a label that is out of date never approves hidden text.
      const asked=control.textContent,[long]=fitCommands([pre]);
      if(long || asked!=='Approve once')review();else approve();
    },'primary');
    fitCommand(pre,text,long=>{control.textContent=long?'Review command':'Approve once';});
    return control;
  }
  // The full command, with the only Approve button that a long command has.
  // It closes when the request behind it changes, so nobody approves other text.
  function openReader({key,item,command,approve,deny}) {
    reader?.close(false);
    const words=approvalWords(item),payload=h('pre',{class:'review-payload',tabindex:'0',role:'region','aria-label':'Full command'},command),entry={key,command};
    const choose=fn=>()=>{entry.close();fn();};
    entry.close=openSheet('Review command',close=>[
      h('div',{class:'approval-tag'},h('span',{},'Approval required'),Number.isFinite(item.expires_at)?countdown(item):null),
      h('h2',{},words.title),words.why?h('p',{class:'approval-why'},words.why):null,payload,
      h('div',{class:'actions'},button('Approve once',choose(approve),'primary'),button('Deny',choose(deny),'secondary'),button('Close',()=>close(),'quiet'))],
      ()=>{if(reader===entry)reader=null;},payload);
    reader=entry;
  }
  // Focus stays inside a sheet and returns to the control that opened it.
  function openSheet(label,nodes,closed,focus) {
    const previous=doc.activeElement,shell=root.querySelector('.app-shell');let open=true;
    const close=(restore=true)=>{
      if(!open)return;open=false;overlay.remove();shell?.removeAttribute('inert');closed?.();
      if(restore && previous?.isConnected)previous.focus({preventScroll:true});
    };
    const dialog=h('section',{class:'dialog sheet',role:'dialog','aria-modal':'true','aria-label':label},...nodes(close)),overlay=h('div',{class:'dialog-overlay sheet-overlay'},dialog);
    overlay.addEventListener('click',event=>{if(event.target===overlay)close();});
    overlay.addEventListener('keydown',event=>{
      if(event.key==='Escape'){event.preventDefault();close();}
      if(event.key==='Tab'){const controls=[...dialog.querySelectorAll('button,[tabindex="0"]')].filter(node=>!node.disabled),first=controls[0],last=controls.at(-1);
        if(event.shiftKey && doc.activeElement===first){event.preventDefault();last.focus();}else if(!event.shiftKey && doc.activeElement===last){event.preventDefault();first.focus();}}
    });
    shell?.setAttribute('inert','');root.append(overlay);(focus || dialog.querySelector('button'))?.focus({preventScroll:true});return close;
  }
  function renameSession(session) {
    const version=routeVersion,owner=state.user?.id,previous=doc.activeElement,connection=headerState;
    const current=()=>version===routeVersion && owner===state.user?.id && state.session===session && overlay.isConnected;
    const close=()=>{overlay.remove();if(previous?.isConnected)previous.focus();};
    const input=h('input',{name:'title',value:session.title || '',required:true,maxlength:200,'aria-label':'Title'});
    const error=h('p',{class:'inline-error',role:'alert',hidden:true});
    const save=h('button',{type:'submit',class:'primary'},'Save title');
    const form=h('form',{class:'stack',onsubmit:async e=>{
      e.preventDefault();if(save.disabled || !current())return;
      const title=input.value.trim();if(!title || title.length>200){error.hidden=false;error.textContent='Enter a title between 1 and 200 characters.';return;}
      save.disabled=true;error.hidden=true;
      connection?.rename(true);
      try{
        const result=await api.request(`/sessions/${encodeURIComponent(session.id)}`,{method:'PATCH',body:{title}});
        if(!current())return;
        if(result.id!==session.id || !result.title?.trim())throw new Error('The saved title could not be confirmed. Please try again.');
        session.title=result.title;
        const heading=content.querySelector('.conversation-head h1');heading.textContent=result.title;heading.title=result.title;close();listChanged?.(true);
      }catch(reason){if(current()){if(reason.status===401){close();expiredSession();return;}error.hidden=false;error.textContent=errorMessage(reason);}}
      finally{connection?.rename(false);save.disabled=false;}
    }},h('h2',{},'Rename session'),h('label',{class:'field'},h('span',{},'Title'),input),error,h('div',{class:'actions'},button('Cancel',close),save));
    const dialog=h('section',{class:'dialog',role:'dialog','aria-modal':'true','aria-label':'Rename session'},form);
    const overlay=h('div',{class:'dialog-overlay','data-rename-dialog':true},dialog);
    overlay.addEventListener('keydown',event=>{
      if(event.key==='Escape'){event.preventDefault();close();}
      if(event.key==='Tab'){const controls=[...dialog.querySelectorAll('input,button')].filter(el=>!el.disabled),first=controls[0],last=controls.at(-1);if(event.shiftKey && doc.activeElement===first){event.preventDefault();last.focus();}else if(!event.shiftKey && doc.activeElement===last){event.preventDefault();first.focus();}}
    });
    root.append(overlay);input.focus();input.select();
  }
  function toolStatus(data) {
    const status=String(data.status || data.event?.replace(/^tool\./,'') || '').toLowerCase();
    if(data.error || data.is_error || ['failed','error'].includes(status))return 'failed';
    if(['success','succeeded','ok'].includes(status) || (status==='completed' && data.error===false))return 'success';
    if(['started','running','working','pending'].includes(status))return 'running';
    if(['completed','done'].includes(status))return 'completed';
    if(['cancelled','stopped'].includes(status))return 'cancelled';
    if(status==='mixed')return 'mixed';
    return 'unknown';
  }
  function toolPreview(data) {
    const status=toolStatus(data);
    const name=toolName(data),{what,output}=toolWords(data);
    const words=data.kind==='delegation'?{verb:'Subagent result',what,note:stepWords({name,status}).note}:stepWords({name,detail:what,status});
    const symbol=status==='running'?statusSymbol(status):icon(['success','completed'].includes(status)?'check':'skip');
    return h('div',{class:'tool-preview','data-status':status,'data-tool':name},h('span',{class:'tool-status-symbol','aria-hidden':'true'},symbol),
      // Only the command or the output is cut when it is long, never how the step ended.
      h('span',{class:'tool-line'},words.what?h('span',{class:'tool-words'},words.verb,' ',h('em',{class:'tool-summary'},words.what)):words.verb,words.note?h('span',{class:'tool-note'},` (${words.note})`):null,
        // Without a recorded line, the result says what the step was about.
        output?h('span',{class:'tool-words'},': ',h('em',{class:'tool-summary'},output)):null));
  }
  // The steps between two notes. Background results can split them.
  function toolActivity(items=[]) {
    return h('div',{class:'tool-activity',hidden:!items.length},h('div',{class:'tool-rows'},...items.map(toolPreview)));
  }
  function refreshToolActivity(card) {card.hidden=!card.querySelector('.tool-preview');}
  function deferPublicTail(carrier,chunks,finalTime,identity) {
    // Not a disclosure until an exact-origin receipt proves a pre-final prefix.
    // No clock fallback, partial truncation, payload metadata or reasoning fields.
    let size=0;
    if(!Number.isFinite(finalTime) || !Array.isArray(chunks) || !chunks.length || chunks.length>8192 ||
       chunks.some((chunk,i)=>!chunk || typeof chunk.text!=='string' || (size+=chunk.text.length)>262144 ||
         !Number.isFinite(chunk.observed_at) || chunk.observed_at>finalTime || i>0 && chunk.observed_at<chunks[i-1].observed_at))return;
    let parts=chunks.map(({text,observed_at})=>({text,observed_at}));
    carrier.retainHistoryBefore=time=>{
      if(!Number.isFinite(time) || time>=finalTime)return null;
      const end=parts.findIndex(chunk=>chunk.observed_at>time),count=end<0?parts.length:end;
      if(!count)return null;
      const prefix=parts.splice(0,count),text=prefix.map(chunk=>chunk.text).join('');
      if(!text.trim())return null;
      const {observed_at}=prefix.find(chunk=>chunk.text.trim());
      const progress=markHistoryNode(publicActivity(text,prefix,observed_at),{...identity,observed_at},identity.session_id);
      carrier.before(progress);return progress;
    };
  }
  function publicActivity(text,chunks,time) {
    const card=h('div',{class:'activity-summary'},renderMarkdown(doc,text));
    // Delta runs stay compact, retaining receipt-level boundaries for a later
    // background arrival. Only known boundaries split disclosures, never tokens.
    const trusted=Array.isArray(chunks) && chunks.length && chunks.every(chunk=>chunk?.node instanceof win.Text);
    if(chunks!==undefined)card.dataset.historyIncomplete='true';
    let chunkLength=0;
    if(Array.isArray(chunks) && chunks.length && (trusted || chunks.length<=8192) && chunks.every(chunk=>chunk && typeof chunk.text==='string' && (chunkLength+=chunk.text.length)<=text.length) && chunks.map(chunk=>chunk.text).join('')===text){
      let parts=chunks.map(chunk=>({text:chunk.text,observed_at:chunk.observed_at,node:trusted?chunk.node:doc.createTextNode(chunk.text)}));
      const body=h('div',{class:'markdown'});body.style.whiteSpace='pre-wrap';
      for(const chunk of parts)body.append(chunk.node);
      card.querySelector('.markdown').replaceWith(body);
      const visible=chunk=>chunk.text.trim();
      // Blank lines at the edges only separated this text from its neighbours.
      // Drop them from view and from the receipts that place other results.
      const trimEdges=()=>{
        const first=parts.findIndex(visible),last=parts.findLastIndex(visible);if(first<0)return;
        for(const chunk of [...parts.slice(0,first),...parts.slice(last+1)])chunk.node.remove();
        parts=parts.slice(first,last+1);
        parts.forEach((chunk,i)=>{
          const [start,end]=visibleRange(chunk.text),shown=chunk.text.slice(i===0?start:0,i===parts.length-1?end:undefined);
          if(chunk.node.data!==shown)chunk.node.data=shown;
        });
      };
      const refresh=()=>{trimEdges();
        delete card.dataset.historyTime;if(Number.isFinite(parts[0]?.observed_at))card.dataset.historyTime=String(parts[0].observed_at);
        card.dataset.historyIncomplete=String(parts.some((chunk,i)=>!Number.isFinite(chunk.observed_at) || i>0 && chunk.observed_at<parts[i-1].observed_at));};
      refresh();
      card.splitHistoryAt=time=>{
        // Missing/nonmonotonic receipts cannot prove a split. Keep native order.
        if(!Number.isFinite(time) || parts.some((chunk,i)=>!Number.isFinite(chunk.observed_at) || i && chunk.observed_at<parts[i-1].observed_at))return null;
        const index=parts.findIndex(chunk=>chunk.observed_at>time);if(index<=0)return null;
        const laterParts=parts.splice(index),{observed_at}=laterParts.find(visible),later=publicActivity(laterParts.map(chunk=>chunk.text).join(''),laterParts,observed_at);
        Object.assign(later.dataset,card.dataset);later.dataset.historyTime=String(observed_at);
        refresh();card.after(later);return later;
      };
    }
    return card;
  }
  // The part of a text between its outer blank lines. Spaces on a line stay.
  function visibleRange(text) {
    const start=text.slice(0,text.length-text.trimStart().length).lastIndexOf('\n')+1;
    const last=text.trimEnd().length,blank=text.indexOf('\n',last);
    return [start,blank<0?text.length:blank];
  }
  function guidanceLabel(status){return status==='accepted_unconfirmed'?'Accepted · delivery unconfirmed':status==='not_delivered'?'Not delivered':'Delivery unknown';}
  function copyButton(text) {
    return button(icon('copy'),e=>action(e.currentTarget,async()=>{if(!win.navigator.clipboard)throw new Error('Copy is unavailable in this browser. Select the text to copy it.');await win.navigator.clipboard.writeText(text);inform('Copied to clipboard.');}),'quiet message-copy',{'aria-label':'Copy message',title:'Copy message'});
  }
  // One saved answer: its text with pictures, and what its Copy button gives.
  // `message` is the ID under which the server can find the same text again.
  let closeImage=null;
  const imageNote=()=>h('span',{class:'model-image-note caption',role:'status'},'This image is not available.');
  function answerBody(text,message,sessionId) {
    const show=(source,label)=>{
      if(!source)return imageNote();
      const image=h('img',{src:source,alt:label || 'Image from Hermes',loading:'lazy',decoding:'async'});
      const frame=h('button',{type:'button',class:'model-image','aria-label':label?`Open image: ${label}`:'Open image'},image);
      frame.addEventListener('click',()=>{closeImage?.(false);closeImage=openImage({doc,root,h,icon,source,label,opener:frame,note:imageNote});});
      image.addEventListener('error',()=>{
        const messages=frame.closest('.messages'),change=()=>frame.replaceWith(imageNote());
        if(messages)keepPlace(messages,change);else change();
      },{once:true});
      return frame;
    };
    const address=index=>message==null?null:`${BASE}app-api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(message)}/images/${index}`;
    const images=messageImages(text,{address,show}),body=renderMarkdown(doc,text,images);
    return {body,copy:images.copyText()};
  }
  function renderMessage(message) {
    if(!['user','assistant','tool'].includes(message.role) || ['analysis','reasoning'].includes(message.channel))return doc.createDocumentFragment();
    if(message.role==='tool') {
      const processName=message.kind==='context_compression' ? (message.name==='Runtime reminders'?'Runtime reminders':'Context compression') : message.kind==='runtime_notice' && message.name==='Tool limit reached' && message.status==='completed' ? 'Tool limit reached' : null;
      if(processName && typeof message.content==='string') {
        return h('details',{class:`${message.kind==='context_compression' ? 'context-compression' : 'runtime-notice'} process-history`,'data-status':message.status},h('summary',{},disclosure(),h('strong',{},processName),h('span',{class:'caption'},'Completed'),messageTime(message.timestamp)),renderMarkdown(doc,message.content));
      }
      if(message.kind==='delegation' && typeof message.content==='string' && message.content.trim()) {
        return h('details',{class:'delegation-result'},h('summary',{},disclosure(),toolPreview({...message,name:'Subagent result'}),messageTime(message.timestamp)),renderMarkdown(doc,message.content));
      }
      return toolActivity([message]);
    }
    if(message.role==='assistant' && message.kind==='clarification'){
      const labels={pending:'Pending',sending:'Submitting answer',answered:'Answered',
        cancelled:'Cancelled',expired:'Expired',unknown:'Answer status unknown'};
      const card=h('section',{class:'clarification-card clarification-history'},
        h('h3',{},'Question'),h('p',{class:'clarification-question'},message.content),
        h('p',{class:'clarification-state'},labels[message.clarification_status] || 'Clarification'),
        message.clarification_status==='answered' && (typeof message.clarification_answer==='string'
          || Array.isArray(message.clarification_answer))
          ? h('p',{class:'clarification-answer'},'Answer: ',
              Array.isArray(message.clarification_answer)
                ? message.clarification_answer.join(', '):message.clarification_answer)
          : null);
      if(['sending','unknown'].includes(message.clarification_status)
          && (typeof message.clarification_answer==='string' || Array.isArray(message.clarification_answer)))
        card.append(h('p',{class:'clarification-answer'},'Attempted answer: ',
          Array.isArray(message.clarification_answer)
            ? message.clarification_answer.join(', '):message.clarification_answer));
      card.append(messageTime(message.timestamp));
      return card;
    }
    const text=typeof message.content==='string' ? message.content : message.content == null ? '' : JSON.stringify(message.content);
    const tools=(message.tool_calls || []).map(tool=>({...tool,name:tool.function?.name || tool.name}));
    const attached=Array.isArray(message.attachments) ? message.attachments.slice(0,MAX_ATTACHMENTS) : [];
    const attachments=attached.filter(item=>item?.kind!=='file'),files=attached.filter(item=>item?.kind==='file').map(item=>{
      const expired=item.status==='expired',known=/^[a-f0-9]{32}$/.test(item.id);
      if(!known || expired)return fileChip({h,icon},{...item,expired});
      const from=message.session_id || state.session?.id || '';
      return fileChip({h,icon},item,linksTrap(win)?{open:name=>fileOpener.open(attachmentPath(from,'file',item.id),name)}:{href:attachmentURL(from,'file',item.id)});
    });
    const photos=h('div',{class:'message-photos','aria-label':'Attached photos'});
    for(const item of attachments){
      if(!item || typeof item.id!=='string' || !/^[a-f0-9]{32}$/.test(item.id) || item.status==='expired'){
        photos.append(h('p',{class:'expired-photo caption',role:'status'},'Photo expired; message text is still available.'));
        continue;
      }
      const source=attachmentURL(message.session_id || state.session?.id || '','photo',item.id);
      const image=h('img',{src:source,alt:'Attached photo',loading:'lazy'});
      image.addEventListener('error',()=>image.replaceWith(h('p',{class:'expired-photo caption',role:'status'},'Photo expired or unavailable; message text is still available.')),{once:true});
      photos.append(image);
    }
    const gallery=attachments.length?photos:null,fileList=files.length?h('div',{class:'message-files','aria-label':'Attached files'},...files):null;
    if(!text.trim() && message.role==='assistant' && tools.length)return toolActivity(tools);
    if(!text.trim() && !tools.length && !gallery && !fileList)return doc.createDocumentFragment();
    if(message.role==='assistant' && message.channel==='commentary'){const progress=publicActivity(text,message.timed_chunks,Object.hasOwn(message,'timestamp')?message.timestamp:message.observed_at);if(tools.length)progress.append(toolActivity(tools));return progress;}
    const answer=message.role==='assistant' && text.trim()?answerBody(text,message.id,message.session_id || state.session?.id || ''):null;
    const copy=message.role==='assistant' ? copyButton(answer?.copy ?? text) : null;
    const node=h('article',{class:`message ${message.role === 'user' ? 'user-message' : 'assistant-message'}`},h('div',{class:'message-author'},h('span',{class:'sr-only'},message.role === 'user' ? 'You' : 'Hermes'),message.role==='assistant'?null:messageTime(message.timestamp)),
      answer?.body ?? (text.trim()?renderMarkdown(doc,text):null),gallery,fileList,tools.length ? toolActivity(tools) : null,message.role==='assistant'?answerFoot(message.timestamp,copy):null);
    if(message.role==='user' && message.kind==='guidance' && message.run_id && message.idempotency_key){
      node.dataset.guidanceRun=message.run_id;node.dataset.guidanceKey=message.idempotency_key;
      if(message.steering_id){node.dataset.guidanceId=message.steering_id;node.id=`journal:${message.run_id}:steering:${message.steering_id}`;}
      node.append(h('small',{class:'guidance-status caption',role:'status'},guidanceLabel(message.steering_status)));
    }
    return markHistoryNode(node,message,message.session_id);
  }
  async function start() {
    if(destroyed)return;
    disconnect();leaveConversation();leavePage();pageVersion++;releasePresenceIdentity();const version=++routeVersion;
    try {
      const data=await api.request('/auth/me');
      if(destroyed || version!==routeVersion)return;
      await preparePresenceIdentity(data,()=>!destroyed && version===routeVersion);
      if(destroyed || version!==routeVersion)return;
      if(state.user?.id!==data.user.id){authGeneration++;state.kind='chats';state.query='';state.searchOpen=false;state.offset=0;state.session=null;memory.clear();drafts.clear();draftOf.clear();attempts.clear();clearSends();}
      state.user=data.user;shell();renewPush();
      const params=new URL(win.location.href).searchParams;
      const notification=params.get('notification') || params.get('inbox');
      if(notification && validNotificationId(notification)){
        const targetParam=params.get('notification')?'notification':'inbox',owner=state.user.id;
        const fallbackView=params.has('inbox')?'inbox':'chats';
        const targetCurrent=()=>{
          if(destroyed || version!==routeVersion || owner!==state.user?.id)return false;
          const currentParams=new URL(win.location.href).searchParams;
          return targetParam==='notification'
            ? currentParams.get('notification')===notification
            : !currentParams.get('notification') && currentParams.get('inbox')===notification;
        };
        let notificationRead=null;
        const showNotificationRetry=()=>{
          let retry;
          retry=button('Retry notification',()=>{
            if(!targetCurrent() || !retry.isConnected || retry.disabled || notificationRead)return;
            retry.disabled=true;
            void readNotificationTarget();
          },'secondary',{disabled:true});
          (root.querySelector('.notification-target-retry')?.parentElement || content).replaceChildren(h('section',{class:'card stack notification-target-retry',role:'status'},
            h('h1',{},'Notification could not be opened'),
            h('p',{},'Hermes could not load this notification. No approval or request was sent.'),
            retry));
        };
        const readNotificationTarget=()=>{
          if(notificationRead)return notificationRead;
          const pending=(async()=>{
            let target;
            try{target=await api.request(`/inbox/${encodeURIComponent(notification)}/target`);}
            catch(error){
              if(!targetCurrent())return;
              if(error.status===401){expiredSession();return;}
              if(transientReadFailure(error)){showNotificationRetry();return;}
              await navigate(fallbackView);
              inform('This notification is no longer available.',true);
              return;
            }
            if(!targetCurrent())return;
            if(['request','approval'].includes(target?.kind)
                && typeof target.session_id==='string' && target.session_id.length<=256
                && typeof target.run_id==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(target.run_id)
                && (target.kind!=='approval' || target.run_session_id===undefined
                    || typeof target.run_session_id==='string')){
              await openSession({id:target.session_id},{...target,notification_id:notification});
              return;
            }
            await navigate('inbox');
          })();
          notificationRead=pending;
          const release=()=>{
            if(notificationRead!==pending)return;
            notificationRead=null;
            if(!targetCurrent())return;
            const retry=root.querySelector('.notification-target-retry button');
            if(retry)retry.disabled=false;
          };
          void pending.then(release,release);
          return pending;
        };
        if(wide)void navigate('chats',{quiet:true});
        await readNotificationTarget();
        return;
      }
      await navigate(params.has('inbox')?'inbox':'chats');
    }
    catch(error) { if(destroyed || version!==routeVersion)return;state.user = null; showAuth(); if (error.status !== 401) inform(errorMessage(error),true); }
  }
  await start();
  return {state,start,destroy(){destroyed=true;win.clearInterval(leftTimer);commandSizes?.disconnect();win.cancelAnimationFrame?.(fitFrame);reader?.close(false);closeDetails?.(false);win.removeEventListener('popstate',onBack);wideScreen?.removeEventListener?.('change',onWidth);routeVersion++;pageVersion++;disconnect();leaveConversation();leavePage();memory.clear();releasePresenceIdentity();}};
}
