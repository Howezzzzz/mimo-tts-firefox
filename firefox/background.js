// ── 多引擎 TTS 适配层（Firefox 版，browser.* API）──

const DEFAULTS = {
  engine: 'mimo',
  volume: 80,
  mimo: { mode: 'direct', server: 'http://localhost:18900', api: 'https://api.xiaomimimo.com/v1/chat/completions', apiKey: '', model: 'mimo-v2.5-tts', voice: 'mimo_default', voiceDesc: '', optimizePreview: false, refAudio: '', styleTag: '', singingMode: false, dialect: '', speed: 5, stream: false, director: '', autoDirector: false },
  astra: { server: 'http://localhost:5000', avatar: 'chenxing', useV2: false },
  moss: { server: 'http://localhost:18083', refAudio: 'assets/audio/zh_1.wav' },
};

async function getSettings() {
  const data = await browser.storage.local.get('ttsSettings');
  return { ...DEFAULTS, ...data.ttsSettings };
}

// ── 请求错误与重试分类 ──
function ttsError(message, props = {}) {
  const error = new Error(message);
  Object.assign(error, props);
  return error;
}

function parseRetryAfter(headers) {
  const value = headers?.get?.('Retry-After');
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(120000, ms) : null;
}

// 确定性 4xx 不重试；408/429/5xx/网络/超时/空音频可以重试
function isRetryableError(error) {
  if (error?.retryable === false) return false;
  if (error?.retryable === true) return true;
  if (error?.status === 408 || error?.status === 429 || [500, 502, 503, 504].includes(error?.status)) return true;
  if (error?.status >= 400 && error?.status < 500) return false;
  return true;
}

async function httpError(resp, label) {
  const detail = await resp.text().catch(() => '');
  const error = ttsError(`${label} HTTP ${resp.status}${detail ? ': ' + detail.slice(0, 300) : ''}`, { status: resp.status });
  const retryAfter = parseRetryAfter(resp.headers);
  if (retryAfter) error.retryAfterMs = retryAfter;
  return error;
}

function networkError(label, error) {
  if (error?.name === 'AbortError') return error;
  return ttsError(`${label} 网络错误: ${error?.message || error}`, { retryable: true });
}

let activeController = null;
function cancelActiveRequest() {
  if (activeController) {
    try { activeController.abort(); } catch { /* 忽略 */ }
    activeController = null;
  }
}

// ── MiMo 官方 API 直连模式（OpenAI chat/completions 风格，api-key 头鉴权）──
// 支持三种模型：预置音色 / 音色设计(voicedesign) / 音色复刻(voiceclone)
// 支持非流式(wav)与流式(pcm16, 24kHz, SSE delta.audio.data)
function buildMiMoWavHeader(pcmLen, sampleRate) {
  const h = new ArrayBuffer(44);
  const v = new DataView(h);
  v.setUint32(0, 0x46464952, true);
  v.setUint32(4, 36 + pcmLen, true);
  v.setUint32(8, 0x45564157, true);
  v.setUint32(12, 0x20746d66, true);
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  v.setUint32(36, 0x61746164, true);
  v.setUint32(40, pcmLen, true);
  return new Uint8Array(h);
}

function bytesToB64(bytes) {
  let b64 = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    b64 += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(b64);
}

// ── 官方风格控制 / 语速 / 音色设计默认描述 ──
const DEFAULT_VOICE_DESC = '自然、清晰、温柔的标准普通话女声';

// 1-9 语速档位映射为自然语言；5（正常）不附加指令，保持旧请求行为
function speedInstruction(speed) {
  const n = Number(speed);
  if (!Number.isFinite(n) || n === 5) return '';
  if (n <= 2) return '语速很慢，每个字都慢慢说';
  if (n <= 4) return '语速偏慢，从容不迫';
  if (n <= 6) return '正常语速，自然流畅';
  if (n <= 8) return '语速偏快，节奏明快';
  return '语速很快，快速朗读';
}

function mergeDirectorAndSpeed(director, speed) {
  const parts = [];
  const d = String(director || '').trim();
  if (d) parts.push(d);
  const sp = speedInstruction(speed);
  if (sp) parts.push(sp);
  return parts.join('。');
}

// 唱歌 + 方言 + 其它风格标签合并成开头 (风格1 风格2 ...) 前缀；唱歌仅预置模型支持
function buildStylePrefix(cfg, model) {
  const tags = [];
  if (cfg?.singingMode) {
    if (model !== 'mimo-v2.5-tts') throw ttsError('唱歌模式仅支持 mimo-v2.5-tts', { retryable: false });
    tags.push('唱歌');
  }
  const dialect = String(cfg?.dialect || '').trim();
  if (dialect) tags.push(dialect);
  const style = String(cfg?.styleTag || '').trim();
  if (style) tags.push(style);
  return tags.length ? `(${tags.join(' ')})` : '';
}

async function synthesizeMiMoDirect(text, cfg, opts = {}) {
  const url = (cfg.api || 'https://api.xiaomimimo.com/v1/chat/completions').trim();
  if (!cfg.apiKey) throw ttsError('MiMo 未配置 API Key', { retryable: false });
  const model = cfg.model || 'mimo-v2.5-tts';
  const instr = (cfg.director || '').trim();
  if (cfg.singingMode && model !== 'mimo-v2.5-tts') throw ttsError('唱歌模式仅支持 mimo-v2.5-tts', { retryable: false });

  const messages = [];
  const audio = { format: cfg.stream ? 'pcm16' : 'wav' };
  const payload = { model, messages, audio, temperature: 0.3 };
  const userContent = mergeDirectorAndSpeed(instr, cfg.speed);

  if (model === 'mimo-v2.5-tts-voicedesign') {
    // user 消息 = 音色描述（留空用默认描述）；可叠加风格/语速指令；optimize_text_preview 属于 audio 参数
    let userText = String(cfg.voiceDesc || '').trim() || DEFAULT_VOICE_DESC;
    if (userContent) userText += '\n\n' + userContent;
    messages.push({ role: 'user', content: userText });
    if (cfg.optimizePreview) audio.optimize_text_preview = true;
  } else if (model === 'mimo-v2.5-tts-voiceclone') {
    // user 消息 = 自然语言指令（可空字符串）；audio.voice = 参考音频 dataURI/URL
    if (!cfg.refAudio) throw ttsError('音色复刻模式需先上传参考音频或填写音频 URL', { retryable: false });
    messages.push({ role: 'user', content: userContent });
    audio.voice = cfg.refAudio;
  } else {
    // 标准预置音色：user 消息可选（风格/导演/语速指令）
    if (userContent) messages.push({ role: 'user', content: userContent });
    audio.voice = cfg.voice || 'mimo_default';
  }
  messages.push({ role: 'assistant', content: text });

  if (cfg.stream) {
    payload.stream = true;
    const onPcm = typeof opts.onPcm === 'function' ? opts.onPcm : null;
    return streamMiMoDirect(payload, url, cfg, onPcm);
  }

  const controller = new AbortController();
  activeController = controller;
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    let resp;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-key': cfg.apiKey },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (e) {
      if (e?.name === 'AbortError') throw ttsError('MiMo 请求超时', { retryable: true });
      throw networkError('MiMo', e);
    }
    if (!resp.ok) throw await httpError(resp, 'MiMo');
    let json;
    try { json = await resp.json(); }
    catch { throw ttsError('MiMo 响应不是 JSON', { retryable: true }); }
    if (json?.error) throw ttsError('MiMo ' + (json.error.message || json.error.code || '错误'), { retryable: false });
    const b64 = json?.choices?.[0]?.message?.audio?.data;
    if (!b64) throw ttsError('MiMo 返回无音频数据', { retryable: true });
    return { audioBase64: b64, format: 'wav' };
  } finally {
    clearTimeout(timer);
    if (activeController === controller) activeController = null;
  }
}

async function streamMiMoDirect(payload, url, cfg, onPcm = null) {
  const controller = new AbortController();
  activeController = controller;
  let abortReason = null;
  const cancel = (reason) => {
    if (!abortReason) abortReason = reason;
    try { controller.abort(); } catch { /* 忽略 */ }
  };
  const headerTimer = setTimeout(() => cancel('等待 MiMo 响应头超时'), 30000);
  const totalTimer = setTimeout(() => cancel('MiMo 请求总耗时超时'), 120000);
  let idleTimer = null;
  const resetIdle = (ms, reason) => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => cancel(reason), ms);
  };
  let reader = null;

  try {
    let resp;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-key': cfg.apiKey },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (e) {
      if (abortReason) throw ttsError(abortReason, { retryable: true });
      throw networkError('MiMo', e);
    }
    clearTimeout(headerTimer);
    if (!resp.ok) throw await httpError(resp, 'MiMo');
    if (!resp.body) throw ttsError('MiMo 响应无音频流', { retryable: true });

    reader = resp.body.getReader();
    const decoder = new TextDecoder();
    const pcmChunks = [];
    let buf = '';
    let dataLines = [];
    let gotAudio = false;
    let errMsg = null;

    const handleObject = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      if (obj.error) { errMsg = obj.error.message || JSON.stringify(obj.error); return; }
      const d = obj.choices?.[0]?.delta?.audio?.data;
      if (!d) return;
      try {
        // 先校验 Base64 合法性；实时流式播放时立刻交给内容脚本，不再攒完整段 WAV
        if (onPcm) {
          atob(d);
          onPcm(d);
        } else {
          pcmChunks.push(Uint8Array.from(atob(d), c => c.charCodeAt(0)));
        }
        gotAudio = true;
      } catch { /* 忽略坏块 */ }
    };
    const handlePayload = (raw) => {
      const t = raw.trim();
      if (!t || t === '[DONE]') return;
      try { handleObject(JSON.parse(t)); return; } catch { /* 兼容无空行分隔的流 */ }
      for (const line of t.split('\n')) {
        const s = line.trim();
        if (!s || s === '[DONE]') continue;
        try { handleObject(JSON.parse(s)); } catch { /* 心跳或非 JSON 行 */ }
      }
    };
    const flushData = () => {
      if (!dataLines.length) return;
      const raw = dataLines.join('\n');
      dataLines = [];
      handlePayload(raw);
    };
    const feedLine = (line) => {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      else if (line.trim() === '') flushData();
    };

    while (true) {
      resetIdle(gotAudio ? 30000 : 45000, gotAudio ? 'MiMo 音频流空闲超时' : '等待 MiMo 首个音频块超时');
      let readResult;
      try {
        readResult = await reader.read();
      } catch (e) {
        if (abortReason) throw ttsError(abortReason, { retryable: true });
        throw ttsError('MiMo 音频流读取失败: ' + (e?.message || e), { retryable: true });
      } finally {
        clearTimeout(idleTimer);
      }
      const { value, done } = readResult;
      if (done) break;
      if (!value) continue;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) feedLine(line);
    }
    buf += decoder.decode();
    if (buf) {
      for (const line of buf.split(/\r?\n/)) feedLine(line);
    }
    flushData();

    if (errMsg) throw ttsError('MiMo 流式错误: ' + errMsg, { retryable: true });
    if (!gotAudio || (!onPcm && pcmChunks.length === 0)) throw ttsError('MiMo 流式响应未收到音频', { retryable: true });
    if (onPcm) return { streamed: true };

    const totalLen = pcmChunks.reduce((s, c) => s + c.length, 0);
    const pcm = new Uint8Array(totalLen);
    let off = 0;
    for (const c of pcmChunks) { pcm.set(c, off); off += c.length; }
    const header = buildMiMoWavHeader(totalLen, 24000);
    const wav = new Uint8Array(44 + totalLen);
    wav.set(header, 0);
    wav.set(pcm, 44);
    return { audioBase64: bytesToB64(wav), format: 'wav' };
  } catch (e) {
    if (abortReason && e?.retryable === undefined && !e?.status) throw ttsError(abortReason, { retryable: true });
    if (e?.name === 'AbortError') throw ttsError(abortReason || 'MiMo 请求已取消', { retryable: true });
    throw e;
  } finally {
    clearTimeout(headerTimer);
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
    if (reader) { try { await reader.cancel(); } catch { /* 已关闭 */ } }
    if (activeController === controller) activeController = null;
  }
}

// ── 本地 tts-platform 服务模式（/synthesize/stream SSE）──
async function synthesizeMiMo(text, cfg, opts = {}) {
  if ((cfg.mode || 'server') === 'direct') return synthesizeMiMoDirect(text, cfg, opts);
  const body = { text, voice: cfg.voice, director_instruction: cfg.director, auto_director: cfg.autoDirector, model: cfg.model || 'mimo-v2.5-tts', audio_format: 'wav' };
  const resp = await fetch(`${cfg.server}/synthesize/stream`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!resp.ok) throw await httpError(resp, 'MiMo');
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  const pcmChunks = [];
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice(6);
      if (payload === '[DONE]') break;
      let obj = null;
      try { obj = JSON.parse(payload); } catch { /* 非 JSON，按 base64 音频块处理 */ }
      if (obj) {
        if (obj.error) throw new Error(typeof obj.error === 'string' ? obj.error : JSON.stringify(obj.error));
        continue;
      }
      pcmChunks.push(Uint8Array.from(atob(payload), c => c.charCodeAt(0)));
    }
  }
  // 拼接 PCM → WAV
  const totalLen = pcmChunks.reduce((s, c) => s + c.length, 0);
  const pcm = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of pcmChunks) { pcm.set(c, offset); offset += c.length; }
  // WAV header
  const wav = new Uint8Array(44 + totalLen);
  const view = new DataView(wav.buffer);
  view.setUint32(0, 0x46464952, true); // "RIFF"
  view.setUint32(4, 36 + totalLen, true);
  view.setUint32(8, 0x45564157, true); // "WAVE"
  view.setUint32(12, 0x20746d66, true); // "fmt "
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x61746164, true); // "data"
  view.setUint32(40, totalLen, true);
  wav.set(pcm, 44);
  // base64
  let b64 = '';
  for (let i = 0; i < wav.length; i++) b64 += String.fromCharCode(wav[i]);
  return { audioBase64: btoa(b64), format: 'wav' };
}

async function synthesizeAstra(text, cfg) {
  const body = { text, avatarId: cfg.avatar, useV2: cfg.useV2 };
  const resp = await fetch(`${cfg.server}/api/tts/predict`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!resp.ok) throw await httpError(resp, 'AstraTTS');
  const blob = await resp.blob();
  const b64 = await blobToBase64(blob);
  return { audioBase64: b64, format: 'wav' };
}

async function synthesizeMoss(text, cfg) {
  const resp = await fetch(`${cfg.server}/api/predict`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: [text, cfg.refAudio, 0.5, 0.5, 20] }) });
  if (!resp.ok) throw await httpError(resp, 'MOSS');
  const result = await resp.json();
  const audioData = result.data?.[0];
  if (!audioData) throw new Error('MOSS 返回无音频');
  const b64 = audioData.includes(',') ? audioData.split(',')[1] : audioData;
  return { audioBase64: b64, format: 'wav' };
}

async function synthesize(text, opts = {}) {
  const s = await getSettings();
  switch (s.engine) {
    case 'mimo': return synthesizeMiMo(text, s.mimo, opts);
    case 'astra': return synthesizeAstra(text, s.astra);
    case 'moss': return synthesizeMoss(text, s.moss);
    default: throw new Error('未知引擎: ' + s.engine);
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => { const r = reader.result; resolve(r.includes(',') ? r.split(',')[1] : r); };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function splitText(text, maxChars = 300) {
  if (text.length <= maxChars) return [text];
  const chunks = [];
  let remaining = text;
  const marks = ['。', '！', '？', '\n', '；', '，', '、', '.', '!', '?', ';', ','];
  while (remaining.length > 0) {
    if (remaining.length <= maxChars) { chunks.push(remaining); break; }
    let cut = -1;
    const area = remaining.slice(0, maxChars);
    for (const ch of marks) {
      const idx = area.lastIndexOf(ch);
      if (idx + 1 > cut) cut = idx + 1;
    }
    // 标点太靠前时直接按长度切，避免只切出几个字
    if (cut < Math.floor(maxChars * 0.55)) cut = maxChars;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  return chunks.filter(Boolean);
}

// 把网页段落拆成 ≤300 字的请求片段；每条片段记住所属段落，用于高亮与上一段/下一段导航
function buildChunks(paragraphs, withParagraphIndex = true) {
  const chunks = [];
  paragraphs.forEach((p, pi) => {
    const text = String(p || '').trim();
    if (!text) return;
    for (const piece of splitText(text, 300)) {
      const t = piece.trim();
      if (t) chunks.push({ text: t, paragraphIndex: withParagraphIndex ? pi : -1 });
    }
  });
  return chunks;
}

function findNavigationIndex(chunks, baseIndex, direction) {
  const cur = chunks[baseIndex];
  if (!cur || cur.paragraphIndex < 0) return -1;
  const curP = cur.paragraphIndex;
  let targetP = -1;
  if (direction < 0) {
    for (let i = baseIndex - 1; i >= 0; i--) {
      const p = chunks[i].paragraphIndex;
      if (p >= 0 && p < curP) { targetP = p; break; }
    }
  } else {
    targetP = Infinity;
    for (let i = baseIndex + 1; i < chunks.length; i++) {
      const p = chunks[i].paragraphIndex;
      if (p > curP) { targetP = p; break; }
    }
  }
  if (targetP < 0 || !isFinite(targetP)) return -1;
  for (let i = 0; i < chunks.length; i++) {
    if (chunks[i].paragraphIndex === targetP) return i;
  }
  return -1;
}

let synthToken = 0; // 取消令牌：递增即中断当前流水线
let activeSession = null; // { tabId, chunks }
let activeChunkIndex = -1;

async function applyStyleTag(chunks) {
  let s = null;
  try { s = await getSettings(); } catch { return; }
  if (s.engine !== 'mimo' || (s.mimo.mode || 'direct') !== 'direct') return;
  const prefix = buildStylePrefix(s.mimo, s.mimo.model || 'mimo-v2.5-tts');
  if (prefix) chunks[0].text = prefix + chunks[0].text;
}

async function startChunks(chunks, tabId) {
  if (!chunks.length) throw new Error('没有可朗读的文字');
  await applyStyleTag(chunks);
  runPipeline(chunks, tabId, 0);
}

// ── 流水线：逐段请求并推送；失败按错误类型重试，不静默跳过正文 ──
async function runPipeline(chunks, tabId, startIndex = 0) {
  startIndex = Math.max(0, Math.min(chunks.length - 1, startIndex));
  const token = ++synthToken;
  cancelActiveRequest();
  const prevSession = activeSession;
  if (prevSession && prevSession.tabId !== tabId) {
    browser.tabs.sendMessage(prevSession.tabId, { type: 'stopped' }).catch(() => {});
  }
  const session = { id: token, tabId, chunks };
  activeSession = session;
  activeChunkIndex = startIndex;
  try {
    const s = await getSettings().catch(() => null);
    if (token !== synthToken) return;
    const totalChars = chunks.slice(startIndex).reduce((a, c) => a + c.text.length, 0);
    const rawVolume = Number(s?.volume);
    const volume = Number.isFinite(rawVolume) ? Math.max(0, Math.min(100, rawVolume)) : DEFAULTS.volume;
    await browser.tabs.sendMessage(tabId, { type: 'playStart', totalChars, volume: volume / 100, sessionId: token }).catch(() => {});
    if (token !== synthToken) return;
    const firstP = chunks[startIndex].paragraphIndex;
    if (firstP >= 0) {
      browser.tabs.sendMessage(tabId, { type: 'highlightParagraph', paragraphIndex: firstP }).catch(() => {});
    }

    for (let i = startIndex; i < chunks.length; i++) {
      if (token !== synthToken) return;
      const chunk = chunks[i];
      const doneCount = i - startIndex + 1;
      const todoCount = chunks.length - startIndex;
      browser.tabs.sendMessage(tabId, {
        type: 'ttsStatus',
        msg: todoCount > 1 ? `合成 ${doneCount}/${todoCount}…` : '合成中…',
      }).catch(() => {});

      let r = null;
      for (let attempt = 0; attempt < 3 && !r; attempt++) {
        if (token !== synthToken) return;
        let emitted = false;
        let firstDelta = true;
        try {
          // 直连流式（pcm16）时每个音频增量立即发给页面边收边播；其它引擎/非流式返回完整 WAV
          r = await synthesize(chunk.text, {
            onPcm: (pcmBase64) => {
              if (token !== synthToken) return;
              emitted = true;
              browser.tabs.sendMessage(tabId, {
                type: 'playChunk',
                audioBase64: pcmBase64,
                format: 'pcm16',
                index: doneCount - 1,
                total: todoCount,
                chunkLen: 0,
                totalChars,
                paragraphIndex: chunk.paragraphIndex,
                streamFirst: firstDelta,
              }).catch(() => {});
              firstDelta = false;
            },
          });
        } catch (e) {
          if (token !== synthToken) return;
          // 已经播出部分音频的流不再重试，避免重复内容；首包前失败仍可重试
          if (emitted || !isRetryableError(e) || attempt === 2) throw e;
          const waitMs = e.retryAfterMs ?? (attempt === 0 ? 1000 : 2000);
          await new Promise(res => setTimeout(res, waitMs));
          if (token !== synthToken) return;
        }
      }
      if (!r) throw new Error('TTS 合成返回空结果');
      if (token !== synthToken) return;
      if (r.streamed) {
        // 流式增量本身不带字数，片段结束后一次性计入进度/剩余时间估算
        browser.tabs.sendMessage(tabId, {
          type: 'playChunkChars',
          chunkLen: chunk.text.length,
          index: doneCount - 1,
          total: todoCount,
        }).catch(() => {});
        continue;
      }
      browser.tabs.sendMessage(tabId, {
        type: 'playChunk',
        audioBase64: r.audioBase64,
        format: r.format,
        index: doneCount - 1,
        total: todoCount,
        chunkLen: chunk.text.length,
        totalChars,
        paragraphIndex: chunk.paragraphIndex,
      }).catch(() => {});
    }
    if (token === synthToken) {
      browser.tabs.sendMessage(tabId, { type: 'playEnd' }).catch(() => {});
    }
  } catch (e) {
    if (token === synthToken) {
      if (activeSession === session) activeSession = null;
      browser.tabs.sendMessage(tabId, { type: 'ttsError', error: e?.message || String(e) }).catch(() => {});
    }
  }
}

function navigateActive(direction) {
  if (!activeSession || !activeSession.chunks.length) return { ok: false, error: '当前没有正在朗读的段落' };
  const base = activeChunkIndex >= 0 ? activeChunkIndex : 0;
  if ((activeSession.chunks[base]?.paragraphIndex ?? -1) < 0) return { ok: false, error: '当前是选中文字朗读，不支持段落导航' };
  const target = findNavigationIndex(activeSession.chunks, base, direction);
  if (target < 0) return { ok: false, error: direction < 0 ? '已经是第一段' : '已经是最后一段' };
  runPipeline(activeSession.chunks, activeSession.tabId, target);
  return { ok: true };
}

async function showToastOnActiveTab(message) {
  try {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    const tab = tabs?.[0];
    if (tab?.id != null) browser.tabs.sendMessage(tab.id, { type: 'showToast', message }).catch(() => {});
  } catch { /* 忽略 */ }
}

async function startSelectionReading(text, tabId) {
  const chunks = buildChunks([text], false);
  if (!chunks.length) throw new Error('没有可朗读的文字');
  await startChunks(chunks, tabId);
}

async function startArticleReading(tabId) {
  let resp;
  try {
    resp = await browser.tabs.sendMessage(tabId, { type: 'extractArticle' });
  } catch {
    throw new Error('无法读取当前页面正文');
  }
  if (!resp?.ok) throw new Error(resp?.error || '网页正文提取失败');
  const chunks = buildChunks(resp.data.paragraphs, true);
  if (!chunks.length) throw new Error('没有识别到可朗读的正文');
  await startChunks(chunks, tabId);
}

// 弹窗试听：使用当前未保存的表单配置，仅支持 MiMo 官方 API 直连
async function synthesizeTestMessage(msg) {
  const text = String(msg?.text || '').trim();
  if (!text) return { ok: false, error: '请输入试听文本' };
  const raw = msg?.mimo || {};
  if ((raw.mode || 'direct') !== 'direct') return { ok: false, error: '试听仅支持 MiMo 官方 API 直连' };
  const cfg = { ...DEFAULTS.mimo, ...raw };
  if (!cfg.apiKey) return { ok: false, error: 'MiMo 未配置 API Key' };
  const model = cfg.model || 'mimo-v2.5-tts';
  try {
    const prefix = buildStylePrefix(cfg, model);
    const r = await synthesizeMiMoDirect(prefix + text, cfg, {});
    return { ok: true, audioBase64: r.audioBase64, format: r.format || 'wav' };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

function cancelTaskForTab(tabId) {
  if (activeSession?.tabId !== tabId) return;
  synthToken++;
  cancelActiveRequest();
  activeSession = null;
  activeChunkIndex = -1;
}

// ── 右键菜单：朗读正文 + 朗读选中 ──
// Firefox 持久后台页的菜单不会跨扩展/浏览器重启保留，必须在 background 每次加载时顶层注册（不能只放 onInstalled）
browser.contextMenus.create({
  id: 'tts-read-full',
  title: '🔊 朗读网页正文',
  contexts: ['page'],
});
browser.contextMenus.create({
  id: 'tts-read-selected',
  title: '🔊 朗读选中文字',
  contexts: ['selection'],
});

browser.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === 'tts-read-full') {
    startArticleReading(tab.id).catch(e => {
      browser.tabs.sendMessage(tab.id, { type: 'ttsError', error: e?.message || String(e) }).catch(() => {});
    });
  }
  if (info.menuItemId === 'tts-read-selected' && info.selectionText) {
    startSelectionReading(info.selectionText, tab.id).catch(e => {
      browser.tabs.sendMessage(tab.id, { type: 'ttsError', error: e?.message || String(e) }).catch(() => {});
    });
  }
});

// ── 快捷键 ──
if (browser.commands?.onCommand) {
  browser.commands.onCommand.addListener(async (command) => {
    try {
      if (command === 'mimo-toggle-reading') {
        const tabs = await browser.tabs.query({ active: true, currentWindow: true });
        const tab = tabs?.[0];
        if (!tab?.id) return;
        if (activeSession && activeSession.tabId === tab.id) {
          browser.tabs.sendMessage(tab.id, { type: 'togglePlayback' }).catch(() => {});
        } else {
          await startArticleReading(tab.id);
        }
      } else if (command === 'mimo-previous-paragraph' || command === 'mimo-next-paragraph') {
        const res = navigateActive(command === 'mimo-previous-paragraph' ? -1 : 1);
        if (!res.ok) await showToastOnActiveTab(res.error);
      }
    } catch (e) {
      await showToastOnActiveTab(e?.message || String(e));
    }
  });
}

// ── 页面离开/刷新时取消后台任务 ──
if (browser.tabs?.onRemoved) {
  browser.tabs.onRemoved.addListener((tabId) => cancelTaskForTab(tabId));
}
if (browser.tabs?.onUpdated) {
  browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo?.status === 'loading') cancelTaskForTab(tabId);
  });
}

// ── 消息监听 ──
browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === 'synthesizeTest') {
    return synthesizeTestMessage(msg);
  }
  if (msg.type === 'synthesize') {
    if (sender.tab?.id) {
      startSelectionReading(msg.text, sender.tab.id).catch(e => {
        browser.tabs.sendMessage(sender.tab.id, { type: 'ttsError', error: e?.message || String(e) }).catch(() => {});
      });
    }
    return false;
  }
  if (msg.type === 'navigate') {
    return Promise.resolve(navigateActive(Number(msg.direction) < 0 ? -1 : 1));
  }
  if (msg.type === 'setVolume') {
    const volume = Math.max(0, Math.min(100, Number(msg.volume) || 0)) / 100;
    Promise.resolve(browser.tabs.query({})).then(tabs => {
      tabs.forEach(tab => browser.tabs.sendMessage(tab.id, { type: 'setVolume', volume }).catch(() => {}));
    }).catch(() => {});
    return false;
  }
  if (msg.type === 'currentParagraph') {
    if (activeSession && sender.tab?.id === activeSession.tabId && (!msg.sessionId || msg.sessionId === activeSession.id)) {
      const idx = activeSession.chunks.findIndex(c => c.paragraphIndex === msg.paragraphIndex);
      if (idx >= 0) activeChunkIndex = idx;
    }
    return false;
  }
  if (msg.type === 'playbackDone') {
    if (activeSession && sender.tab?.id === activeSession.tabId && (!msg.sessionId || msg.sessionId === activeSession.id)) {
      activeSession = null;
    }
    return false;
  }
  if (msg.type === 'stop') {
    synthToken++;
    cancelActiveRequest();
    activeSession = null;
    activeChunkIndex = -1;
    Promise.resolve(browser.tabs.query({})).then(tabs => {
      tabs.forEach(tab => browser.tabs.sendMessage(tab.id, { type: 'stopped' }).catch(() => {}));
    }).catch(() => {});
    return false;
  }
  return false;
});
