// popup.js 表单联动测试：新字段加载/保存、模板、试听当前配置、参考音频状态与清除
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const ids = {};
function makeEl(id, init = {}) {
  const el = {
    id, value: '', checked: false, textContent: '', innerHTML: '', hidden: true, src: '', files: [],
    style: {}, _classes: new Set(), _listeners: {},
    classList: {
      toggle(c, force) {
        const on = force === undefined ? !el._classes.has(c) : !!force;
        if (on) el._classes.add(c); else el._classes.delete(c);
      },
      contains: c => el._classes.has(c),
      add(c) { el._classes.add(c); },
      remove(c) { el._classes.delete(c); },
    },
    addEventListener(type, fn) { (el._listeners[type] ||= []).push(fn); },
    dispatch(type, ev = {}) { (el._listeners[type] || []).forEach(fn => fn(ev)); },
    dispatchEvent(ev) { el.dispatch(ev.type, ev); },
    appendChild() {},
    removeAttribute(name) { if (name === 'src') el.src = ''; },
    play() { el.played = (el.played || 0) + 1; return Promise.resolve(); },
    pause() { el.pauseCalls = (el.pauseCalls || 0) + 1; },
    focus() {},
    ...init,
  };
  ids[id] = el;
  return el;
}

const allIds = [
  'app-version', 'engine', 'volume', 'volume-value', 'mimo-mode', 'mimo-settings', 'astra-settings', 'moss-settings',
  'mimo-api', 'mimo-apikey', 'mimo-model', 'mimo-voice-direct', 'mimo-voice-desc', 'mimo-optimize-preview',
  'mimo-singing', 'mimo-speed', 'mimo-dialect', 'mimo-ref-url', 'mimo-ref-pick', 'mimo-ref-status', 'mimo-ref-clear',
  'mimo-style-tag', 'mimo-stream', 'mimo-director-direct', 'mimo-director-template', 'mimo-server', 'mimo-director',
  'mimo-auto-director', 'astra-server', 'astra-avatar', 'astra-v2', 'moss-server', 'moss-ref-audio', 'mimo-voice',
  'mimo-refresh', 'astra-refresh', 'mimo-direct-box', 'mimo-server-box', 'mimo-v-preset', 'mimo-v-vd', 'mimo-v-vc',
  'test-text', 'test-btn', 'test-status', 'test-audio', 'save-btn', 'save-status',
];
allIds.forEach(id => makeEl(id));
ids['mimo-dialect'].value = '';
ids['mimo-speed'].value = '5';
ids['mimo-model'].value = 'mimo-v2.5-tts';

const largeDataUri = 'data:audio/mpeg;base64,' + 'A'.repeat(1024);
const stored = {
  engine: 'mimo', volume: 65,
  mimo: {
    mode: 'direct', api: 'https://api.xiaomimimo.com/v1/chat/completions', apiKey: 'k', model: 'mimo-v2.5-tts',
    voice: '冰糖', voiceDesc: '', optimizePreview: false, refAudio: largeDataUri,
    styleTag: '开心', singingMode: true, dialect: '粤语', speed: 9, stream: false, director: '旧指令',
  },
  astra: { server: 'http://localhost:5000', avatar: 'chenxing', useV2: false },
  moss: { server: 'http://localhost:18083', refAudio: 'assets/audio/zh_1.wav' },
};
const sent = [];
const tabsCreated = [];
const browser = {
  storage: {
    local: {
      async get() { return { ttsSettings: JSON.parse(JSON.stringify(stored)) }; },
      async set(obj) { Object.assign(stored, JSON.parse(JSON.stringify(obj.ttsSettings))); },
    },
  },
  tabs: {
    async create(opts) { tabsCreated.push(opts); return { id: 99 }; },
  },
  runtime: {
    getManifest: () => ({ version: '1.6.2' }),
    getURL: p => 'moz-extension://test/' + p,
    async sendMessage(msg) { sent.push(msg); return { ok: true, audioBase64: 'QUJD', format: 'wav' }; },
  },
};

class FakeEvent { constructor(type) { this.type = type; } }
const sandbox = {
  console, browser, Event: FakeEvent,
  document: { getElementById: id => ids[id] || null },
  fetch: () => Promise.reject(new Error('offline')),
  setTimeout: () => 0, clearTimeout() {},
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(__dirname + '/../firefox/popup.js', 'utf8'), sandbox);
const wait = () => new Promise(r => setImmediate(r));

(async () => {
  await wait(); await wait();

  // 1. 加载旧配置：新字段默认与状态展示
  assert.strictEqual(ids['app-version'].textContent, 'v1.6.2');
  assert.strictEqual(ids['volume'].value, 65);
  assert.strictEqual(ids['mimo-speed'].value, '9');
  assert.strictEqual(ids['mimo-dialect'].value, '粤语');
  assert.strictEqual(ids['mimo-singing'].checked, true);
  assert.strictEqual(ids['mimo-ref-url'].value, '');
  assert.match(ids['mimo-ref-status'].textContent, /已保存本地样本：audio\/mpeg，约 \d+ KB/);

  // 1b. 选择文件按钮改为打开新标签页（避免 Firefox 弹窗被文件选择框关闭）
  ids['mimo-ref-pick'].dispatch('click');
  await wait();
  assert.strictEqual(tabsCreated.length, 1);
  assert.strictEqual(tabsCreated[0].url, 'moz-extension://test/voiceclone.html');

  // 2. 导演模板按钮
  ids['mimo-director-template'].dispatch('click');
  assert(ids['mimo-director-direct'].value.includes('角色：'));
  assert(ids['mimo-director-direct'].value.includes('- 咬字与情绪：'));

  // 3. 切到非预置模型自动取消唱歌；切回后可重新勾选
  ids['mimo-model'].value = 'mimo-v2.5-tts-voiceclone';
  ids['mimo-model'].dispatch('change');
  assert.strictEqual(ids['mimo-singing'].checked, false);
  assert.strictEqual(ids['mimo-v-vc'].classList.contains('hidden'), false);
  ids['mimo-model'].value = 'mimo-v2.5-tts';
  ids['mimo-model'].dispatch('change');
  ids['mimo-singing'].checked = true;

  // 4. 试听使用当前未保存的表单配置，不写 storage
  ids['test-text'].value = '试听文本';
  sent.length = 0;
  ids['test-btn'].dispatch('click');
  await wait(); await wait();
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'synthesizeTest');
  assert.strictEqual(sent[0].text, '试听文本');
  const testCfg = sent[0].mimo;
  assert.strictEqual(testCfg.mode, 'direct');
  assert.strictEqual(testCfg.model, 'mimo-v2.5-tts');
  assert.strictEqual(testCfg.voice, '冰糖');
  assert.strictEqual(testCfg.styleTag, '开心');
  assert.strictEqual(testCfg.singingMode, true);
  assert.strictEqual(testCfg.dialect, '粤语');
  assert.strictEqual(testCfg.speed, 9);
  assert.strictEqual(testCfg.refAudio, largeDataUri);
  assert.strictEqual(testCfg.director, ids['mimo-director-direct'].value);
  assert.strictEqual(ids['test-audio'].src, 'data:audio/wav;base64,QUJD');
  assert.strictEqual(ids['test-audio'].hidden, false);
  assert.strictEqual(ids['test-audio'].played, 1);
  assert.match(ids['test-status'].textContent, /正在播放/);

  // 5. 保存新字段
  ids['mimo-style-tag'].value = '开心 温柔';
  ids['mimo-speed'].value = '7';
  ids['mimo-dialect'].value = '四川话';
  ids['save-btn'].dispatch('click');
  await wait(); await wait();
  assert.strictEqual(stored.mimo.speed, 7);
  assert.strictEqual(stored.mimo.dialect, '四川话');
  assert.strictEqual(stored.mimo.singingMode, true);
  assert.strictEqual(stored.mimo.styleTag, '开心 温柔');
  assert.strictEqual(stored.mimo.refAudio, largeDataUri);
  assert.strictEqual(stored.mimo.voiceDesc, '');

  // 6. 清除参考音频后保存 → refAudio 为空，不回退旧样本
  ids['mimo-ref-clear'].dispatch('click');
  assert.match(ids['mimo-ref-status'].textContent, /已清除参考音频/);
  assert.strictEqual(ids['mimo-ref-url'].value, '');
  ids['save-btn'].dispatch('click');
  await wait(); await wait();
  assert.strictEqual(stored.mimo.refAudio, '');

  // 7. 缺 API Key 时试听不发送消息
  ids['mimo-apikey'].value = '';
  sent.length = 0;
  ids['test-btn'].dispatch('click');
  await wait();
  assert.strictEqual(sent.length, 0);
  assert.match(ids['test-status'].textContent, /请先填写 API Key/);
  assert.strictEqual(ids['test-audio'].played, 1);

  console.log('popup sim ok');
})().catch(e => { console.error(e); process.exit(1); });
