// ── 多引擎 TTS 适配层（Firefox 版，browser.* API）──

const DEFAULTS = {
  engine: 'mimo',
  mimo: { mode: 'direct', server: 'http://localhost:18900', api: 'https://api.xiaomimimo.com/v1/chat/completions', apiKey: '', model: 'mimo-v2.5-tts', voice: 'mimo_default', voiceDesc: '', optimizePreview: false, refAudio: '', styleTag: '', stream: false, director: '', autoDirector: false },
  astra: { server: 'http://localhost:5000', avatar: 'chenxing', useV2: false },
  moss: { server: 'http://localhost:18083', refAudio: 'assets/audio/zh_1.wav' },
};

async function getSettings() {
  const data = await browser.storage.local.get('ttsSettings');
  return { ...DEFAULTS, ...data.ttsSettings };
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

async function synthesizeMiMoDirect(text, cfg) {
  const url = (cfg.api || 'https://api.xiaomimimo.com/v1/chat/completions').trim();
  if (!cfg.apiKey) throw new Error('MiMo 未配置 API Key');
  const model = cfg.model || 'mimo-v2.5-tts';
  const instr = (cfg.director || '').trim();

  const messages = [];
  const audio = { format: cfg.stream ? 'pcm16' : 'wav' };
  const payload = { model, messages, audio, temperature: 0.3 };

  if (model === 'mimo-v2.5-tts-voicedesign') {
    // user 消息 = 音色描述（必填）；可叠加风格指令
    if (!cfg.voiceDesc || !cfg.voiceDesc.trim()) throw new Error('音色设计模式需填写音色描述');
    let userText = cfg.voiceDesc.trim();
    if (instr) userText += '\n\n' + instr;
    messages.push({ role: 'user', content: userText });
    if (cfg.optimizePreview) payload.optimize_text_preview = true;
  } else if (model === 'mimo-v2.5-tts-voiceclone') {
    // user 消息 = 空字符串；audio.voice = 参考音频 dataURI/URL
    if (!cfg.refAudio) throw new Error('音色复刻模式需先上传参考音频或填写音频 URL');
    messages.push({ role: 'user', content: instr });
    audio.voice = cfg.refAudio;
  } else {
    // 标准预置音色：user 消息可选（风格/导演指令）
    if (instr) messages.push({ role: 'user', content: instr });
    audio.voice = cfg.voice || 'mimo_default';
  }
  messages.push({ role: 'assistant', content: text });

  if (cfg.stream) payload.stream = true;

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'api-key': cfg.apiKey },
    body: JSON.stringify(payload),
  });

  if (!cfg.stream) {
    const json = await resp.json().catch(() => { throw new Error(`MiMo ${resp.status} 非JSON响应`); });
    if (!resp.ok || json.error) {
      throw new Error('MiMo ' + (json?.error?.message || json?.error?.code || resp.status));
    }
    const b64 = json?.choices?.[0]?.message?.audio?.data;
    if (!b64) throw new Error('MiMo 返回无音频数据');
    return { audioBase64: b64, format: 'wav' };
  }

  // 流式：SSE，每事件 choices[0].delta.audio.data 为 base64 PCM16LE 24kHz mono
  if (!resp.ok) {
    const t = await resp.text().catch(() => '');
    throw new Error(`MiMo ${resp.status} ${t.slice(0, 120)}`);
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  const pcmChunks = [];
  let buf = '';
  let err = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      const payloadStr = s.slice(5).trim();
      if (payloadStr === '[DONE]') continue;
      try {
        const obj = JSON.parse(payloadStr);
        if (obj.error) { err = obj.error.message || JSON.stringify(obj.error); }
        const d = obj.choices?.[0]?.delta?.audio?.data;
        if (d) pcmChunks.push(Uint8Array.from(atob(d), c => c.charCodeAt(0)));
      } catch { /* 心跳或非 JSON 行，忽略 */ }
    }
  }
  if (err && pcmChunks.length === 0) throw new Error('MiMo 流式错误: ' + err);
  if (pcmChunks.length === 0) throw new Error('MiMo 流式未收到音频');
  const totalLen = pcmChunks.reduce((s, c) => s + c.length, 0);
  const pcm = new Uint8Array(totalLen);
  let off = 0;
  for (const c of pcmChunks) { pcm.set(c, off); off += c.length; }
  const header = buildMiMoWavHeader(totalLen, 24000);
  const wav = new Uint8Array(44 + totalLen);
  wav.set(header, 0);
  wav.set(pcm, 44);
  return { audioBase64: bytesToB64(wav), format: 'wav' };
}

// ── 本地 tts-platform 服务模式（/synthesize/stream SSE）──
async function synthesizeMiMo(text, cfg) {
  if ((cfg.mode || 'server') === 'direct') return synthesizeMiMoDirect(text, cfg);
  const body = { text, voice: cfg.voice, director_instruction: cfg.director, auto_director: cfg.autoDirector, model: cfg.model || 'mimo-v2.5-tts', audio_format: 'wav' };
  const resp = await fetch(`${cfg.server}/synthesize/stream`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!resp.ok) throw new Error(`MiMo ${resp.status}`);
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
      try {
        const obj = JSON.parse(payload);
        if (obj.error) throw new Error(obj.error);
      } catch {
        // 不是 JSON，直接作为 base64 chunk
        const bytes = Uint8Array.from(atob(payload), c => c.charCodeAt(0));
        pcmChunks.push(bytes);
      }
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
  if (!resp.ok) throw new Error(`AstraTTS ${resp.status}`);
  const blob = await resp.blob();
  const b64 = await blobToBase64(blob);
  return { audioBase64: b64, format: 'wav' };
}

async function synthesizeMoss(text, cfg) {
  const resp = await fetch(`${cfg.server}/api/predict`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: [text, cfg.refAudio, 0.5, 0.5, 20] }) });
  if (!resp.ok) throw new Error(`MOSS ${resp.status}`);
  const result = await resp.json();
  const audioData = result.data?.[0];
  if (!audioData) throw new Error('MOSS 返回无音频');
  const b64 = audioData.includes(',') ? audioData.split(',')[1] : audioData;
  return { audioBase64: b64, format: 'wav' };
}

async function synthesize(text) {
  const s = await getSettings();
  switch (s.engine) {
    case 'mimo': return synthesizeMiMo(text, s.mimo);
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
  while (remaining.length > 0) {
    if (remaining.length <= maxChars) { chunks.push(remaining); break; }
    let cut = -1;
    const area = remaining.slice(0, maxChars);
    for (const ch of ['。', '！', '？', '\n', '；', '，']) { const idx = area.lastIndexOf(ch); if (idx > 0) { cut = idx + 1; break; } }
    if (cut <= 0) cut = maxChars;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  return chunks.filter(Boolean);
}

let synthToken = 0; // 取消令牌：递增即中断当前流水线
let session = null; // {tabId, chunks:[{text,para}], curPara}

async function readSettingsForTag() {
  try {
    const s = await getSettings();
    if (s.engine === 'mimo' && (s.mimo.mode || 'direct') === 'direct' && s.mimo.styleTag) {
      return `(${s.mimo.styleTag.trim()})`;
    }
  } catch { /* 忽略 */ }
  return '';
}

// ── 流水线：逐块请求、逐块推送；chunks=[{text,para}]，para=所属段落索引(-1无) ──
async function runPipeline(tabId, chunks, startIdx) {
  const token = ++synthToken;
  session = { tabId, chunks, curPara: chunks[startIdx]?.para >= 0 ? chunks[startIdx].para : 0 };
  browser.tabs.sendMessage(tabId, { type: 'pipelineStart' }).catch(() => {});

  let anyFail = false;
  try {
    for (let i = startIdx; i < chunks.length; i++) {
      if (token !== synthToken) return;
      browser.tabs.sendMessage(tabId, {
        type: 'ttsStatus',
        msg: chunks.length > 1 ? `合成 ${i + 1}/${chunks.length}…` : '合成中…',
      }).catch(() => {});
      let r = null, lastErr = null;
      // 单块失败重试 2 次；最终失败则跳过继续，不中断整篇（首块除外）
      for (let attempt = 0; attempt < 3 && !r; attempt++) {
        if (token !== synthToken) return;
        try {
          r = await synthesize(chunks[i].text);
        } catch (e) {
          lastErr = e;
          if (i === 0) throw e;
          await new Promise(res => setTimeout(res, 800 * (attempt + 1)));
        }
      }
      if (!r) {
        anyFail = true;
        console.warn('TTS chunk skipped:', i, lastErr && lastErr.message);
        continue;
      }
      if (token !== synthToken) return;
      browser.tabs.sendMessage(tabId, {
        type: 'playChunk',
        audioBase64: r.audioBase64,
        format: r.format,
        index: i,
        total: chunks.length,
        para: chunks[i].para,
        chunkLen: chunks[i].text.length,
        totalChars: chunks.slice(startIdx).reduce((a, c) => a + c.text.length, 0),
      }).catch(() => {});
    }
    if (token === synthToken) {
      if (anyFail) browser.tabs.sendMessage(tabId, { type: 'ttsStatus', msg: '部分段落失败，已跳过' }).catch(() => {});
      browser.tabs.sendMessage(tabId, { type: 'playEnd' }).catch(() => {});
    }
  } catch (e) {
    if (token === synthToken) {
      browser.tabs.sendMessage(tabId, { type: 'ttsError', error: e.message }).catch(() => {});
    }
  }
}

async function pipelineSynthesize(text, tabId) {
  const chunks = splitText(text).map(t => ({ text: t, para: -1 }));
  const tag = await readSettingsForTag();
  if (tag && chunks.length) chunks[0].text = tag + chunks[0].text;
  return runPipeline(tabId, chunks, 0);
}

// 段落模式：按段切块并记录 para 索引，支持高亮跟随与跳段；startPara 起读
async function readParagraphs(paragraphs, startPara, tabId) {
  const chunks = [];
  for (let i = 0; i < paragraphs.length; i++) {
    for (const t of splitText(paragraphs[i])) chunks.push({ text: t, para: i });
  }
  const tag = await readSettingsForTag();
  if (tag && chunks.length) chunks[0].text = tag + chunks[0].text;
  let startIdx = chunks.findIndex(c => c.para >= startPara);
  if (startIdx < 0) startIdx = 0;
  return runPipeline(tabId, chunks, startIdx);
}

// 跳段：基于 session.curPara 重跑流水线（-1 上一段 / +1 下一段）
function seekParagraph(delta) {
  if (!session || !session.chunks.length) return false;
  const cur = session.curPara || 0;
  const target = cur + delta;
  if (delta < 0) {
    if (target < 0) return false;
    let idx = -1;
    session.chunks.forEach((c, i) => { if (c.para <= target) idx = i; });
    if (idx < 0) return false;
    runPipeline(session.tabId, session.chunks, idx);
    session.curPara = target;
    return true;
  }
  const idx = session.chunks.findIndex(c => c.para >= target);
  if (idx < 0) return false;
  runPipeline(session.tabId, session.chunks, idx);
  session.curPara = target;
  return true;
}

// ── 右键菜单：朗读全文 + 朗读选中 ──
browser.runtime.onInstalled.addListener(() => {
  browser.contextMenus.create({
    id: 'tts-read-full',
    title: '🔊 朗读全文',
    contexts: ['page'],
  });
  browser.contextMenus.create({
    id: 'tts-read-selected',
    title: '🔊 朗读选中',
    contexts: ['selection'],
  });
});

browser.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === 'tts-read-full') {
    // 优先段落模式（高亮跟随/跳段），失败退回整页文本
    browser.tabs.sendMessage(tab.id, { type: 'extractParagraphs' })
      .then(res => {
        if (res?.paragraphs?.length) readParagraphs(res.paragraphs, 0, tab.id);
        else browser.tabs.sendMessage(tab.id, { type: 'getFullText' })
          .then(text => { if (text) pipelineSynthesize(text, tab.id); }).catch(() => {});
      })
      .catch(() => {});
  }
  if (info.menuItemId === 'tts-read-selected' && info.selectionText) {
    // 从选中位置起读：若选中在正文段落内，走段落模式
    browser.tabs.sendMessage(tab.id, { type: 'extractParagraphs', selectionText: info.selectionText })
      .then(res => {
        if (res?.paragraphs?.length && res.selectedParagraphIndex >= 0) {
          readParagraphs(res.paragraphs, res.selectedParagraphIndex, tab.id);
        } else {
          pipelineSynthesize(info.selectionText, tab.id);
        }
      })
      .catch(() => pipelineSynthesize(info.selectionText, tab.id));
  }
});

// ── 键盘快捷键（可在 about:addons 快捷键设置里改）──
browser.commands && browser.commands.onCommand.addListener(async (command) => {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  if (command === 'read-page') {
    browser.tabs.sendMessage(tab.id, { type: 'extractParagraphs' })
      .then(res => { if (res?.paragraphs?.length) readParagraphs(res.paragraphs, 0, tab.id); })
      .catch(() => {});
  }
  if (command === 'next-para') seekParagraph(1);
  if (command === 'prev-para') seekParagraph(-1);
  if (command === 'toggle-read') browser.tabs.sendMessage(tab.id, { type: 'togglePause' }).catch(() => {});
});

// ── 消息监听 ──
browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type === 'synthesize') {
    if (sender.tab?.id) pipelineSynthesize(msg.text, sender.tab.id);
    return false;
  }
  if (msg.type === 'readParagraphs') {
    if (sender.tab?.id) readParagraphs(msg.paragraphs, msg.startPara || 0, sender.tab.id);
    return false;
  }
  if (msg.type === 'paraProgress') {
    if (session) session.curPara = msg.para;
    return false;
  }
  if (msg.type === 'seekPara') {
    seekParagraph(msg.delta || 1);
    return false;
  }
  if (msg.type === 'readActiveTab') {
    browser.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      if (!tab?.id) return;
      browser.tabs.sendMessage(tab.id, { type: 'extractParagraphs' })
        .then(res => { if (res?.paragraphs?.length) readParagraphs(res.paragraphs, 0, tab.id); })
        .catch(() => {});
    });
    return false;
  }
  if (msg.type === 'stop') {
    synthToken++;
    browser.tabs.query({}, tabs => {
      tabs.forEach(tab => browser.tabs.sendMessage(tab.id, { type: 'stopped' }).catch(() => {}));
    });
    return false;
  }
  return false;
});

// 保留：一次性合成（供 popup 试听用）
async function handleSynthesize(text) {
  const chunks = splitText(text);
  const tag = await readSettingsForTag();
  if (tag) chunks[0] = tag + chunks[0];
  if (chunks.length === 1) return synthesize(chunks[0]);
  const allBytes = [];
  for (let i = 0; i < chunks.length; i++) {
    const result = await synthesize(chunks[i]);
    const binary = atob(result.audioBase64);
    const bytes = new Uint8Array(binary.length);
    for (let j = 0; j < binary.length; j++) bytes[j] = binary.charCodeAt(j);
    allBytes.push(i === 0 ? bytes : bytes.slice(44));
  }
  const totalLen = allBytes.reduce((s, b) => s + b.length, 0);
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const b of allBytes) { merged.set(b, offset); offset += b.length; }
  const view = new DataView(merged.buffer);
  view.setUint32(4, totalLen - 8, true);
  view.setUint32(40, totalLen - 44, true);
  let b64 = '';
  const CH = 0x8000;
  for (let i = 0; i < merged.length; i += CH) {
    b64 += String.fromCharCode.apply(null, merged.subarray(i, i + CH));
  }
  return { audioBase64: btoa(b64), format: 'wav' };
}
