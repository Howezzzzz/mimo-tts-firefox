// content.js 的状态机模拟测试：用最小的 DOM/AudioContext 桩跑通播放、重播、失败、暂停、导航和离开页面
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

function makeEl(id = '') {
  const listeners = {};
  return {
    id, style: {}, textContent: '', innerHTML: '', title: '',
    classList: { add() {}, remove() {} },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    offsetWidth: 320, offsetHeight: 34,
    getBoundingClientRect() { return { left: 0, top: 0 }; },
    _listeners: listeners,
    _click() { (listeners.click || []).forEach(fn => fn({})); },
  };
}

const ids = {};
const el = id => { const e = makeEl(id); ids[id] = e; return e; };
['tts-status', 'tts-pp', 'tts-prev', 'tts-next', 'tts-stop', 'tts-prog-bar', 'tts-prog-txt', 'tts-prog-wrap'].forEach(el);
const P = () => ids['tts-panel'];
const T = () => ids['tts-toast'];

const document = {
  createElement: () => makeEl(),
  body: { appendChild(e) { ids[e.id] = e; } },
  addEventListener() {},
  getElementById(id) { return ids[id] || null; },
};

const sent = [];
const activeIntervals = new Set();
const sources = [];
const contexts = [];
let decodeImpl = () => Promise.resolve({ duration: 1 });

class FakeCtx {
  constructor() {
    this.state = 'running';
    this.currentTime = 0;
    this.destination = {};
    this.gains = [];
    contexts.push(this);
  }
  resume() { this.state = 'running'; return Promise.resolve(); }
  suspend() { this.state = 'suspended'; return Promise.resolve(); }
  decodeAudioData() { return decodeImpl(); }
  createGain() {
    const g = { connect() {}, disconnect() {} };
    g.gain = { value: 1, effects: [], setTargetAtTime(v) { this.value = v; this.effects.push(v); } };
    this.gains.push(g);
    return g;
  }
  createBuffer(channels, length, sampleRate) {
    const data = new Float32Array(length);
    return {
      numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, _data: data,
      copyToChannel(src) { data.set(src); },
      getChannelData() { return data; },
    };
  }
  createBufferSource() {
    const s = { stopped: false, onended: null, buffer: null, startAt: 0, connect() {}, start(at) { s.startAt = at; }, stop() { s.stopped = true; } };
    sources.push(s);
    return s;
  }
}

const pagehideListeners = [];
const sandbox = {
  console,
  document,
  localStorage: { getItem: () => null, setItem() {} },
  browser: {
    runtime: {
      onMessage: { addListener(fn) { sandbox._listener = fn; } },
      sendMessage(msg) {
        sent.push(msg);
        if (msg?.type === 'navigate') return Promise.resolve({ ok: true });
        return Promise.resolve();
      },
    },
  },
  setTimeout, clearTimeout,
  setInterval(fn, ms) { const id = setInterval(fn, ms); activeIntervals.add(id); return id; },
  clearInterval(id) { activeIntervals.delete(id); clearInterval(id); },
  atob: s => Buffer.from(s, 'base64').toString('binary'),
  btoa: s => Buffer.from(s, 'binary').toString('base64'),
  window: {
    innerWidth: 1200, innerHeight: 800,
    getSelection: () => ({ toString: () => 'abc' }),
    AudioContext: FakeCtx,
    addEventListener(type, fn) { if (type === 'pagehide') pagehideListeners.push(fn); },
  },
  _listener: null,
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(__dirname + '/../firefox/content.js', 'utf8'), sandbox);

const send = msg => sandbox._listener(msg, {}, () => {});
const tick = () => new Promise(r => setTimeout(r, 20));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64 = Buffer.from('abc').toString('base64');

(async () => {
  // 1. 正常播放→结束：音量生效、面板收起、无定时器泄漏、通知后台播放完成
  send({ type: 'playStart', totalChars: 10, volume: 0.35 });
  assert.strictEqual(P().style.display, 'flex', 'playStart shows panel');
  send({ type: 'playChunk', audioBase64: b64, format: 'wav', chunkLen: 10, totalChars: 10, paragraphIndex: 0 });
  await tick();
  assert.strictEqual(sources.length, 1, 'first source scheduled');
  const ctx1 = contexts[contexts.length - 1];
  assert.strictEqual(ctx1.gains[0].gain.value, 0.35, 'playStart volume applied to master gain');
  send({ type: 'setVolume', volume: 0.6 });
  assert.strictEqual(ctx1.gains[0].gain.value, 0.6, 'live volume message updates gain');
  send({ type: 'playEnd' });
  sources[sources.length - 1].onended();
  await sleep(450);
  assert.strictEqual(P().style.display, 'none', 'panel hidden after finish');
  assert.strictEqual(activeIntervals.size, 0, 'no leaked ticker after finish');
  assert(sent.some(m => m.type === 'playbackDone'), 'playbackDone sent on completion');

  // 2. 播放中再次朗读：旧音频立即停止
  send({ type: 'playStart', totalChars: 5, volume: 0.8 });
  send({ type: 'playChunk', audioBase64: b64, format: 'wav', chunkLen: 5, totalChars: 5, paragraphIndex: 1 });
  await tick();
  const oldSrc = sources[sources.length - 1];
  send({ type: 'playStart', totalChars: 8, volume: 0.8 });
  assert.strictEqual(oldSrc.stopped, true, 'old source stopped on new playStart');
  assert.strictEqual(P().style.display, 'flex', 'new playStart keeps panel');
  send({ type: 'playChunk', audioBase64: b64, format: 'wav', chunkLen: 8, totalChars: 8, paragraphIndex: 2 });
  await tick();
  assert.strictEqual(sources.length, 3, 'new source scheduled');
  send({ type: 'playEnd' });
  sources[sources.length - 1].onended();
  await sleep(450);
  assert.strictEqual(P().style.display, 'none');

  // 3. 暂停/继续消息（快捷键 togglePlayback）
  send({ type: 'playStart', totalChars: 3, volume: 0.8 });
  send({ type: 'playChunk', audioBase64: b64, format: 'wav', chunkLen: 3, totalChars: 3, paragraphIndex: 0 });
  await tick();
  const ctx3 = contexts[contexts.length - 1];
  send({ type: 'togglePlayback' });
  assert.strictEqual(ctx3.state, 'suspended', 'togglePlayback pauses');
  assert.strictEqual(ids['tts-status'].textContent, '已暂停');
  send({ type: 'togglePlayback' });
  assert.strictEqual(ctx3.state, 'running', 'togglePlayback resumes');
  assert.strictEqual(ids['tts-status'].textContent, '播放中');
  send({ type: 'playEnd' });
  sources[sources.length - 1].onended();
  await sleep(450);

  // 4. 解码失败：队列空后不卡死，面板自动收起
  decodeImpl = () => Promise.reject(new Error('bad audio'));
  send({ type: 'playStart', totalChars: 3, volume: 0.8 });
  send({ type: 'playChunk', audioBase64: b64, format: 'wav', chunkLen: 3, totalChars: 3, paragraphIndex: 0 });
  send({ type: 'playEnd' });
  await sleep(500);
  assert.strictEqual(P().style.display, 'none', 'panel not stuck after decode failure');
  assert.strictEqual(activeIntervals.size, 0, 'no leaked ticker after decode failure');

  // 5. 错误提示可见：ttsError 后面板收起、toast 显示
  decodeImpl = () => Promise.resolve({ duration: 1 });
  send({ type: 'playStart', totalChars: 3, volume: 0.8 });
  send({ type: 'playChunk', audioBase64: b64, format: 'wav', chunkLen: 3, totalChars: 3, paragraphIndex: 0 });
  await tick();
  send({ type: 'ttsError', error: 'boom' });
  assert.strictEqual(P().style.display, 'none', 'panel hidden on error');
  assert.strictEqual(T().style.display, 'block', 'error toast visible');
  assert.strictEqual(T().textContent, '错误: boom');
  assert.strictEqual(activeIntervals.size, 0, 'no leaked ticker after error');

  // 6. 停止后迟到的 playEnd 不再弹“播放完成”
  send({ type: 'stopped' });
  await sleep(450);
  assert.strictEqual(T().textContent, '错误: boom', 'late playEnd ignored');
  T().style.display = 'none';

  // 7. 控制栏上一段/下一段发送导航消息
  const before = sent.length;
  ids['tts-prev']._click();
  ids['tts-next']._click();
  await tick();
  const navs = sent.slice(before).filter(m => m.type === 'navigate');
  assert.deepStrictEqual(navs.map(m => m.direction), [-1, 1]);

  // 8. 页面离开时通知后台停止
  send({ type: 'playStart', totalChars: 3, volume: 0.8 });
  const beforeHide = sent.length;
  pagehideListeners.forEach(fn => fn());
  assert(sent.slice(beforeHide).some(m => m.type === 'stop'), 'pagehide sends stop');
  send({ type: 'stopped' });
  assert.strictEqual(activeIntervals.size, 0, 'ticker cleared after stop');

  // 9. 时间轴推进：预取的两个段落按 AudioContext 时间判断当前段落并通知后台
  sent.length = 0;
  send({ type: 'playStart', totalChars: 8, volume: 0.8, sessionId: 7 });
  send({ type: 'playChunk', audioBase64: b64, format: 'wav', chunkLen: 4, totalChars: 8, paragraphIndex: 0 });
  send({ type: 'playChunk', audioBase64: b64, format: 'wav', chunkLen: 4, totalChars: 8, paragraphIndex: 1 });
  await tick();
  const ctx9 = contexts[contexts.length - 1];
  const sA = sources[sources.length - 2];
  const sB = sources[sources.length - 1];
  ctx9.currentTime = 1.05;
  sA.onended();
  assert(
    sent.some(m => m.type === 'currentParagraph' && m.paragraphIndex === 1 && m.sessionId === 7),
    '在播到第二段时上报 currentParagraph',
  );
  send({ type: 'playEnd' });
  ctx9.currentTime = 2.1;
  sB.onended();
  send({ type: 'stopped' });
  assert.strictEqual(activeIntervals.size, 0);

  // 10. 直连流式 PCM16：按增量解码、奇数字节跨增量携带、边收边播并按片段完成计入进度
  sent.length = 0;
  const srcCountBefore = sources.length;
  const pcm1 = Buffer.from([0x00, 0x00, 0x00, 0x40]); // 2 samples: 0, +0.5
  const pcm2 = Buffer.from([0x00, 0xc0, 0x00]);       // 1 sample: -0.5, 余 0x00 留到下一增量
  const pcm3 = Buffer.from([0x00]);                   // 与残留 0x00 拼成 1 sample: 0
  send({ type: 'playStart', totalChars: 10, volume: 0.8, sessionId: 8 });
  send({ type: 'playChunk', audioBase64: pcm1.toString('base64'), format: 'pcm16', chunkLen: 0, totalChars: 10, paragraphIndex: 0, streamFirst: true });
  send({ type: 'playChunk', audioBase64: pcm2.toString('base64'), format: 'pcm16', chunkLen: 0, totalChars: 10, paragraphIndex: 0, streamFirst: false });
  send({ type: 'playChunk', audioBase64: pcm3.toString('base64'), format: 'pcm16', chunkLen: 0, totalChars: 10, paragraphIndex: 0, streamFirst: false });
  await tick();
  const pcmSources = sources.slice(srcCountBefore);
  assert.strictEqual(pcmSources.length, 3);
  assert(pcmSources.every(s => s.buffer && s.buffer.sampleRate === 24000), 'PCM 按 24kHz 创建 AudioBuffer');
  assert.deepStrictEqual(pcmSources.map(s => s.buffer.length), [2, 1, 1], '奇数字节跨增量拼接');
  assert(Math.abs(pcmSources[0].buffer._data[1] - 0.5) < 1e-4);
  assert(Math.abs(pcmSources[1].buffer._data[0] + 0.5) < 1e-4);
  send({ type: 'playChunkChars', chunkLen: 10 });
  send({ type: 'playEnd' });
  pcmSources.forEach(s => { if (s.onended) s.onended(); });
  await sleep(450);
  assert.strictEqual(P().style.display, 'none', 'PCM 流式播放完成后收起面板');
  assert.strictEqual(activeIntervals.size, 0);

  console.log('content sim ok');
})().catch(e => { console.error(e); process.exit(1); });
