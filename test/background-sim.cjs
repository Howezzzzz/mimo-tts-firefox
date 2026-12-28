// background.js 集成模拟：右键朗读正文、流式/非流式请求重试、上一段/下一段导航、快捷键与页面生命周期
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const sent = [];
const createdMenus = [];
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
function sseAudioResponse(deltas, { errorAfter = false } = {}) {
  const lines = [];
  for (const d of deltas) {
    lines.push(`data: ${JSON.stringify({ choices: [{ delta: { audio: { data: d } } }] })}`);
    lines.push('');
  }
  if (errorAfter) {
    lines.push(`data: ${JSON.stringify({ error: { message: 'mid boom' } })}`);
    lines.push('');
  }
  lines.push('data: [DONE]', '');
  const enc = new TextEncoder();
  return Promise.resolve({
    ok: true, status: 200, headers: { get: () => null },
    body: new ReadableStream({
      start(c) { c.enqueue(enc.encode(lines.join('\n') + '\n')); c.close(); },
    }),
    text: async () => '',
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
      create(opts) { createdMenus.push(opts); },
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
  // 0. Firefox 持久后台页的右键菜单不跨重启保留：必须在 background 加载时无条件注册（不能只在 onInstalled 里）
  assert.deepStrictEqual(createdMenus.map(m => m.id), ['tts-read-full', 'tts-read-selected']);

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

  // 7. 直连低延迟流式：每个 SSE 音频增量立即 playChunk(pcm16)；片段结束补 playChunkChars
  settings.mimo.stream = true;
  reset();
  const pcmA = Buffer.from([1, 2, 3, 4]).toString('base64');
  const pcmB = Buffer.from([5, 6]).toString('base64');
  fetchQueue = [() => sseAudioResponse([pcmA, pcmB]), () => sseAudioResponse([pcmA])];
  listeners.clicked({ menuItemId: 'tts-read-full' }, { id: 1 });
  await sleep(120);
  const streamChunks = ofType('playChunk');
  assert.deepStrictEqual(streamChunks.map(m => m.format), ['pcm16', 'pcm16', 'pcm16']);
  assert.deepStrictEqual(streamChunks.map(m => m.audioBase64), [pcmA, pcmB, pcmA]);
  assert.deepStrictEqual(streamChunks.map(m => m.chunkLen), [0, 0, 0]);
  assert.deepStrictEqual(streamChunks.map(m => m.streamFirst), [true, false, true]);
  assert.deepStrictEqual(streamChunks.map(m => m.paragraphIndex), [0, 0, 1]);
  assert.deepStrictEqual(ofType('playChunkChars').map(m => m.chunkLen), [4, 4]);
  assert.strictEqual(ofType('ttsError').length, 0);
  assert.strictEqual(ofType('playEnd').length, 1);
  assert.strictEqual(fetchCalls.length, 2);
  const body0 = JSON.parse(fetchCalls[0].options.body);
  assert.strictEqual(body0.stream, true);
  assert.strictEqual(body0.audio.format, 'pcm16');

  // 8. 流式已吐出音频后中途报错：不重试、发 ttsError 结束会话
  reset();
  fetchQueue = [() => sseAudioResponse([pcmA], { errorAfter: true })];
  listeners.message({ type: 'synthesize', text: '流式中断' }, { tab: { id: 1 } });
  await sleep(120);
  assert.strictEqual(fetchCalls.length, 1, '已开始播放的流不自动重试');
  assert.strictEqual(ofType('playChunk').length, 1);
  assert.match(ofType('ttsError')[0].error, /mid boom/);
  assert.strictEqual(ofType('playEnd').length, 0);

  // 9. 流式首包前失败（503）仍可重试成功
  reset();
  fetchQueue = [() => errorResponse(503), () => sseAudioResponse([pcmA])];
  listeners.message({ type: 'synthesize', text: '流式重试' }, { tab: { id: 1 } });
  await sleep(120);
  assert.strictEqual(fetchCalls.length, 2, '首包前失败可重试');
  assert.strictEqual(ofType('playChunk').length, 1);
  assert.strictEqual(ofType('ttsError').length, 0);
  assert.strictEqual(ofType('playChunkChars').length, 1);
  settings.mimo.stream = false;

  // 10. 流水线接入结构化风格前缀与语速指令；非法唱歌组合直接报错不发请求
  settings.mimo.singingMode = true;
  settings.mimo.dialect = '东北话';
  settings.mimo.styleTag = '开心';
  settings.mimo.speed = 9;
  reset();
  fetchQueue = [okJsonResponse];
  listeners.message({ type: 'synthesize', text: '你好' }, { tab: { id: 1 } });
  await sleep(80);
  let pipelineBody = JSON.parse(fetchCalls[0].options.body);
  assert.strictEqual(pipelineBody.messages[1].content, '(唱歌 东北话 开心)你好');
  assert.strictEqual(pipelineBody.messages[0].content, '语速很快，快速朗读');
  assert.strictEqual(ofType('ttsError').length, 0);

  settings.mimo.model = 'mimo-v2.5-tts-voicedesign';
  settings.mimo.voiceDesc = '测试音色';
  reset();
  fetchQueue = [];
  listeners.message({ type: 'synthesize', text: '你好' }, { tab: { id: 1 } });
  await sleep(80);
  assert.strictEqual(fetchCalls.length, 0, '非法唱歌组合不应发请求');
  assert.match(ofType('ttsError')[0].error, /唱歌模式仅支持/);

  // voicedesign 留空音色描述 → 默认描述；optimize_text_preview 在 audio
  settings.mimo.singingMode = false;
  settings.mimo.voiceDesc = '';
  settings.mimo.optimizePreview = true;
  settings.mimo.speed = 7;
  settings.mimo.dialect = '';
  settings.mimo.styleTag = '';
  reset();
  fetchQueue = [okJsonResponse];
  listeners.message({ type: 'synthesize', text: '你好' }, { tab: { id: 1 } });
  await sleep(80);
  pipelineBody = JSON.parse(fetchCalls[0].options.body);
  assert.strictEqual(pipelineBody.audio.optimize_text_preview, true);
  assert(!('voice' in pipelineBody.audio));
  assert(pipelineBody.messages[0].content.includes('自然、清晰、温柔的标准普通话女声'));
  assert(pipelineBody.messages[0].content.includes('语速偏快'));

  // 11. 弹窗试听消息：使用传入的当前表单配置，不读已保存设置，不加前缀到错误位置
  reset();
  fetchQueue = [okJsonResponse];
  const testRes = await listeners.message({
    type: 'synthesizeTest',
    text: '试听一下',
    mimo: {
      mode: 'direct', apiKey: 'k', model: 'mimo-v2.5-tts', voice: '冰糖',
      speed: 9, singingMode: true, dialect: '粤语', styleTag: '开心', director: '', stream: false,
    },
  }, { tab: { id: 1 } });
  assert.strictEqual(testRes.ok, true);
  assert.strictEqual(testRes.audioBase64, 'QUJD');
  assert.strictEqual(testRes.format, 'wav');
  pipelineBody = JSON.parse(fetchCalls[0].options.body);
  assert.strictEqual(pipelineBody.messages[1].content, '(唱歌 粤语 开心)试听一下');
  assert.strictEqual(pipelineBody.audio.voice, '冰糖');

  reset();
  const badServer = await listeners.message({ type: 'synthesizeTest', text: 'x', mimo: { mode: 'server', apiKey: 'k' } }, { tab: { id: 1 } });
  assert.strictEqual(badServer.ok, false);
  assert.match(badServer.error, /直连/);
  const badKey = await listeners.message({ type: 'synthesizeTest', text: 'x', mimo: { mode: 'direct', apiKey: '', model: 'mimo-v2.5-tts' } }, { tab: { id: 1 } });
  assert.strictEqual(badKey.ok, false);
  assert.match(badKey.error, /API Key/);
  const badSing = await listeners.message({
    type: 'synthesizeTest', text: 'x',
    mimo: { mode: 'direct', apiKey: 'k', model: 'mimo-v2.5-tts-voicedesign', voiceDesc: 'x', singingMode: true },
  }, { tab: { id: 1 } });
  assert.strictEqual(badSing.ok, false);
  assert.match(badSing.error, /唱歌模式仅支持/);
  assert.strictEqual(fetchCalls.length, 0);

  console.log('background sim ok');
})().catch(e => { console.error(e); process.exit(1); });
