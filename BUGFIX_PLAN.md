# Bug 修复方案（对应审计报告 14 条）

按优先级分 6 组实施。每组的改动都很小，建议按顺序做、每组做完手工验证一次。

---

## A. 播放状态与定时器（修 #1 #2 #3 #4 #13 #14）

改动集中在 `firefox/content.js` 和 `firefox/background.js` 的一条新消息 `playStart`。

### A1. 定时器清理（#1 #13）

`firefox/content.js` 进度相关变量旁新增：

```js
let doneTimer = null, toastTimer = null;
```

`showToast` 记录并清除上一个定时器：

```js
function showToast(msg, duration = 2000) {
  toast.textContent = msg;
  toast.style.display = 'block';
  clearTimeout(toastTimer);
  if (duration > 0) toastTimer = setTimeout(() => { toast.style.display = 'none'; }, duration);
}
```

`stopTicker` 真正清除 interval：

```js
function stopTicker() { if (ticker) { clearInterval(ticker); ticker = null; } }
```

`showBusy` 开头加 `clearTimeout(doneTimer);`，`clearBusy` 开头也加 `clearTimeout(doneTimer);`。
这样新一轮朗读或手动停止都会取消上一条“400ms 后显示播放完成”的定时器。

### A2. 统一完成判定 `checkDone`（#4 #13）

新增：

```js
function checkDone() {
  if (!allDone || scheduling || activeSources.length || queue.length) return;
  allDone = false;
  setBar(100);
  document.getElementById('tts-prog-txt').textContent = '0s';
  clearTimeout(doneTimer);
  doneTimer = setTimeout(() => clearBusy('播放完成'), 400);
}
```

三处改为调用它：

- `src.onended`：

```js
src.onended = () => {
  activeSources = activeSources.filter(s => s !== src);
  if (myToken === playToken) checkDone();
};
```

- `pump` 的 `finally`：

```js
} finally {
  scheduling = false;
  if (queue.length) pump();
  else if (myToken === playToken) checkDone();
}
```

（`queue.length` 不再判断 token：新朗读已清空旧队列并放入新块，旧解码结束时要接着泵新队列，否则新音频会卡住。）

- `playEnd` 分支：

```js
if (msg.type === 'playEnd') { if (isBusy) { allDone = true; checkDone(); } }
```

条件里的 `!scheduling` 解决“正在解码下一段时被提前判完成”；解码失败 `continue` 后队列变空，`finally` 里的 `checkDone()` 会关闭面板，不再卡死。`playEnd` 加 `isBusy` 防止停止后才到达的旧消息把面板重新关掉。

另外实施时顺手补了一处审计漏掉的 bug：`ttsError` 原代码先 `showToast` 再 `clearBusy()`（无参数分支会立刻隐藏 toast），错误提示从来看不见。改为先 `clearBusy()` 再 `showToast('错误: ' + msg.error, 3000)`。

`stopAll` 顺手清掉 `allDone` 和定时器：

```js
function stopAll() {
  playToken++;
  allDone = false;
  clearTimeout(doneTimer);
  stopAudio();
}
```

### A3. 新增 `playStart` 消息（#2 #3）

`firefox/background.js` 的 `pipelineSynthesize`，在 `if (tag) chunks[0] = ...` 之后、`try` 之前加：

```js
const totalChars = chunks.reduce((a, c) => a + c.length, 0);
browser.tabs.sendMessage(tabId, { type: 'playStart', totalChars }).catch(() => {});
```

`firefox/content.js` 的消息监听新增（放在 `playChunk` 之前）：

```js
if (msg.type === 'playStart') {
  stopAll();
  isPaused = false;
  totalChars = msg.totalChars || 0;
  scheduledChars = 0; scheduledDur = 0;
  setBar(0);
  document.getElementById('tts-prog-txt').textContent = '--:--';
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  showBusy('合成中…');
  startTicker();
}
```

`playChunk` 分支简化为只入队（状态已由 `playStart` 建立）：

```js
if (msg.type === 'playChunk') {
  enqueueChunk(msg.audioBase64, msg.format, msg.index, msg.total, msg.chunkLen, msg.totalChars);
}
```

效果：无论点浮动按钮还是右键，每次新朗读都会先 `stopAll()` 停掉旧音频、清除暂停、把 `timelineStart/nextStartAt/scheduledChars/scheduledDur` 全部归零。`doRead()` 保留现有同步反馈，重复重置无副作用。

可选（跨标签页）：background 记录 `lastTabId`，新流水线启动时如果切了标签，给旧标签发 `{ type: 'stopped' }`，避免 A 页残留音频和 B 页重叠。

### A4. 暂停状态文字（#14）

`tts-pp` 点击处理末尾加：

```js
document.getElementById('tts-status').textContent = isPaused ? '已暂停' : '播放中';
```

---

## B. 合成与分段（修 #5 #6 #7）

均在 `firefox/background.js`。

### B1. 流式请求：残留 buffer + 中途报错（#5）

`synthesizeMiMoDirect` 的流式解析改成先抽一个行处理函数，循环结束后再处理一次 `buf`，最后 `if (err) throw`（去掉 `&& pcmChunks.length === 0`）：

```js
const handleLine = (line) => {
  const s = line.trim();
  if (!s.startsWith('data:')) return;
  const payloadStr = s.slice(5).trim();
  if (payloadStr === '[DONE]') return;
  try {
    const obj = JSON.parse(payloadStr);
    if (obj.error) err = obj.error.message || JSON.stringify(obj.error);
    const d = obj.choices?.[0]?.delta?.audio?.data;
    if (d) pcmChunks.push(Uint8Array.from(atob(d), c => c.charCodeAt(0)));
  } catch { /* 心跳或非 JSON 行，忽略 */ }
};
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += decoder.decode(value, { stream: true });
  const lines = buf.split('\n');
  buf = lines.pop();
  lines.forEach(handleLine);
}
if (buf.trim()) handleLine(buf);
if (err) throw new Error('MiMo 流式错误: ' + err);
```

### B2. 本地服务 SSE：错误不再被当 base64（#6）

`synthesizeMiMo` 内 `for (const line of lines)` 里的 `try/catch` 改为先判断 JSON、再决定是否 base64：

```js
let obj = null;
try { obj = JSON.parse(payload); } catch { /* 非 JSON，按 base64 音频块处理 */ }
if (obj) {
  if (obj.error) throw new Error(typeof obj.error === 'string' ? obj.error : JSON.stringify(obj.error));
  continue;
}
pcmChunks.push(Uint8Array.from(atob(payload), c => c.charCodeAt(0)));
```

同样在读取循环结束后补一行处理 `buffer` 里的残留内容（可选，与 B1 一致）。

### B3. `splitText` 取最靠后的标点（#7）

把原循环改成累加最大切点：

```js
let cut = -1;
const area = remaining.slice(0, maxChars);
for (const ch of ['。', '！', '？', '\n', '；', '，']) {
  const idx = area.lastIndexOf(ch);
  if (idx + 1 > cut) cut = idx + 1;
}
if (cut <= 0) cut = maxChars;
```

验证用例：`'第一句。' + '接下来是一段很长的话，'.repeat(40) + '结尾。'`（447 字）应切成 `[297, 146]`，不再出现 4 字一段。

可选：`cut === maxChars` 且落在英文单词中间时，退到 `area` 里最后一个空格处切。

---

## C. 设置保存不丢字段（修 #8）

`firefox/popup.js` 保存事件：

```js
const prev = (await browser.storage.local.get('ttsSettings')).ttsSettings || {};
const prevMimo = prev.mimo || {};
const oldRef = prevMimo.refAudio || '';
```

两个分支都以 `prevMimo` 为底展开，并删掉直连分支里的 `autoDirector: false`：

```js
mimo: mimoMode === 'direct' ? {
  ...prevMimo,
  mode: 'direct',
  // …原有字段照旧
} : {
  ...prevMimo,
  mode: 'server',
  // …原有字段照旧
}
```

这样服务模式保存时会保留 `voiceDesc / optimizePreview / refAudio / styleTag / stream`，直连保存也不会再把 `autoDirector` 写死为 false。

---

## D. content 脚本杂项（修 #9 #10）

`firefox/content.js`：

### D1. `getFullText` 排除注入元素（#9）

读取前临时隐藏、读完恢复，保持 `innerText` 的块级换行：

```js
if (msg.type === 'getFullText') {
  const els = ['tts-read-aloud-btn', 'tts-panel', 'tts-toast'].map(id => document.getElementById(id));
  const prev = els.map(el => el && el.style.display);
  els.forEach(el => { if (el) el.style.display = 'none'; });
  const text = document.body.innerText.trim();
  els.forEach((el, i) => { if (el) el.style.display = prev[i]; });
  sendResponse(text);
}
```

### D2. 位置数据解析加保护（#10）

```js
try {
  const savedPos = localStorage.getItem('tts-btn-pos');
  if (savedPos) {
    const { left, top } = JSON.parse(savedPos);
    posX = parseInt(left) || posX;
    posY = parseInt(top) || posY;
  }
} catch { /* 忽略损坏数据 */ }
```

---

## E. 删除死代码（修 #12）

- `firefox/background.js:355-382`：整段 `handleSynthesize` 及注释删除。
- `firefox/content.js:336-346`：`if (msg.type === 'playAudio') { ... }` 整块删除。

---

## F. 自检脚本（修 #11）

新增 `test/selftest.cjs`（零依赖，Node 18+）：

```js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../firefox/background.js'), 'utf8');
const stub = {
  runtime: { onInstalled: { addListener() {} }, onMessage: { addListener() {} } },
  contextMenus: { create() {}, onClicked: { addListener() {} } },
  tabs: {}, storage: { local: { get: async () => ({}) } },
};
const api = new Function('browser', 'fetch', src + '; return { splitText, buildMiMoWavHeader, synthesizeMiMoDirect };')(stub, fakeFetch);

// WAV 头：RIFF/WAVE 标记与长度字段
const h = buildMiMoWavHeader(1000, 24000);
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
assert(chunks[0].length > 100);
assert.strictEqual(chunks.join(''), s);

// 流式：收到音频后服务端报错必须抛错，不能返回残缺音频
function fakeFetch() {
  return Promise.resolve({
    ok: true,
    body: new ReadableStream({
      start(c) {
        const enc = new TextEncoder();
        c.enqueue(enc.encode('data: {"choices":[{"delta":{"audio":{"data":"AAAA"}}}]}\n'));
        c.enqueue(enc.encode('data: {"error":{"message":"boom"}}\n'));
        c.close();
      },
    }),
  });
}
api.synthesizeMiMoDirect('hi', { apiKey: 'k', stream: true })
  .then(() => { throw new Error('应当抛错'); })
  .catch(e => assert.match(e.message, /boom/))
  .then(() => console.log('selftest ok'));
```

运行：`node test/selftest.cjs`

---

## 实施顺序与验证

| 顺序 | 改动 | 手工验证 |
|---|---|---|
| 1 | A（content + background） | ① 播放完成后进度文字不再变化 ② 播放中右键新选一段：旧音频立刻停，只播新的 ③ 连续两次右键朗读：第二次进度/剩余时间正常 ④ 暂停时状态显示“已暂停” ⑤ 播放完 0.4s 内马上再点朗读：面板不被旧定时器关掉 |
| 2 | B（background） | 长文首段不再只有几个字；`node test/selftest.cjs` 通过；本地服务返回错误时提示原始错误信息 |
| 3 | C（popup） | 直连填音色描述/风格/参考音频 → 切服务保存 → 切回直连：字段仍在 |
| 4 | D（content） | 选中文字后右键“朗读全文”：开头结尾不含 🔊 / 播放中字样；`localStorage.setItem('tts-btn-pos','坏数据')` 后刷新页面，按钮与右键仍可用 |
| 5 | E | 全局搜索 `handleSynthesize`、`playAudio` 无残留引用 |
| 6 | F | `node test/selftest.cjs` 输出 `selftest ok` |

整体风险低。唯一需要重点回归的是 A3（新增 `playStart`）：浮动按钮、右键全文、右键选中、暂停/继续、停止、连续朗读这 6 条路径各走一遍。
