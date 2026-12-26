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
const api = new Function(
  'browser', 'fetch',
  src + '; return { splitText, buildChunks, findNavigationIndex, buildMiMoWavHeader, synthesizeMiMoDirect, isRetryableError };',
)(stub, (...args) => fetchImpl(...args));

function sseResponse(lines, { trailingNewline = true, status = 200, headers = {} } = {}) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(lines.join('\n') + (trailingNewline ? '\n' : '')));
      c.close();
    },
  });
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => headers[name] ?? null },
    text: () => Promise.resolve('error body'),
    body,
  });
}

(async () => {
  // 1. WAV 头：RIFF/WAVE 标记与长度字段
  const h = api.buildMiMoWavHeader(1000, 24000);
  const dv = new DataView(h.buffer);
  assert.strictEqual(Buffer.from(h.slice(0, 4)).toString(), 'RIFF');
  assert.strictEqual(dv.getUint32(4, true), 1036);
  assert.strictEqual(dv.getUint32(24, true), 24000);
  assert.strictEqual(dv.getUint32(40, true), 1000);

  // 2. 切段：短句不切；长句每段 ≤300；优先最靠后的标点；标点太靠前时按长度切
  assert.deepStrictEqual(api.splitText('短句。'), ['短句。']);
  const s = '第一句。' + '接下来是一段很长的话，'.repeat(40) + '结尾。';
  const chunks = api.splitText(s);
  assert(chunks.every(c => c.length <= 300));
  assert(chunks[0].length > 100, '首段应在最靠后的逗号处切，而不是句号处');
  assert.strictEqual(chunks.join(''), s);
  const early = '第一句。' + '啊'.repeat(400);
  assert.strictEqual(api.splitText(early)[0].length, 300, '标点太靠前时应按 300 字切');

  // 3. 段落分段与导航目标
  const built = api.buildChunks(['第一段。', '', '第二段。'], true);
  assert.deepStrictEqual(built.map(c => c.paragraphIndex), [0, 2]);
  assert.deepStrictEqual(api.buildChunks(['选中文字'], false).map(c => c.paragraphIndex), [-1]);
  const navChunks = [
    { text: 'a', paragraphIndex: 0 },
    { text: 'b1', paragraphIndex: 1 },
    { text: 'b2', paragraphIndex: 1 },
    { text: 'c', paragraphIndex: 2 },
  ];
  assert.strictEqual(api.findNavigationIndex(navChunks, 0, -1), -1);
  assert.strictEqual(api.findNavigationIndex(navChunks, 1, -1), 0);
  assert.strictEqual(api.findNavigationIndex(navChunks, 2, 1), 3);
  assert.strictEqual(api.findNavigationIndex(navChunks, 2, -1), 0);
  assert.strictEqual(api.findNavigationIndex(navChunks, 3, -1), 1);
  assert.strictEqual(api.findNavigationIndex(navChunks, 3, 1), -1);
  assert.strictEqual(api.findNavigationIndex([{ text: 'x', paragraphIndex: -1 }], 0, 1), -1);

  // 4. 错误分类
  assert.strictEqual(api.isRetryableError({ status: 400 }), false);
  assert.strictEqual(api.isRetryableError({ status: 401 }), false);
  assert.strictEqual(api.isRetryableError({ status: 429 }), true);
  assert.strictEqual(api.isRetryableError({ status: 503 }), true);
  assert.strictEqual(api.isRetryableError({ retryable: false }), false);
  assert.strictEqual(api.isRetryableError(new Error('network')), true);

  // 5. 流式：中途报错必须抛错，不能返回残缺音频
  fetchImpl = () => sseResponse([
    'data: {"choices":[{"delta":{"audio":{"data":"AAAA"}}}]}',
    'data: {"error":{"message":"boom"}}',
  ]);
  await assert.rejects(
    api.synthesizeMiMoDirect('hi', { apiKey: 'k', stream: true }),
    /boom/,
  );

  // 6. 流式：末尾没有换行符的最后一个事件不能丢
  fetchImpl = () => sseResponse([
    'data: {"choices":[{"delta":{"audio":{"data":"AAAA"}}}]}',
  ], { trailingNewline: false });
  let r = await api.synthesizeMiMoDirect('hi', { apiKey: 'k', stream: true });
  let wav = Buffer.from(r.audioBase64, 'base64');
  assert.strictEqual(wav.length, 44 + 3);
  assert.strictEqual(wav.subarray(0, 4).toString(), 'RIFF');

  // 7. 流式：标准空行分隔的多个事件 + 无空行分隔的兼容
  const b64 = Buffer.from([1, 2, 3, 4]).toString('base64');
  const event = `data: {"choices":[{"delta":{"audio":{"data":"${b64}"}}}]}`;
  fetchImpl = () => sseResponse([event, '', event, '', 'data: [DONE]', '']);
  r = await api.synthesizeMiMoDirect('hi', { apiKey: 'k', stream: true });
  wav = Buffer.from(r.audioBase64, 'base64');
  assert.strictEqual(wav.length, 44 + 8);
  assert.strictEqual(new DataView(wav.buffer, wav.byteOffset).getUint32(24, true), 24000);
  fetchImpl = () => sseResponse([event, event]);
  r = await api.synthesizeMiMoDirect('hi', { apiKey: 'k', stream: true });
  assert.strictEqual(Buffer.from(r.audioBase64, 'base64').length, 44 + 8);

  // 8. 空音频流报可重试错误
  fetchImpl = () => sseResponse(['data: [DONE]']);
  await assert.rejects(
    api.synthesizeMiMoDirect('hi', { apiKey: 'k', stream: true }),
    /未收到音频/,
  );

  // 9. HTTP 错误：4xx 不可重试；429 读取 Retry-After
  fetchImpl = () => sseResponse([], { status: 400 });
  await assert.rejects(
    api.synthesizeMiMoDirect('hi', { apiKey: 'k' }),
    e => e.status === 400 && api.isRetryableError(e) === false,
  );
  fetchImpl = () => sseResponse([], { status: 429, headers: { 'Retry-After': '3' } });
  await assert.rejects(
    api.synthesizeMiMoDirect('hi', { apiKey: 'k' }),
    e => e.status === 429 && e.retryAfterMs === 3000 && api.isRetryableError(e) === true,
  );

  console.log('selftest ok');
})().catch(e => { console.error(e); process.exit(1); });
