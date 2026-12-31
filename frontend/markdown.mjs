// A Markdown subset for answers. Untrusted text never reaches an HTML parser:
// every node is created here and every string becomes a text node.
// Each scan moves forward only, and nesting is capped, so time stays linear.
const MAX_BLOCK_DEPTH=8, MAX_OPEN_MARKS=64;
const SPECIAL=/[\\`*_~[\n]|https?:\/\/|MEDIA:/gi;
const ESCAPABLE=/[\\`*_~[\](){}#+\-.!|<>]/;
const URL_END=/[\s<>"`\u3000-\u303f\uff00-\uffef]/;
const LIST_ITEM=/^( *)([-*+]|\d{1,9}[.)])(?: +|$)/;
const space=char=>char===undefined || /\s/.test(char);
const punctuation=char=>char!==undefined && /[\p{P}\p{S}]/u.test(char);

function safeLink(value) {
  try {const url=/^https?:\/\//i.test(value)?new URL(value):null;return !!url && ['https:','http:'].includes(url.protocol) && !url.username && !url.password;}
  catch{return false;}
}

// `images` comes from messageImages() for text that may show pictures.
export function renderMarkdown(doc, source, images=null) {
  const root=doc.createElement('div');root.className='markdown';
  const element=(name,text)=>{const el=doc.createElement(name);if(text!=null)el.textContent=text;return el;};
  const link=(href,fill)=>{const a=element('a');a.href=href;a.rel='noopener noreferrer';a.target='_blank';fill(a);return a;};

  // Inline text becomes tokens, then marks are paired, then nodes are built once.
  function inline(parent,text,links=true) {
    const tokens=[];
    let from=0,at=0,runs=null,parens=null,close=-2;
    const literal=end=>{if(end>from)tokens.push({text:text.slice(from,end)});};
    const push=(end,token)=>{literal(at);tokens.push(token);from=at=end;};
    // Pair equal backtick runs once, from the right. An escaped first backtick
    // leaves a shorter run, so index that start too.
    const codeEnd=start=>{
      if(!runs){
        runs=new Map();const next=new Map(),found=[...text.matchAll(/`+/g)];
        for(let i=found.length-1;i>=0;i--){
          const {index,0:run}=found[i],size=run.length;
          runs.set(index,{size,end:next.get(size)});
          if(size>1)runs.set(index+1,{size:size-1,end:next.get(size-1)});
          next.set(size,index);
        }
      }
      return runs.get(start);
    };
    // Match parentheses once; an address holds no spaces.
    const targetEnd=start=>{
      if(!parens){
        parens=new Map();let open=[];
        for(const {index,0:found} of text.matchAll(/[()\s]/g)){
          if(found==='(')open.push(index);
          else if(found!==')')open=[];
          else if(open.length)parens.set(open.pop(),index);
        }
      }
      return parens.get(start);
    };
    // Every '[' before one ']' shares a single search for it.
    const labelEnd=start=>close!==-1 && close<start?close=text.indexOf(']',start):close;
    while(at<text.length) {
      SPECIAL.lastIndex=at;const found=SPECIAL.exec(text);
      if(!found)break;
      at=found.index;const char=text[at];
      if(char==='\\') {
        if(text[at+1]==='\n')push(at+2,{br:true});
        else if(ESCAPABLE.test(text[at+1] || ''))push(at+2,{text:text[at+1]});
        else at++;
      } else if(char==='\n') {
        let end=at;while(end>from && text[end-1]===' ')end--;
        const hard=at-end>1,next=at+1;at=end;push(next,hard?{br:true}:{text:'\n'});
      } else if(char==='`') {
        const {size,end}=codeEnd(at);
        if(end===undefined){at+=size;continue;}
        let code=text.slice(at+size,end);images?.code(code);code=code.replace(/\n/g,' ');
        if(code.startsWith(' ') && code.endsWith(' ') && code.trim())code=code.slice(1,-1);
        push(end+size,{node:element('code',code)});
      } else if(char==='[') {
        const picture=at>from && text[at-1]==='!',stop=links || picture?labelEnd(at):-1;
        const end=stop>at+(picture?0:1) && text[stop+1]==='('?targetEnd(stop+1):undefined;
        if(end===undefined){at++;continue;}
        const content=text.slice(at+1,stop),url=text.slice(stop+2,end),raw=text.slice(picture?at-1:at,end+1);
        const named=links?images?.media(text,stop+2):null;
        const image=named?.end===end?named.build(content,raw):picture?images?.embedded(url,content,raw):null,safe=!image && links && safeLink(url);
        // The mark before a picture belongs to it. A remote picture stays a link.
        if(picture && (image || safe))at--;
        if(image || safe)push(end+1,{node:image || link(url,a=>content?inline(a,content,false):a.append(url))});
        else if(images && content.startsWith('!['))at++;
        else push(end+1,{text:text.slice(at,end+1)});
      } else if(char==='M' || char==='m') {
        const named=links?images?.media(text,at):null;
        if(named)push(named.end,{node:named.build()});else at+=6;
      } else if('*_~'.includes(char)) {
        let end=at;while(text[end]===char)end++;
        const size=end-at,before=text[at-1],after=text[end];
        if(size>3 || char==='~' && size!==2){at=end;continue;}
        let open=!space(after),close=!space(before);
        // Double stars also close beside punctuation, as text without spaces needs.
        if(size===1 || char==='_'){
          const left=open && (!punctuation(after) || space(before) || punctuation(before));
          const right=close && (!punctuation(before) || space(after) || punctuation(after));
          open=left && (char!=='_' || !right || punctuation(before));
          close=right && (char!=='_' || !left || punctuation(after));
        }
        push(end,{char,size,open,close,left:size,opens:[],closes:[]});
      } else {
        let end=at;while(end<text.length && !URL_END.test(text[end]))end++;
        let extra=0;for(let i=at;i<end;i++)extra+=text[i]===')'?1:text[i]==='('?-1:0;
        for(;end>at;end--){const last=text[end-1];if(last===')' && extra>0)extra--;else if(!/[?!.,:;*_~'\]]/.test(last))break;}
        const url=text.slice(at,end),word=/[\p{L}\p{N}]/u.test(text[at-1] || '');
        if(links && !word && safeLink(url))push(end,{node:link(url,a=>a.append(url))});
        else at=Math.max(end,at+found[0].length);
      }
    }
    at=text.length;literal(at);
    pairMarks(tokens);
    buildInline(parent,tokens);
  }
  // A single mark never pairs with a double one; a triple run can pair with both.
  const kind=(char,size)=>char+Math.min(size,3);
  function pairMarks(tokens) {
    const open=[],count=new Map(),add=(token,change)=>{const name=kind(token.char,token.left);count.set(name,(count.get(name) || 0)+change);};
    const fits=(opener,closer)=>opener.char===closer.char && (opener.left===closer.left || opener.left===3 || closer.left===3);
    const waiting=closer=>[1,2,3].some(size=>(size===closer.left || size===3 || closer.left===3) && count.get(kind(closer.char,size))>0);
    for(const token of tokens) {
      if(!token.char)continue;
      while(token.close && token.left && waiting(token)) {
        let opener=open.pop();add(opener,-1);
        while(!fits(opener,token)){opener=open.pop();add(opener,-1);}
        const size=Math.min(opener.left,token.left,2),name=token.char==='~'?'del':size===2?'strong':'em';
        opener.left-=size;token.left-=size;opener.opens.unshift(name);token.closes.push(name);
        if(opener.left){open.push(opener);add(opener,1);}
      }
      if(token.open && token.left) {
        open.push(token);add(token,1);
        if(open.length>MAX_OPEN_MARKS)add(open.shift(),-1);
      }
    }
  }
  function buildInline(parent,tokens) {
    const stack=[parent];let text='';
    const flush=()=>{if(text)stack.at(-1).append(doc.createTextNode(text));text='';};
    for(const token of tokens) {
      if(token.text!==undefined){text+=token.text;continue;}
      if(token.node || token.br){flush();stack.at(-1).append(token.node || element('br'));continue;}
      for(const name of token.closes){flush();stack.pop();}
      text+=token.char.repeat(token.left);
      for(const name of token.opens){flush();const node=element(name);stack.at(-1).append(node);stack.push(node);}
    }
    flush();
  }

  function codeBlock(code) {
    images?.code(code);
    const pre=element('pre');pre.append(element('code',code));
    const block=element('div');block.className='code-block';
    const copy=element('button','Copy code');copy.type='button';copy.className='copy-code';
    copy.addEventListener('click',async()=>{try{await doc.defaultView.navigator.clipboard.writeText(code);copy.textContent='Copied';}catch{copy.textContent='Copy unavailable';}});
    block.append(copy,pre);return block;
  }
  const indent=line=>{let size=0;while(line[size]===' ')size++;return size;};
  const fence=line=>{
    const body=line.trimStart(),mark=/^(?:`{3,}|~{3,})/.exec(body)?.[0];
    return mark && !(mark[0]==='`' && body.includes('`',mark.length))?{mark,indent:line.length-body.length}:null;
  };
  const closes=(line,open)=>{const body=line.trim();return body.length>=open.mark.length && body.startsWith(open.mark) && [...body].every(char=>char===open.mark[0]);};
  const heading=line=>/^ {0,3}(#{1,6})(?: |$)/.exec(line);
  const rule=line=>/^ {0,3}[-*_]/.test(line) && /^(?:-{3,}|\*{3,}|_{3,})$/.test(line.replace(/ /g,''));
  const quote=line=>/^ {0,3}>/.test(line);
  function cells(line) {
    const row=[];let cell='';line=line.trim();
    for(let i=line[0]==='|'?1:0,start=i;;i++) {
      if(i>=line.length || line[i]==='|'){
        cell+=line.slice(start,i);if(i<line.length || cell.trim())row.push(cell.trim());
        if(i>=line.length)return row;
        cell='';start=i+1;
      } else if(line[i]==='\\' && line[i+1]==='|'){cell+=line.slice(start,i);start=++i;}
    }
  }
  function tableColumns(header,divider) {
    if(!header.includes('|') || divider===undefined || !/^[ |:-]+$/.test(divider) || !divider.includes('-'))return null;
    const columns=cells(divider);
    return columns.every(cell=>/^:?-+:?$/.test(cell)) && columns.length===cells(header).length?columns:null;
  }
  function table(columns,rows) {
    const box=element('div'),grid=element('table'),head=element('thead'),body=element('tbody');
    box.className='table-scroll';box.tabIndex=0;box.setAttribute('role','region');box.setAttribute('aria-label','Table');
    rows.forEach((line,index)=>{
      const row=element('tr');
      cells(line).forEach((value,column)=>{
        const cell=element(index?'td':'th'),mark=columns[column] || '';
        const align=mark.endsWith(':')?(mark.startsWith(':')?'center':'right'):mark.startsWith(':')?'left':'';
        if(align)cell.style.textAlign=align;
        inline(cell,value);row.append(cell);
      });
      (index?body:head).append(row);
    });
    grid.append(head);if(body.childElementCount)grid.append(body);
    box.append(grid);return box;
  }
  // A leading tab counts as four columns when blocks are found. Lines keep their
  // own tabs, because fenced code must show and copy them unchanged.
  const expand=line=>/^[ \t]*\t/.test(line)?line.replace(/^[ \t]+/,edge=>edge.replace(/\t/g,'    ')):line;
  const outdent=(line,columns)=>{
    let at=0,left=columns;
    while(left>0 && (line[at]===' ' || line[at]==='\t'))left-=line[at++]==='\t'?4:1;
    return ' '.repeat(Math.max(-left,0))+line.slice(at);
  };
  // Only a list that starts at one may interrupt a paragraph, so "1986. A" cannot.
  const startsBlock=(line,next,nested)=>Boolean(fence(line) || heading(line) || rule(line) || tableColumns(line,expand(next ?? ''))
    || nested && (quote(line) || /^ *(?:[-*+]|1[.)]) +\S/.test(line)));

  // Reads one item and returns the next line index. A line nested by two spaces
  // belongs to the item, because answers often indent less than the standard.
  function listItem(lines,start,match,depth,item) {
    const base=match[1].length,width=Math.min(match[0].length,base+match[2].length+4) || 1,content=[expand(lines[start]).slice(match[0].length)];
    let i=start+1,open=fence(expand(content[0])),blanks=0,loose=false;
    for(;i<lines.length;i++) {
      const line=expand(lines[i]),size=indent(line),inner=outdent(lines[i],Math.min(size,width));
      if(open){content.push(inner);if(closes(line,open))open=null;continue;}
      if(!line.trim()){blanks++;continue;}
      const nested=size>=base+2;
      if(!nested && (blanks || LIST_ITEM.test(line) || startsBlock(line,lines[i+1],true)))break;
      if(blanks){loose=true;while(blanks){content.push('');blanks--;}}
      content.push(inner);open=fence(expand(inner));
    }
    blocks(item,content,depth+1,!loose);
    return i;
  }
  function blocks(parent,lines,depth,tight=false) {
    const nested=depth<MAX_BLOCK_DEPTH;
    for(let i=0;i<lines.length;) {
      const line=expand(lines[i]);let match;
      if(!line.trim()){i++;continue;}
      const open=fence(line);
      if(open) {
        const code=[];
        for(i++;i<lines.length && !closes(lines[i],open);i++)code.push(outdent(lines[i],open.indent));
        i++;parent.append(codeBlock(code.join('\n')));
      } else if((match=heading(line))) {
        let text=line.slice(match[0].length).trim(),end=text.length;
        while(text[end-1]==='#')end--;
        if(end===0 || text[end-1]===' ')text=text.slice(0,end).trimEnd();
        const node=element(`h${Math.min(match[1].length+1,6)}`);inline(node,text);parent.append(node);i++;
      } else if(rule(line)){parent.append(element('hr'));i++;}
      else if(nested && quote(line)) {
        const inner=[];for(;i<lines.length && quote(lines[i]);i++)inner.push(lines[i].trimStart().replace(/^> ?/,''));
        const node=element('blockquote');blocks(node,inner,depth+1);parent.append(node);
      } else if(nested && (match=LIST_ITEM.exec(line))) {
        const ordered=match[2].length>1,mark=match[2].at(-1),list=element(ordered?'ol':'ul');
        if(ordered && parseInt(match[2],10)!==1)list.start=parseInt(match[2],10);
        while(match && match[2].at(-1)===mark && !rule(lines[i])) {
          const item=element('li');list.append(item);i=listItem(lines,i,match,depth,item);
          let next=i;while(next<lines.length && !lines[next].trim())next++;
          match=next<lines.length?LIST_ITEM.exec(expand(lines[next])):null;
          if(match && match[2].at(-1)===mark)i=next;
        }
        parent.append(list);
      } else {
        const columns=tableColumns(line,expand(lines[i+1] ?? ''));
        if(columns) {
          const rows=[line];for(i+=2;i<lines.length && lines[i].includes('|');i++)rows.push(lines[i]);
          parent.append(table(columns,rows));continue;
        }
        const text=[line.trimStart()];
        for(i++;i<lines.length && lines[i].trim() && !startsBlock(expand(lines[i]),lines[i+1],nested);i++)text.push(lines[i].trimStart());
        const node=tight?parent:element('p');inline(node,text.join('\n').trimEnd());if(!tight)parent.append(node);
      }
    }
  }
  blocks(root,String(source ?? '').split(/\r?\n/),0);
  return root;
}
