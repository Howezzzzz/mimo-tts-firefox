(function () {
  'use strict';

  let hasSelection = false;
  let isBusy = false;   // 合成/播放中
  let isPaused = false;
  let doneTimer = null, toastTimer = null;
  let volume = 0.8;
  let masterGain = null;
  let readingNodes = [];
  let readingTexts = [];
  let readingShared = [];
  let currentHighlighted = null;
  let lastSharedScrolled = null;
  let lastHighlightedParagraph = -1;
  let currentSessionId = 0;

  // ── 浮动按钮：默认隐藏，选中文字或播放中才显示 ──
  const btn = document.createElement('div');
  btn.id = 'tts-read-aloud-btn';
  btn.textContent = '🔊';
  btn.title = 'TTS: 选中文字后点击朗读';
  btn.style.display = 'none';
  document.body.appendChild(btn);

  // ── 控制面板：状态 + 上一段 / 暂停继续 / 下一段 / 停止 + 进度条 + 剩余时间 ──
  const panel = document.createElement('div');
  panel.id = 'tts-panel';
  panel.style.display = 'none';
  panel.innerHTML = `
    <span id="tts-status">播放中</span>
    <button id="tts-prev" title="上一段">⏮</button>
    <button id="tts-pp" title="暂停">⏸</button>
    <button id="tts-next" title="下一段">⏭</button>
    <button id="tts-stop" title="停止">⏹</button>
    <div id="tts-prog-wrap"><div id="tts-prog-bar"></div></div>
    <span id="tts-prog-txt">--:--</span>
  `;
  document.body.appendChild(panel);

  // ── 状态提示（先创建，供朗读全文提取时一并隐藏）──
  const toast = document.createElement('div');
  toast.id = 'tts-toast';
  toast.style.display = 'none';
  document.body.appendChild(toast);

  // ── 正文提取与段落高亮 ──
  const cleanText = s => (s || '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

  function hideOwnUiFor(fn) {
    const els = ['tts-read-aloud-btn', 'tts-panel', 'tts-toast'].map(id => document.getElementById(id));
    const prev = els.map(el => el && el.style.display);
    els.forEach(el => { if (el) el.style.display = 'none'; });
    try { return fn(); }
    finally { els.forEach((el, i) => { if (el) el.style.display = prev[i]; }); }
  }

  const HIGHLIGHT_NAME = 'mimo-reader-current-paragraph';
  const supportsCssHighlights = () =>
    typeof Highlight !== 'undefined' && typeof CSS !== 'undefined' && !!CSS.highlights;
  // 正文容器里常见的广告、反馈、投票、分享、评论等噪音块
  const NOISE_SELECTOR = [
    'nav', 'header', 'footer', 'aside', 'form', 'script', 'style', 'noscript', 'button', 'select', 'textarea',
    '.ad-container', '.adv', '.adv-6park', '[adv-id]',
    '[class*="advert"]', '[class*="_ad_"]', '[class*="-ad-"]', '[class*="view_ad"]',
    '[class*="feedback"]', '[class*="vote"]', '[class*="share"]', '[class*="qr-"]',
    '[class*="comment"]', '[class*="top-nav"]', '[class*="bottom-nav"]',
    '[class*="nav-links"]', '[class*="view_tools"]', '[class*="view-gift"]',
  ].join(',');

  function clearHighlight() {
    if (currentHighlighted) {
      try { currentHighlighted.classList.remove('mimo-reader-current-position'); } catch { /* 忽略 */ }
    }
    currentHighlighted = null;
    if (supportsCssHighlights()) {
      try { CSS.highlights.delete(HIGHLIGHT_NAME); } catch { /* 忽略 */ }
    }
  }

  // 在容器内按段落文字（忽略空白差异）定位一个 DOM Range，供 pre/div 型长正文逐段高亮
  function rangeForText(node, text) {
    if (!node || !text || typeof document.createTreeWalker !== 'function') return null;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const spans = [];
    let full = '';
    let n;
    while ((n = walker.nextNode())) {
      const v = n.nodeValue || '';
      if (!v) continue;
      spans.push({ node: n, start: full.length, end: full.length + v.length });
      full += v;
    }
    let hay = '';
    const map = [];
    let prevSpace = true;
    for (let i = 0; i < full.length; i++) {
      let ch = full[i] === '\u00a0' ? ' ' : full[i];
      if (/\s/.test(ch)) {
        if (prevSpace) continue;
        ch = ' ';
        prevSpace = true;
      } else {
        prevSpace = false;
      }
      hay += ch;
      map.push(i);
    }
    const target = String(text).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    if (!target || !hay) return null;
    const idx = hay.indexOf(target);
    if (idx < 0) return null;
    const startOffset = map[idx];
    const endOffset = map[idx + target.length - 1] + 1;
    const startInfo = spans.find(s => startOffset >= s.start && startOffset < s.end);
    const endInfo = spans.find(s => endOffset > s.start && endOffset <= s.end);
    if (!startInfo || !endInfo) return null;
    try {
      const range = document.createRange();
      range.setStart(startInfo.node, startOffset - startInfo.start);
      range.setEnd(endInfo.node, endOffset - endInfo.start);
      return range;
    } catch { return null; }
  }

  function highlightParagraph(index) {
    clearHighlight();
    const node = readingNodes[index];
    if (!node || !node.isConnected || node === document.body || node === document.documentElement) return;
    // 普通 <p> 等单段节点直接加类；<pre>/容器这类多段共用节点改用 Range 高亮当前段落文字，避免整块上色
    if (!readingShared[index]) {
      currentHighlighted = node;
      try { node.classList.add('mimo-reader-current-position'); } catch { /* 忽略 */ }
      try { node.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' }); } catch { /* 忽略 */ }
      return;
    }
    const range = rangeForText(node, readingTexts[index] || '');
    if (range && supportsCssHighlights()) {
      try {
        CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(range));
        const rect = range.getBoundingClientRect ? range.getBoundingClientRect() : null;
        if (!rect || rect.top < 60 || rect.bottom > window.innerHeight - 60) {
          const top = rect ? (window.scrollY || 0) + rect.top : (node.getBoundingClientRect?.().top || 0) + (window.scrollY || 0);
          window.scrollTo({ top: Math.max(0, top - window.innerHeight * 0.35), behavior: 'smooth' });
        }
      } catch { /* 忽略 */ }
      return;
    }
    // 不支持 CSS Highlight API 或找不到文本范围时，只滚动一次，不给整个容器上色
    if (lastSharedScrolled !== node) {
      lastSharedScrolled = node;
      try { node.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'nearest' }); } catch { /* 忽略 */ }
    }
  }

  // 正文启发式提取：优先 article/main/常见正文容器，其次密度评分；段落与 DOM 节点对应
  function extractArticle() {
    return hideOwnUiFor(() => {
      const selectors = [
        'article', "[role='main']", 'main',
        '.article-content', '.article__content', '.article-body', '.article__body',
        '.chapter-content', '.chapter__content', '.read-content', '.reader-content',
        '.post-content', '.post__content', '.post-body', '.entry-content', '.markdown-body',
        '.content-section', '#content-section', '#article-content', '#articleContent',
        '#content', '#chaptercontent', '.content',
      ];
      let best = null, bestScore = 0;
      const consider = (el, minLen, pWeight) => {
        if (!el || !el.isConnected || el.closest(NOISE_SELECTOR)) return;
        const txt = cleanText(el.innerText || el.textContent);
        if (txt.length <= minLen) return;
        const linkLen = [...el.querySelectorAll('a')]
          .reduce((n, a) => n + cleanText(a.innerText || a.textContent).length, 0);
        const score = txt.length - linkLen * 0.8 + el.querySelectorAll('p').length * pWeight;
        if (score > bestScore) { best = el; bestScore = score; }
      };
      for (const sel of selectors) {
        for (const el of document.querySelectorAll(sel)) consider(el, 250, 100);
      }
      if (!best) {
        for (const el of document.querySelectorAll('body div,body section')) consider(el, 300, 120);
      }
      const source = best || document.body;

      // 同时支持 <p>、<pre>、引用、列表等文本块；去掉被其它块包含的外层块和噪音块
      const rawBlocks = [...source.querySelectorAll('p, pre, blockquote, li, dd')]
        .filter(el => !el.closest(NOISE_SELECTOR) && cleanText(el.innerText || el.textContent).length > 0);
      const leafBlocks = rawBlocks.filter(el => !rawBlocks.some(other => other !== el && el.contains(other)));
      let nodes = [], paragraphs = [];
      for (const el of leafBlocks) {
        const text = cleanText(el.innerText || el.textContent);
        if (!text) continue;
        if (el.tagName === 'PRE') {
          for (const line of text.split(/\n+/).map(cleanText).filter(Boolean)) {
            paragraphs.push(line);
            nodes.push(el);
          }
        } else {
          paragraphs.push(text);
          nodes.push(el);
        }
      }
      const sourceText = cleanText(source.innerText || source.textContent);
      const blocksLen = paragraphs.join('').length;
      // 文本块太少或覆盖不到容器主体（例如纯 div/br 排版）时，按换行回退拆分全文
      if (blocksLen < 250 || blocksLen < sourceText.length * 0.35) {
        paragraphs = sourceText.split(/\n+/).map(cleanText).filter(Boolean);
        nodes = paragraphs.map(() => (source === document.body ? null : source));
      }
      const counts = new Map();
      for (const n of nodes) if (n) counts.set(n, (counts.get(n) || 0) + 1);
      readingTexts = paragraphs;
      readingNodes = nodes;
      readingShared = nodes.map(n => !!n && (counts.get(n) > 1 || !/^(P|H[1-6]|LI|DD|DT)$/.test(n.tagName || '')));
      lastSharedScrolled = null;
      clearHighlight();
      return { title: document.title, paragraphs };
    });
  }

  // 控件位置（按钮/面板共用，可拖动记忆）
  let posX = window.innerWidth - 24 - 48;
  let posY = window.innerHeight - 24 - 48;

  function refreshUI() {
    // 播放中：只显面板；空闲有选区：只显圆按钮
    btn.style.display = (hasSelection && !isBusy) ? 'flex' : 'none';
    btn.textContent = '🔊';
    btn.title = 'TTS: 点击朗读选中文字';
    btn.style.left = posX + 'px';
    btn.style.top = posY + 'px';
    btn.style.right = 'auto';
    btn.style.bottom = 'auto';
    panel.style.display = isBusy ? 'flex' : 'none';
    if (isBusy) {
      const w = panel.offsetWidth || 48, h = panel.offsetHeight || 270;
      // 默认：空闲圆按钮在右下角 → 播放时面板向下挪，避免贴底被裁
      let px = Math.min(Math.max(8, posX), window.innerWidth - w - 8);
      let py = posY + 16; // ↓ 整体下移 16px
      if (py + h > window.innerHeight - 8) py = window.innerHeight - h - 8; // 下边界兜底
      if (py < 8) py = 8; // 上边界
      panel.style.left = px + 'px';
      panel.style.top = py + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
    }
    const pp = document.getElementById('tts-pp');
    pp.textContent = isPaused ? '▶' : '⏸';
    pp.title = isPaused ? '继续' : '暂停';
  }

  // 选区变化（节流）：有选中文本才显示按钮
  let selTimer = null;
  document.addEventListener('selectionchange', () => {
    if (selTimer) return;
    selTimer = setTimeout(() => {
      selTimer = null;
      try {
        hasSelection = (window.getSelection().toString().trim().length > 0);
      } catch { hasSelection = false; }
      refreshUI();
    }, 150);
  });

  // ── 恢复上次位置 ──
  try {
    const savedPos = localStorage.getItem('tts-btn-pos');
    if (savedPos) {
      const { left, top } = JSON.parse(savedPos);
      posX = parseInt(left) || posX;
      posY = parseInt(top) || posY;
    }
  } catch { /* 忽略损坏数据 */ }

  function showToast(msg, duration = 2000) {
    toast.textContent = msg;
    toast.style.display = 'block';
    clearTimeout(toastTimer);
    if (duration > 0) toastTimer = setTimeout(() => { toast.style.display = 'none'; }, duration);
  }

  function showBusy(msg) {
    clearTimeout(doneTimer);
    isBusy = true;
    if (msg) document.getElementById('tts-status').textContent = msg;
    refreshUI();
  }

  function clearBusy(msg) {
    clearTimeout(doneTimer);
    if (msg) showToast(msg, 1500);
    else toast.style.display = 'none';
    isBusy = false;
    isPaused = false;
    lastHighlightedParagraph = -1;
    lastSharedScrolled = null;
    clearHighlight();
    stopTicker();
    setBar(0);
    document.getElementById('tts-prog-txt').textContent = '--:--';
    refreshUI();
    if (msg === '播放完成') {
      try { browser.runtime.sendMessage({ type: 'playbackDone', sessionId: currentSessionId }).catch(() => {}); } catch { /* 忽略 */ }
    }
  }

  // ── 拖动逻辑 ──
  let isDragging = false, dragMoved = false;
  let offsetX, offsetY, startX, startY;
  const DRAG_THRESHOLD = 5;

  btn.addEventListener('mousedown', e => {
    isDragging = true;
    dragMoved = false;
    startX = e.clientX;
    startY = e.clientY;
    offsetX = e.clientX - btn.getBoundingClientRect().left;
    offsetY = e.clientY - btn.getBoundingClientRect().top;
    btn.classList.add('dragging');
    e.preventDefault();
  });

  document.addEventListener('mousemove', e => {
    if (!isDragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD) dragMoved = true;
    if (dragMoved) {
      btn.style.left = (e.clientX - offsetX) + 'px';
      btn.style.top = (e.clientY - offsetY) + 'px';
      btn.style.right = 'auto';
      btn.style.bottom = 'auto';
      posX = e.clientX - offsetX;
      posY = e.clientY - offsetY;
      refreshUI();
    }
  });

  document.addEventListener('mouseup', () => {
    if (dragMoved) {
      localStorage.setItem('tts-btn-pos', JSON.stringify({ left: posX + 'px', top: posY + 'px' }));
    }
    isDragging = false;
    btn.classList.remove('dragging');
  });

  // ── 按钮/面板点击 ──
  btn.addEventListener('click', () => {
    if (dragMoved) return;
    const text = window.getSelection().toString().trim();
    if (!text) { showToast('请先选中文字', 1500); return; }
    doRead(text);
  });

  function togglePause() {
    if (!audioCtx) return;
    if (isPaused) {
      audioCtx.resume().catch(() => {});
      isPaused = false;
    } else {
      audioCtx.suspend().catch(() => {});
      isPaused = true;
    }
    document.getElementById('tts-status').textContent = isPaused ? '已暂停' : '播放中';
    refreshUI();
  }
  document.getElementById('tts-pp').addEventListener('click', togglePause);

  function navigateReading(direction) {
    browser.runtime.sendMessage({ type: 'navigate', direction }).then(res => {
      if (res && res.ok === false) showToast(res.error || '无法切换段落', 2000);
    }).catch(() => showToast('切换段落失败', 2000));
  }
  document.getElementById('tts-prev').addEventListener('click', () => navigateReading(-1));
  document.getElementById('tts-next').addEventListener('click', () => navigateReading(1));
  document.getElementById('tts-stop').addEventListener('click', hardStop);

  function hardStop() {
    stopAll();
    try { browser.runtime.sendMessage({ type: 'stop' }); } catch { /* 忽略 */ }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    isPaused = false;
    clearBusy('已停止');
  }

  // ── 进度显示：进度条 + 剩余时间 ──
  let totalChars = 0, scheduledChars = 0, scheduledDur = 0, timelineStart = 0, secPerChar = 0;
  let ticker = null;

  function fmtRemain(sec) {
    if (!isFinite(sec) || sec < 0) return '--:--';
    const m = Math.floor(sec / 60), s = Math.round(sec % 60);
    return m > 0 ? `${m}:${String(s).padStart(2, '0')}` : `${s}s`;
  }

  function setBar(pct) {
    document.getElementById('tts-prog-bar').style.height = Math.max(0, Math.min(100, pct)) + '%';
  }

  function updateProgress() {
    if (!audioCtx || !totalChars || !timelineStart) return;
    syncCurrentParagraph();
    // 总时长按已播音频的平均字速外推（流式首段未完成时用 0.3s/字占位）；暂停时 currentTime 冻结，剩余自动不变
    const estTotal = totalChars * (secPerChar > 0 ? secPerChar : 0.3);
    const elapsed = Math.max(0, audioCtx.currentTime - timelineStart);
    const pct = estTotal > 0 ? Math.min(99, (elapsed / estTotal) * 100) : 0;
    setBar(pct);
    document.getElementById('tts-prog-txt').textContent = '-' + fmtRemain(Math.max(0, estTotal - elapsed));
  }

  function startTicker() {
    if (ticker) return;
    ticker = setInterval(updateProgress, 500);
  }

  function stopTicker() { if (ticker) { clearInterval(ticker); ticker = null; } }

  function checkDone() {
    if (!allDone || scheduling || activeSources.length || queue.length) return;
    allDone = false;
    setBar(100);
    document.getElementById('tts-prog-txt').textContent = '0s';
    clearTimeout(doneTimer);
    doneTimer = setTimeout(() => clearBusy('播放完成'), 400);
  }

  // ── 核心朗读逻辑：Web Audio 调度队列 ──
  let audioCtx = null;
  let activeSources = [];
  let nextStartAt = 0;
  let playToken = 0;
  let allDone = false;
  let queue = [];
  let scheduling = false;
  let timelineEntries = [];
  let pcmCarry = null;

  function ensureMasterGain() {
    if (!audioCtx) return null;
    if (!masterGain) {
      masterGain = audioCtx.createGain();
      masterGain.gain.value = volume;
      masterGain.connect(audioCtx.destination);
    }
    return masterGain;
  }

  function setVolume(v) {
    volume = Math.max(0, Math.min(1, Number(v) || 0));
    if (masterGain && audioCtx) {
      try { masterGain.gain.setTargetAtTime(volume, audioCtx.currentTime, 0.015); }
      catch { masterGain.gain.value = volume; }
    }
  }

  function getCtx() {
    if (!audioCtx || audioCtx.state === 'closed') {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      try { audioCtx = new Ctor({ sampleRate: 24000 }); }
      catch { audioCtx = new Ctor(); }
      masterGain = null;
      pcmCarry = null;
    }
    ensureMasterGain();
    if (audioCtx.state === 'suspended' && !isPaused) audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  function doRead(text) {
    isPaused = false;
    showBusy('合成中…');
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    stopAudio();
    playToken++;
    allDone = false;
    lastHighlightedParagraph = -1;
    lastSharedScrolled = null;
    clearHighlight();
    totalChars = text.length;
    scheduledChars = 0; scheduledDur = 0; secPerChar = 0;
    setBar(0);
    document.getElementById('tts-prog-txt').textContent = '--:--';
    startTicker();
    try {
      browser.runtime.sendMessage({ type: 'synthesize', text });
    } catch (e) {
      showToast('请求失败: ' + e.message, 3000);
    }
  }

  function stopAudio() {
    for (const s of activeSources) { try { s.onended = null; s.stop(); } catch { /* 已结束 */ } }
    activeSources = [];
    queue = [];
    timelineEntries = [];
    nextStartAt = 0;
    timelineStart = 0;
    pcmCarry = null;
  }

  // 按 Web Audio 时间轴判断当前真正在响的段落，避免预取/提前解码导致高亮跑在声音前面
  function syncCurrentParagraph() {
    if (!audioCtx || !timelineEntries.length) return;
    const t = audioCtx.currentTime;
    let activeP = -1;
    for (const e of timelineEntries) {
      if (t >= e.startAt - 0.02 && t < e.endAt) { activeP = e.paragraphIndex; break; }
    }
    if (activeP < 0 || activeP === lastHighlightedParagraph) return;
    lastHighlightedParagraph = activeP;
    highlightParagraph(activeP);
    try {
      browser.runtime.sendMessage({ type: 'currentParagraph', paragraphIndex: activeP, sessionId: currentSessionId }).catch(() => {});
    } catch { /* 忽略 */ }
  }

  function stopAll() {
    playToken++;
    allDone = false;
    clearTimeout(doneTimer);
    stopAudio();
  }

  function b64ToArrayBuffer(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  // 官方流式返回 24kHz PCM16LE mono 原始字节；按增量创建 AudioBuffer 直接排进时间轴，边收边播
  function decodePcm16(ctx, item) {
    if (item.streamFirst) pcmCarry = null;
    const bin = atob(item.b64);
    const incoming = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) incoming[i] = bin.charCodeAt(i);
    let bytes;
    if (pcmCarry !== null) {
      bytes = new Uint8Array(1 + incoming.length);
      bytes[0] = pcmCarry;
      bytes.set(incoming, 1);
      pcmCarry = null;
    } else {
      bytes = incoming;
    }
    if (bytes.length % 2 === 1) {
      pcmCarry = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    if (!bytes.length) return null;
    const samples = new Float32Array(bytes.length / 2);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
    const buffer = ctx.createBuffer(1, samples.length, 24000);
    try { buffer.copyToChannel(samples, 0); }
    catch { buffer.getChannelData(0).set(samples); }
    return buffer;
  }

  function enqueueChunk(b64, format, index, total, chunkLen, totChars, paragraphIndex, streamFirst) {
    queue.push({
      b64,
      format,
      chunkLen: chunkLen || 0,
      paragraphIndex: typeof paragraphIndex === 'number' ? paragraphIndex : -1,
      streamFirst: !!streamFirst,
    });
    if (totChars) totalChars = totChars;
    pump();
  }

  async function pump() {
    if (scheduling) return;
    scheduling = true;
    const myToken = playToken;
    try {
      while (queue.length && myToken === playToken) {
        const item = queue.shift();
        let audioBuffer = null;
        try {
          if (item.format === 'pcm16') {
            audioBuffer = decodePcm16(getCtx(), item);
            if (!audioBuffer) continue;
          } else {
            audioBuffer = await getCtx().decodeAudioData(b64ToArrayBuffer(item.b64));
          }
        } catch (e) {
          console.warn('TTS decode failed, chunk skipped:', e.message);
          continue;
        }
        if (myToken !== playToken) return;
        const src = audioCtx.createBufferSource();
        src.buffer = audioBuffer;
        src.connect(ensureMasterGain() || audioCtx.destination);
        const now = audioCtx.currentTime;
        if (!timelineStart || nextStartAt === 0) timelineStart = now;
        const startAt = Math.max(now + 0.03, nextStartAt);
        src.start(startAt);
        nextStartAt = startAt + audioBuffer.duration;
        scheduledDur = nextStartAt - timelineStart;
        if (item.chunkLen > 0) {
          scheduledChars += item.chunkLen;
          if (scheduledChars > 0 && scheduledDur > 0) secPerChar = scheduledDur / scheduledChars;
        }
        activeSources.push(src);
        if (item.paragraphIndex >= 0) {
          timelineEntries.push({ paragraphIndex: item.paragraphIndex, startAt, endAt: nextStartAt });
        }
        src.onended = () => {
          activeSources = activeSources.filter(s => s !== src);
          if (myToken === playToken) {
            syncCurrentParagraph();
            checkDone();
          }
        };
        showBusy(isPaused ? '已暂停' : '播放中');
      }
    } finally {
      scheduling = false;
      if (queue.length) pump();
      else if (myToken === playToken) checkDone();
    }
  }

  // ── 监听来自 background 的消息 ──
  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'stopped') {
      if (!isBusy && activeSources.length === 0 && queue.length === 0) return;
      stopAll();
      clearBusy('已停止');
    }
    if (msg.type === 'extractArticle') {
      try { sendResponse({ ok: true, data: extractArticle() }); }
      catch (e) { sendResponse({ ok: false, error: e?.message || String(e) }); }
    }
    if (msg.type === 'highlightParagraph') {
      lastHighlightedParagraph = Number(msg.paragraphIndex);
      highlightParagraph(Number(msg.paragraphIndex));
    }
    if (msg.type === 'setVolume') {
      setVolume(msg.volume);
    }
    if (msg.type === 'togglePlayback') {
      if (isBusy) togglePause();
    }
    if (msg.type === 'showToast') {
      showToast(msg.message || '', 2000);
    }
    if (msg.type === 'ttsStatus') {
      showBusy(msg.msg);
    }
    if (msg.type === 'playStart') {
      stopAll();
      isPaused = false;
      currentSessionId = msg.sessionId || 0;
      lastHighlightedParagraph = -1;
      lastSharedScrolled = null;
      clearHighlight();
      if (typeof msg.volume === 'number') setVolume(msg.volume);
      totalChars = msg.totalChars || 0;
      scheduledChars = 0; scheduledDur = 0; secPerChar = 0;
      setBar(0);
      document.getElementById('tts-prog-txt').textContent = '--:--';
      if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      showBusy('合成中…');
      startTicker();
    }
    if (msg.type === 'playChunk') {
      enqueueChunk(msg.audioBase64, msg.format, msg.index, msg.total, msg.chunkLen, msg.totalChars, msg.paragraphIndex, msg.streamFirst);
    }
    if (msg.type === 'playChunkChars') {
      const len = Number(msg.chunkLen) || 0;
      scheduledChars += len;
      if (scheduledChars > 0 && scheduledDur > 0) secPerChar = scheduledDur / scheduledChars;
    }
    if (msg.type === 'playEnd') {
      if (isBusy) { allDone = true; checkDone(); }
    }
    if (msg.type === 'ttsError') {
      stopAll();
      clearBusy();
      showToast('错误: ' + msg.error, 3000);
    }
  });

  // 页面离开/刷新时让后台停止继续合成
  window.addEventListener('pagehide', () => {
    if (!isBusy) return;
    try { browser.runtime.sendMessage({ type: 'stop' }).catch(() => {}); } catch { /* 忽略 */ }
  });
})();
