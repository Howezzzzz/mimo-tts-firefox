const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../firefox/background.js'), 'utf8');
const stub = {
  runtime: { onInstalled: { addListener() {} }, onMessage: { addListener() {} } },
  contextMenus: { create() {}, onClicked: { addListener() {} } },
  tabs: {}, storage: { local: { get: async () => ({}) } },
};
let fetchImpl = () => Promise.reject(new Error('fetch not mocked'));
const api = new Function('browser', 'fetch', src + '; return { splitText, buildMiMoWavHeader, synthesizeMiMoDirect };')(
  stub,
  (...args) => fetchImpl(...args),
);

function sseResponse(lines, withTrailingNewline) {
  const enc = new TextEncoder();
  return Promise.resolve({
    ok: true,
    body: new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(lines.join('\n') + (withTrailingNewline ? '\n' : '')));
        c.close();
      },
    }),
  });
}

(async () => {
  // WAV 头：RIFF/WAVE 标记与长度字段
  const h = api.buildMiMoWavHeader(1000, 24000);
  const dv = new DataView(h.buffer);
  assert.strictEqual(Buffer.from(h.slice(0, 4)).toString(), 'RIFF');
  assert.strictEqual(dv.getUint32(4, true), 1036);
  assert.strictEqual(dv.getUint32(24, true), 24000);
  assert.strictEqual(dv.getUint32(40, true), 1000);

  // 切段：短句不切；长句每段 ≤300；优先最靠后的标点
  assert.deepStrictEqual(api.splitText('短句。'), ['短句。']);
  const s = '第一句。' + '接下来是一段很长的话，'.repeat(40) + '结尾。';
  const chunks = api.splitText(s);
  assert(chunks.every(c => c.length <= 300));
  assert(chunks[0].length > 100, '首段应在最靠后的逗号处切，而不是句号处');
  assert.strictEqual(chunks.join(''), s);

  // 流式：收到音频后服务端报错必须抛错，不能返回残缺音频
  fetchImpl = () => sseResponse([
    'data: {"choices":[{"delta":{"audio":{"data":"AAAA"}}}]}',
    'data: {"error":{"message":"boom"}}',
  ], true);
  await assert.rejects(
    api.synthesizeMiMoDirect('hi', { apiKey: 'k', stream: true }),
    /boom/,
  );

  // 流式：末尾没有换行符的最后一个事件不能丢
  fetchImpl = () => sseResponse([
    'data: {"choices":[{"delta":{"audio":{"data":"AAAA"}}}]}',
  ], false);
  const r = await api.synthesizeMiMoDirect('hi', { apiKey: 'k', stream: true });
  const wav = Buffer.from(r.audioBase64, 'base64');
  assert.strictEqual(wav.length, 44 + 3);
  assert.strictEqual(wav.subarray(0, 4).toString(), 'RIFF');

  console.log('selftest ok');
})().catch(e => { console.error(e); process.exit(1); });
