// background.js 集成模拟：右键朗读正文、流式/非流式请求重试、上一段/下一段导航、快捷键与页面生命周期
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const sent = [];
const listeners = {};
let fetchQueue = [];
let fetchCalls = [];
const settings = {
  engine: 'mimo',
  volume: 60,
  mimo: { mode: 'direct', apiKey: 'k', model: 'mimo-v2.5-tts', voice: 'mimo_default', stream: false, styleTag: '' },
  astra: { server: 'http://localhost:5000', avatar: 'chenxing', useV2: false },
  moss: { server: 'http://localhost:18083', refAudio: 'assets/audio/zh_1.wav' },
};

const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;

function okJsonResponse() {
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: () => null },
    json: async () => ({ choices: [{ message: { audio: { data: 'QUJD' } } }] }),
  });
}
function errorResponse(status, headers = {}) {
  return Promise.resolve({
    ok: false, status,
    headers: { get: name => headers[name] ?? null },
    text: async () => 'server error',
    json: async () => ({}),
  });
}
function fakeFetch(url, options) {
  fetchCalls.push({ url, options });
  const next = fetchQueue.shift();
  if (!next) return Promise.reject(new Error('unexpected fetch'));
  return next();
}

const sandbox = {
  console,
  fetch: fakeFetch,
  AbortController, TextDecoder, TextEncoder, ReadableStream,
  atob: s => Buffer.from(s, 'base64').toString('binary'),
  btoa: s => Buffer.from(s, 'binary').toString('base64'),
  setTimeout(fn, ms, ...args) {
    if (ms <= 3000) return realSetTimeout(fn, 0, ...args);
    return { fakeTimer: true };
  },
  clearTimeout(id) { if (id && !id.fakeTimer) realClearTimeout(id); },
  browser: {
    storage: { local: { get: async () => ({ ttsSettings: settings }) } },
    runtime: {
      onInstalled: { addListener(fn) { listeners.installed = fn; } },
      onMessage: { addListener(fn) { listeners.message = fn; } },
    },
    contextMenus: {
      create() {},
      onClicked: { addListener(fn) { listeners.clicked = fn; } },
    },
    commands: { onCommand: { addListener(fn) { listeners.command = fn; } } },
    tabs: {
      async sendMessage(tabId, msg) {
        sent.push({ tabId, ...msg });
        if (msg.type === 'extractArticle') return { ok: true, data: { paragraphs: ['第一段。', '第二段。'] } };
        return undefined;
      },
      async query() { return [{ id: 1, active: true }]; },
      onRemoved: { addListener(fn) { listeners.tabRemoved = fn; } },
      onUpdated: { addListener(fn) { listeners.tabUpdated = fn; } },
    },
  },
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(__dirname + '/../firefox/background.js', 'utf8'), sandbox);

const sleep = ms => new Promise(r => realSetTimeout(r, ms));
const reset = () => { sent.length = 0; fetchCalls = []; };
const ofType = type => sent.filter(m => m.type === type);

(async () => {
  // 1. 右键朗读正文：提取段落 → playStart(带 sessionId/volume) → 高亮首段 → 逐段合成并带 paragraphIndex → playEnd
  fetchQueue = [okJsonResponse, okJsonResponse];
  listeners.clicked({ menuItemId: 'tts-read-full' }, { id: 1 });
  await sleep(80);
  const starts = ofType('playStart');
  assert.strictEqual(starts.length, 1);
  assert.strictEqual(starts[0].totalChars, 8);
  assert.strictEqual(starts[0].volume, 0.6);
  assert(Number.isInteger(starts[0].sessionId), 'playStart carries sessionId');
  assert.strictEqual(ofType('highlightParagraph')[0].paragraphIndex, 0);
  const chunks = ofType('playChunk');
  assert.deepStrictEqual(chunks.map(m => m.paragraphIndex), [0, 1]);
  assert.deepStrictEqual(chunks.map(m => m.chunkLen), [4, 4]);
  assert.deepStrictEqual(chunks.map(m => m.audioBase64), ['QUJD', 'QUJD']);
  assert.strictEqual(ofType('playEnd').length, 1);
  assert.strictEqual(fetchCalls.length, 2);

  // 2. 播放进度推进到第二段后：上一段 → 从第一段开始读到结尾；下一段 → 只读第二段
  reset();
  listeners.message({ type: 'currentParagraph', paragraphIndex: 1, sessionId: starts[0].sessionId }, { tab: { id: 1 } });
  fetchQueue = [okJsonResponse, okJsonResponse];
  let nav = await listeners.message({ type: 'navigate', direction: -1 }, { tab: { id: 1 } });
  assert.strictEqual(nav.ok, true);
  await sleep(80);
  assert.strictEqual(ofType('playStart')[0].totalChars, 8, '从第一段起读包含后面的正文');
  assert.strictEqual(ofType('highlightParagraph')[0].paragraphIndex, 0);
  assert.deepStrictEqual(ofType('playChunk').map(m => m.paragraphIndex), [0, 1]);
  assert.strictEqual(fetchCalls.length, 2);

  reset();
  fetchQueue = [okJsonResponse];
  nav = await listeners.message({ type: 'navigate', direction: 1 }, { tab: { id: 1 } });
  assert.strictEqual(nav.ok, true);
  await sleep(80);
  assert.strictEqual(ofType('playStart')[0].totalChars, 4, '从第二段起读只剩第二段');
  assert.strictEqual(ofType('playChunk')[0].paragraphIndex, 1);
  assert.strictEqual(fetchCalls.length, 1);

  nav = await listeners.message({ type: 'navigate', direction: 1 }, { tab: { id: 1 } });
  assert.strictEqual(nav.ok, false);
  assert.strictEqual(nav.error, '已经是最后一段');

  // 3. 播放完成后清理会话；之后的导航提示没有朗读任务
  const lastStart = ofType('playStart').pop();
  listeners.message({ type: 'playbackDone', sessionId: lastStart.sessionId }, { tab: { id: 1 } });
  nav = await listeners.message({ type: 'navigate', direction: -1 }, { tab: { id: 1 } });
  assert.strictEqual(nav.ok, false);
  assert.strictEqual(nav.error, '当前没有正在朗读的段落');

  // 4. 可重试错误（503）→ 重试成功，不跳过正文
  reset();
  fetchQueue = [() => errorResponse(503, { 'Retry-After': '1' }), okJsonResponse];
  listeners.message({ type: 'synthesize', text: '你好' }, { tab: { id: 1 } });
  await sleep(80);
  assert.strictEqual(fetchCalls.length, 2, '503 后应重试一次');
  assert.strictEqual(ofType('playChunk').length, 1);
  assert.strictEqual(ofType('playChunk')[0].paragraphIndex, -1, '选中文字朗读不高亮段落');
  assert.strictEqual(ofType('ttsError').length, 0);

  // 5. 确定性 4xx（400）不重试，直接报错并结束
  reset();
  fetchQueue = [() => errorResponse(400)];
  listeners.message({ type: 'synthesize', text: '你好' }, { tab: { id: 1 } });
  await sleep(80);
  assert.strictEqual(fetchCalls.length, 1, '400 不应重试');
  assert.match(ofType('ttsError')[0].error, /HTTP 400/);
  nav = await listeners.message({ type: 'navigate', direction: 1 }, { tab: { id: 1 } });
  assert.strictEqual(nav.ok, false, '失败后会话应已清空');

  // 6. 快捷键：空闲时开始朗读；朗读中发送 togglePlayback
  reset();
  fetchQueue = [okJsonResponse, okJsonResponse];
  await listeners.command('mimo-toggle-reading');
  await sleep(80);
  assert.strictEqual(ofType('playStart').length, 1, '空闲时快捷键开始朗读正文');
  reset();
  await listeners.command('mimo-toggle-reading');
  assert.strictEqual(ofType('togglePlayback').length, 1, '朗读中快捷键切换暂停');
  listeners.tabUpdated(1, { status: 'loading' });
  nav = await listeners.message({ type: 'navigate', direction: 1 }, { tab: { id: 1 } });
  assert.strictEqual(nav.ok, false, '页面刷新后取消会话');

  console.log('background sim ok');
})().catch(e => { console.error(e); process.exit(1); });
