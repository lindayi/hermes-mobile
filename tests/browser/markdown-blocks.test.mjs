// Structure, safety and time bounds of the Markdown subset used for answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {renderMarkdown} from '../../frontend/markdown.mjs';
const {JSDOM}=createRequire('/usr/local/lib/hermes-agent/package.json')('jsdom');
const doc=new JSDOM('').window.document;
// A compact outline: tags, text and the attributes that carry meaning.
const outline=node=>[...node.childNodes].map(child=>child.nodeType===3?child.data
  :`<${child.localName}${['href','start'].filter(name=>child.hasAttribute(name)).map(name=>` ${name}=${child.getAttribute(name)}`).join('')}>${outline(child)}</>`).join('');
const html=source=>outline(renderMarkdown(doc,source));

test('lists nest, number and keep their own paragraphs and code',()=>{
  assert.equal(html('- a\n- b\n  - c\n    - d\n- e'),'<ul><li>a</><li>b<ul><li>c<ul><li>d</></></></></><li>e</></>');
  assert.equal(html('1. one\n2. two\n   - inner\n3. three'),'<ol><li>one</><li>two<ul><li>inner</></></><li>three</></>');
  assert.equal(html('1. one\n  - two spaces still nest'),'<ol><li>one<ul><li>two spaces still nest</></></></>');
  assert.equal(html('3) three\n4) four'),'<ol start=3><li>three</><li>four</></>');
  assert.equal(html('- a\n\n  second paragraph\n- b'),'<ul><li><p>a</><p>second paragraph</></><li>b</></>');
  assert.equal(html('- a\n\ntext'),'<ul><li>a</></><p>text</>');
  assert.equal(html('- wrapped\n  item text\n- b'),'<ul><li>wrapped\nitem text</><li>b</></>');
});

test('fences inside lists keep code exact and do not end the list',()=>{
  const list=renderMarkdown(doc,'1. Run:\n   ```sh\n   echo "- x"\n\n     indented\n   ```\n2. Then stop');
  assert.equal(list.children.length,1);assert.equal(list.querySelectorAll('ol>li').length,2);
  assert.equal(list.querySelector('li pre code').textContent,'echo "- x"\n\n  indented');
  assert.equal(list.querySelectorAll('li ul').length,0);
  const loose=renderMarkdown(doc,'1. Run:\n   ```\ncode without indent\n   ```\n2. Next');
  assert.equal(loose.querySelector('li pre code').textContent,'code without indent');assert.equal(loose.querySelectorAll('ol>li').length,2);
});

test('fenced code keeps its tabs while tabs still indent blocks around it',()=>{
  const code=source=>renderMarkdown(doc,source).querySelector('pre code').textContent;
  assert.equal(code('```make\nall:\n\t@echo ok\n \t mixed\n```'),'all:\n\t@echo ok\n \t mixed');
  assert.equal(code('- Build:\n  ```make\n  all:\n  \t@echo ok\n  ```'),'all:\n\t@echo ok');
  assert.equal(code('- Build:\n\t```make\n\tall:\n\t\t@echo ok\n\t```'),'all:\n\t@echo ok');
  assert.equal(code('> ```make\n> all:\n> \t@echo ok\n> ```'),'all:\n\t@echo ok');
  assert.equal(html('- a\n\t- b\n\t\t- c'),'<ul><li>a<ul><li>b<ul><li>c</></></></></></>');
  assert.equal(html('| a |\n\t|--|\n| 1 |'),html('| a |\n|--|\n| 1 |'));
});

test('fences close only on a matching marker and may stay open at the end',()=>{
  assert.equal(renderMarkdown(doc,'````md\n```\ninner\n```\n````').querySelector('code').textContent,'```\ninner\n```');
  assert.equal(renderMarkdown(doc,'~~~\na\n~~~\nb').querySelector('code').textContent,'a');
  assert.equal(renderMarkdown(doc,'```js\nunfinished').querySelector('code').textContent,'unfinished');
  assert.equal(html('```inline``` text'),'<p><code>inline</> text</>');
});

test('tables keep alignment, escaped pipes and uneven rows inside their own scroller',()=>{
  const root=renderMarkdown(doc,'Results\n| Name | Cost |\n|:--|--:|\n| a \\| b | **3** |\n| only |\n\nAfter');
  const table=root.querySelector('.table-scroll>table');
  assert.equal(table.parentElement.tabIndex,0);
  assert.deepEqual([...table.querySelectorAll('th')].map(cell=>[cell.textContent,cell.style.textAlign]),[['Name','left'],['Cost','right']]);
  assert.deepEqual([...table.querySelectorAll('tbody tr')].map(row=>[...row.cells].map(cell=>cell.textContent)),[['a | b','3'],['only']]);
  assert.ok(table.querySelector('td strong'));
  assert.deepEqual([...root.children].map(node=>node.localName),['p','div','p']);
  assert.equal(html('a | b\nnot a table'),'<p>a | b\nnot a table</>');
});

test('quotes, rules and headings',()=>{
  assert.equal(html('> quoted\n> - item\n>> deeper'),'<blockquote><p>quoted</><ul><li>item</></><blockquote><p>deeper</></></>');
  for(const rule of ['---','***','_ _ _'])assert.equal(html(`a\n\n${rule}\n\nb`),'<p>a</><hr></><p>b</>');
  assert.equal(html('# One\n## Two ##\n### Three\n###### Six\n#hashtag'),'<h2>One</><h3>Two</><h4>Three</><h6>Six</><p>#hashtag</>');
});

test('wrapped lines are one paragraph and hard breaks stay',()=>{
  assert.equal(html('one\ntwo\n\nthree'),'<p>one\ntwo</><p>three</>');
  assert.equal(html('one  \ntwo\\\nthree'),'<p>one<br></>two<br></>three</>');
  assert.equal(html('It was\n1986. A good year.'),'<p>It was\n1986. A good year.</>','a wrapped number does not start a list');
  assert.equal(html('Steps:\n1. go\n- stop'),'<p>Steps:</><ol><li>go</></><ul><li>stop</></>');
});

test('inline emphasis nests and leaves names, sums and unfinished marks alone',()=>{
  assert.equal(html('*a* _b_ **c *d*** ~~e~~ ***f***'),'<p><em>a</> <em>b</> <strong>c <em>d</></> <del>e</> <em><strong>f</></></>');
  assert.equal(html('**标题：**内容'),'<p><strong>标题：</>内容</>');
  for(const plain of ['snake_case_name','2 * 3 * 4','**open','a ~ b ~~','f(*args, **kwargs)','a **** b','~5 minutes~'])assert.equal(html(plain),`<p>${plain}</>`);
  assert.equal(html('**a *b** c*'),'<p><strong>a *b</> c*</>');
  assert.equal(html('\\*literal\\* `a \\* b` ``c ` d``'),'<p>*literal* <code>a \\* b</> <code>c ` d</></>');
});

test('an escaped backtick leaves the rest of its run usable and never throws',()=>{
  assert.equal(html('a \\`` b'),'<p>a `` b</>');
  assert.equal(html('a \\``code` b'),'<p>a `<code>code</> b</>');
  assert.equal(html('a \\```code`` b'),'<p>a `<code>code</> b</>');
  assert.equal(html('a \\`b\\` c'),'<p>a `b` c</>');
  assert.equal(html('`path\\` end'),'<p><code>path\\</> end</>');
  assert.equal(html('- \\``\n\n| \\`` | b |\n|--|--|\n| c | d |').includes('``'),true);
});

test('links are http or https only, with no credentials',()=>{
  assert.equal(html('See https://a.example/x_y_(z). (http://b.example) **https://c.example**'),
    '<p>See <a href=https://a.example/x_y_(z)>https://a.example/x_y_(z)</>. (<a href=http://b.example>http://b.example</>) <strong><a href=https://c.example>https://c.example</></></>');
  assert.equal(html('[**bold** label](https://a.example/(x))'),'<p><a href=https://a.example/(x)><strong>bold</> label</></>');
  for(const link of renderMarkdown(doc,'https://a.example [b](http://b.example)').querySelectorAll('a')){assert.equal(link.rel,'noopener noreferrer');assert.equal(link.target,'_blank');}
  for(const unsafe of ['[x](javascript:alert(1))','[x](data:text/html,1)','[x](//evil.example)','[x](https://user:pw@evil.example)','https://user:pw@evil.example','ftp://a.example','[x](http://)','xhttps://a.example'])
    assert.equal(html(unsafe),`<p>${unsafe}</>`);
  assert.equal(html('`https://a.example`'),'<p><code>https://a.example</></>');
});

test('markup in every position stays text',()=>{
  const evil='<img src=x onerror=alert(1)>',root=renderMarkdown(doc,`# ${evil}\n> ${evil}\n\n- ${evil}\n\n| ${evil} |\n|--|\n| ${evil} |\n\n[${evil}](https://a.example) **${evil}** ~~${evil}~~`);
  assert.equal(root.querySelector('img,script'),null);assert.equal(root.textContent.split(evil).length-1,8);
});

test('malformed and very large input stays linear, shallow and complete',()=>{
  const cases={
    brackets:n=>'['.repeat(n),'half links':n=>'[a]('.repeat(n/4),'long link tail':n=>'['.repeat(n/2)+'a]('+'x'.repeat(n/2),
    stars:n=>'*a **b '.repeat(n/7),'mixed closers':n=>'**a '.repeat(n/8)+'b* '.repeat(n/6),'star run':n=>'*'.repeat(n)+'a'+'*'.repeat(n),
    backticks:n=>Array.from({length:Math.sqrt(n)*1.4|0},(_,i)=>'`'.repeat(i+1)).join(' '),underscores:n=>'_a '.repeat(n/3),
    tildes:n=>'~~a '.repeat(n/4),quotes:n=>'>'.repeat(n)+'a','nested lists':n=>Array.from({length:Math.sqrt(n)|0},(_,i)=>' '.repeat(i*2)+'- a').join('\n'),
    'wide short table':n=>'|a'.repeat(n/8)+'\n'+'|-'.repeat(n/8)+'\n'+'|\n'.repeat(n/4),'pipe lines':n=>'a|b\n'.repeat(n/4),
    'open fences':n=>'- ```\n'.repeat(n/6),spaces:n=>'a'+' '.repeat(n)+'b\n#'+' '.repeat(n)+'x',blanks:n=>'- a'+'\n'.repeat(n)+'b',
    'empty labels':n=>'[]('.repeat(n/4)+')'.repeat(n/4),'nested links':n=>'[a]('.repeat(n/5)+')'.repeat(n/5),urls:n=>'https://a.example/'+')'.repeat(n),lines:n=>'word\n'.repeat(n/5)};
  const time=source=>{let best=Infinity;for(let i=0;i<3;i++){const start=performance.now();renderMarkdown(doc,source);best=Math.min(best,performance.now()-start);}return best;};
  const depth=root=>{let deepest=0;const walk=doc.createTreeWalker(root);let level=0,node=root;for(;;){if(walk.firstChild())level++;else{while(!walk.nextSibling()){if(!walk.parentNode() || walk.currentNode===root)return deepest;level--;}}node=walk.currentNode;deepest=Math.max(deepest,level);if(!node)return deepest;}};
  for(const [name,make] of Object.entries(cases)){
    const small=time(make(20000)),large=time(make(160000));
    // Eight times the input: a quadratic path would cost sixty-four times.
    assert.ok(large<40 || large<small*24,`${name}: ${small.toFixed(1)}ms then ${large.toFixed(1)}ms`);
    assert.ok(depth(renderMarkdown(doc,make(20000)))<150,`${name}: shallow tree`);
  }
  assert.equal(renderMarkdown(doc,'x'.repeat(1e6)).textContent.length,1e6);
});
