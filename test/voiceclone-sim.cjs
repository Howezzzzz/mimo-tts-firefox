// voiceclone.js 选择页测试：格式/大小校验、保存 data URI、自动关闭标签页、清除
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const ids = {};
function makeEl(id) {
  const listeners = {};
  return {
    id, value: '', textContent: '', className: '', disabled: false, files: [],
    addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
    dispatch(t) { (listeners[t] || []).forEach(fn => fn({})); },
  };
}
['ref-file', 'status', 'current', 'clear-btn', 'close-btn'].forEach(id => { ids[id] = makeEl(id); });
ids['clear-btn'].disabled = true;

let ttsSettings = {};
const removedTabs = [];
const timers = [];
const browser = {
  storage: {
    local: {
      async get() { return { ttsSettings: JSON.parse(JSON.stringify(ttsSettings)) }; },
      async set(obj) { ttsSettings = JSON.parse(JSON.stringify(obj.ttsSettings)); },
    },
  },
  tabs: {
    async getCurrent() { return { id: 42 }; },
    async remove(id) { removedTabs.push(id); },
  },
};
class FakeFileReader {
  readAsDataURL(file) {
    this.result = `data:${file.type || 'application/octet-stream'};base64,${file.b64}`;
    setImmediate(() => { if (this.onload) this.onload(); });
  }
}
const sandbox = {
  console, browser, FileReader: FakeFileReader,
  document: { getElementById: id => ids[id] || null },
  setTimeout(fn) { timers.push(fn); return timers.length; },
  window: { close() { sandbox._windowClosed = true; } },
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(__dirname + '/../firefox/voiceclone.js', 'utf8'), sandbox);
const wait = () => new Promise(r => setImmediate(r));

function setFile(name, type, size, b64 = Buffer.from('abc').toString('base64')) {
  ids['ref-file'].files = [{ name, type, size, b64 }];
  ids['ref-file'].dispatch('change');
}

(async () => {
  await wait();
  assert.strictEqual(ids['current'].textContent, '未保存参考音频');
  assert.strictEqual(ids['clear-btn'].disabled, true);

  // 不支持的格式：报错且不写入
  setFile('voice.ogg', 'audio/ogg', 100);
  await wait();
  assert.match(ids['status'].textContent, /仅支持 mp3 \/ wav/);
  assert.strictEqual(ttsSettings.mimo, undefined);

  // 超过 Base64 10MB
  setFile('big.wav', 'audio/wav', 8 * 1024 * 1024);
  await wait();
  assert.match(ids['status'].textContent, /超过 10MB/);
  assert.strictEqual(ttsSettings.mimo, undefined);

  // 合法 wav：保存 data URI、刷新当前状态、安排自动关闭
  setFile('sample.wav', 'audio/wav', 1000, Buffer.from('RIFFxxxx').toString('base64'));
  await wait(); await wait();
  assert(ttsSettings.mimo.refAudio.startsWith('data:audio/wav;base64,'));
  assert.match(ids['status'].textContent, /已保存：sample\.wav（audio\/wav/);
  assert.match(ids['current'].textContent, /本地样本（audio\/wav/);
  assert.strictEqual(ids['clear-btn'].disabled, false);
  assert.strictEqual(timers.length, 1, '保存成功后安排自动关闭');
  timers[0]();
  await wait();
  assert.deepStrictEqual(removedTabs, [42], '自动关闭当前标签页');

  // 清除：立即写入空值并刷新状态
  ids['clear-btn'].dispatch('click');
  await wait();
  assert.strictEqual(ttsSettings.mimo.refAudio, '');
  assert.strictEqual(ids['current'].textContent, '未保存参考音频');
  assert.match(ids['status'].textContent, /已清除/);

  console.log('voiceclone sim ok');
})().catch(e => { console.error(e); process.exit(1); });
