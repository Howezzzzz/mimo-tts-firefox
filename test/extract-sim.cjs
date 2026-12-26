// 正文提取回归：复现 cool18 帖子（正文在 <pre>、页面有多个 <p> 噪音）不再只抓到“请标记是否AI生成”
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

function attrMatch(el, sel) {
  const m = sel.match(/^\[([a-zA-Z0-9_-]+)(?:(\*)?=["']?([^"'\]]+)["']?)?\]$/);
  if (!m) return null;
  const [, name, star, val] = m;
  if (!(name in el.attrs)) return false;
  if (val === undefined) return true;
  const actual = String(el.attrs[name] || '');
  return star ? actual.includes(val) : actual === val;
}

function matchesSimple(el, sel) {
  if (!el || !el.tagName) return false;
  sel = sel.trim();
  if (sel.startsWith('[')) return attrMatch(el, sel) === true;
  const m = sel.match(/^([a-zA-Z0-9_-]+)?((?:[.#][a-zA-Z0-9_-]+)*)$/);
  if (!m) return false;
  if (m[1] && el.tagName.toLowerCase() !== m[1].toLowerCase()) return false;
  const parts = m[2] ? m[2].match(/[.#][a-zA-Z0-9_-]+/g) || [] : [];
  for (const part of parts) {
    if (part[0] === '.') { if (!el.classes.includes(part.slice(1))) return false; }
    else if (el.id !== part.slice(1)) return false;
  }
  return true;
}

function matchesSelector(el, selector) {
  return selector.split(',').some(raw => {
    const sel = raw.trim();
    if (!sel) return false;
    const parts = sel.split(/\s+/);
    if (parts.length === 2) {
      if (!matchesSimple(el, parts[1])) return false;
      let p = el.parentNode;
      while (p) { if (matchesSimple(p, parts[0])) return true; p = p.parentNode; }
      return false;
    }
    return matchesSimple(el, sel);
  });
}

class El {
  constructor(tag, attrs = {}, opts = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
    this.id = attrs.id || '';
    this.className = attrs.class || '';
    this.classes = this.className.split(/\s+/).filter(Boolean);
    this.children = [];
    this.parentNode = null;
    this.isConnected = true;
    this.style = {};
    this._innerText = opts.innerText;
    this._textContent = opts.textContent;
    this.scrollCalls = 0;
    this.classList = {
      add: c => { if (!this.classes.includes(c)) this.classes.push(c); },
      remove: c => { this.classes = this.classes.filter(x => x !== c); },
      contains: c => this.classes.includes(c),
    };
  }
  append(...nodes) {
    for (const c of nodes) {
      if (typeof c === 'string') { this.children.push(c); continue; }
      c.parentNode = this;
      this.children.push(c);
    }
    return this;
  }
  get innerText() {
    if (this._innerText !== undefined) return this._innerText;
    return this.children.map(c => (typeof c === 'string' ? c : c.innerText)).join('\n');
  }
  get textContent() {
    if (this._textContent !== undefined) return this._textContent;
    if (this._innerText !== undefined) return this._innerText;
    return this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join('\n');
  }
  closest(selector) {
    let el = this;
    while (el && el.tagName) {
      if (matchesSelector(el, selector)) return el;
      el = el.parentNode;
    }
    return null;
  }
  contains(other) {
    let el = other;
    while (el) { if (el === this) return true; el = el.parentNode; }
    return false;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = node => {
      for (const c of node.children) {
        if (typeof c === 'string') continue;
        if (matchesSelector(c, selector)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  scrollIntoView() { this.scrollCalls++; }
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }; }
}

function makeUiEl() {
  const listeners = {};
  const classes = [];
  return {
    id: '', style: {}, textContent: '', innerHTML: '', title: '',
    classList: { add: c => classes.push(c), remove: () => {}, contains: c => classes.includes(c) },
    addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
    offsetWidth: 320, offsetHeight: 34,
    getBoundingClientRect() { return { left: 0, top: 0 }; },
  };
}

let root = null;
const uiIds = {};
['tts-status', 'tts-pp', 'tts-prev', 'tts-next', 'tts-stop', 'tts-prog-bar', 'tts-prog-txt', 'tts-prog-wrap'].forEach(id => {
  const e = makeUiEl(); e.id = id; uiIds[id] = e;
});
const document = {
  title: '测试页面',
  get body() { return root; },
  createElement: () => makeUiEl(),
  addEventListener() {},
  getElementById(id) { return uiIds[id] || null; },
  querySelectorAll(sel) { return root ? root.querySelectorAll(sel) : []; },
};

const sandbox = {
  console,
  document,
  localStorage: { getItem: () => null, setItem() {} },
  browser: {
    runtime: {
      onMessage: { addListener(fn) { sandbox._listener = fn; } },
      sendMessage: () => Promise.resolve({ ok: true }),
    },
  },
  setTimeout, clearTimeout, setInterval, clearInterval,
  atob: s => Buffer.from(s, 'base64').toString('binary'),
  btoa: s => Buffer.from(s, 'binary').toString('base64'),
  window: {
    innerWidth: 1200, innerHeight: 800, scrollY: 0, scrollTo() {},
    getSelection: () => ({ toString: () => '' }),
    addEventListener() {},
    AudioContext: class {},
  },
};
vm.createContext(sandbox);
installRoot(new El('body'));
vm.runInContext(fs.readFileSync(__dirname + '/../firefox/content.js', 'utf8'), sandbox);
const send = msg => new Promise(resolve => sandbox._listener(msg, {}, resolve));

function installRoot(body) {
  const origAppend = body.appendChild?.bind(body);
  body.appendChild = el => {
    if (el.id) uiIds[el.id] = el;
    else if (origAppend) origAppend(el);
  };
  root = body;
}

(async () => {
  // 夹具 1：复现 cool18 帖子结构（正文在 pre，页面另有 5 个 p，合计 268 字噪音）
  const postLines = [
    '帖子标题', '作者：测试作者',
    ...Array.from({ length: 12 }, (_, i) => `正文第${i + 1}段：这是一段用于验证正文提取的测试文字，应当被完整朗读出来。`),
  ];
  const pre = new El('pre', {}, { innerText: postLines.join('\\n\\n') });
  const aiP = new El('p', { id: 'aivote' }, { innerText: '请标记您是否认为本帖内容由AI生成？' });
  const feedback = new El('div', { class: 'ai-detection-feedback' }).append(
    aiP,
    new El('div', { class: 'feedback-buttons' }).append(
      new El('button', {}, { innerText: '标记为AI生成' }),
      new El('button', {}, { innerText: '标记为人工创作' }),
    ),
    new El('p', { id: 'aiToggleMessage' }, { innerText: '' }),
  );
  const contentSection = new El('div', { class: 'content-section', id: 'content-section' }).append(
    pre,
    new El('div', { class: 'view_ad_incontent' }).append(new El('div', { class: 'adv-6park', 'adv-id': '215' })),
    feedback,
  );
  const postContent = new El('div', { class: 'post-content' }).append(contentSection);
  const mainContent = new El('div', { class: 'main-content' }).append(
    new El('div', { class: 'title-section' }).append(new El('h1', { class: 'main-title' }, { innerText: '帖子标题' })),
    postContent,
    new El('div', { class: 'vote-section' }).append(
      new El('p', {}, { innerText: '喜欢测试作者朋友的这个帖子的话，👍 请点这里投票，"赞" 助支持！' }),
    ),
    new El('div', { class: 'view_tools_box' }).append(
      new El('p', {}, { innerText: '[ 用户前期主贴 ] [ 手机扫描浏览分享 ] [ 返回主帖 ] [ 返回禁忌书屋首页 ]' }),
    ),
    new El('div', { class: 'qr-section' }).append(new El('p', {}, { innerText: '点击分享当前内容' })),
    new El('p', {}, { innerText: '内容由网友自行发布分享，如果违规或侵权，请与 我们联系 ，核实后会第一时间删除。User-generated content only. If any copyright infringement, please contact us and we will remove it immediately upon verification.' }),
  );
  installRoot(new El('body').append(mainContent));

  const res = await send({ type: 'extractArticle' });
  assert.strictEqual(res.ok, true);
  const paras = res.data.paragraphs;
  assert(paras.some(p => p.includes('正文第1段')), '应抓到 <pre> 里的正文');
  assert(paras.some(p => p.includes('正文第12段')), '应抓到完整 <pre> 正文');
  assert(!paras.some(p => p.includes('请标记您是否认为本帖内容由AI生成')), '不应抓到 AI 标记提示');
  assert(!paras.some(p => p.includes('标记为AI生成')), '不应抓到反馈按钮');
  assert(!paras.some(p => p.includes('请点这里投票')), '不应抓到投票区');
  assert(!paras.some(p => p.includes('内容由网友自行发布')), '不应抓到页脚声明');

  // 多段共享同一个 <pre> 节点时，不给整个 <pre> 加高亮类（避免整块正文变黄）
  sandbox._listener({ type: 'highlightParagraph', paragraphIndex: 0 }, {}, () => {});
  assert.strictEqual(pre.classes.includes('mimo-reader-current-position'), false);
  assert.strictEqual(pre.scrollCalls, 1);

  // 夹具 2：普通 article + p 结构，仍按段落高亮
  const p1 = new El('p', {}, { innerText: '普通文章第一段。'.repeat(30) });
  const p2 = new El('p', {}, { innerText: '普通文章第二段。'.repeat(30) });
  const article = new El('article').append(p1, p2);
  installRoot(new El('body').append(article));

  const res2 = await send({ type: 'extractArticle' });
  assert.strictEqual(res2.ok, true);
  assert.deepStrictEqual([...res2.data.paragraphs], [p1.innerText, p2.innerText]);
  sandbox._listener({ type: 'highlightParagraph', paragraphIndex: 0 }, {}, () => {});
  assert.strictEqual(p1.classes.includes('mimo-reader-current-position'), true);
  sandbox._listener({ type: 'highlightParagraph', paragraphIndex: 1 }, {}, () => {});
  assert.strictEqual(p1.classes.includes('mimo-reader-current-position'), false);
  assert.strictEqual(p2.classes.includes('mimo-reader-current-position'), true);

  console.log('extract sim ok');
})().catch(e => { console.error(e); process.exit(1); });
