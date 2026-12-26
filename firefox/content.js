(function () {
  'use strict';

  let hasSelection = false;
  let isBusy = false;   // 合成/播放中
  let isPaused = false;
  let currentPara = 0;  // 当前播放段落索引

  // ── 浮动按钮：默认隐藏，选中文字或播放中才显示 ──
  const btn = document.createElement('div');
  btn.id = 'tts-read-aloud-btn';
  btn.textContent = '🔊';
  btn.title = 'TTS: 选中文字后点击朗读';
  btn.style.display = 'none';
  (document.documentElement || document.body).appendChild(btn);

  // ── 控制面板：播放时唯一控件（状态+暂停/继续+停止+进度条+剩余时间）──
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
    <input type="range" id="tts-vol" min="0" max="100" value="100" title="音量">
  `;
  (document.documentElement || document.body).appendChild(panel);

  // 音量记忆
  const savedVol = parseInt(localStorage.getItem('tts-vol') ?? '100');
  document.getElementById('tts-vol').value = isNaN(savedVol) ? 100 : savedVol;

  // 控件位置（按钮/面板共用，可拖动记忆）
  let posX = window.innerWidth - 24 - 48;
  let posY = window.innerHeight - 24 - 48;

  function refreshUI() {
    guardUi();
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
      const w = panel.offsetWidth || 260, h = panel.offsetHeight || 34;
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

  // 防侵蚀：部分站点会在点击时清除 fixed/z-index 极高的“浮窗”节点；
  // 播放中若控件被移除则重新挂载，避免取消选区等操作误伤控制面板
  function guardUi() {
    if (!isBusy) return;
    const host = document.documentElement || document.body;
    if (!panel.isConnected) host.appendChild(panel);
    if (!btn.isConnected) host.appendChild(btn);
    if (!toast.isConnected) host.appendChild(toast);
    if (panel.style.display !== 'flex') panel.style.display = 'flex';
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

  // 播放中：页面任意点击（含取消选区）后立即守护一次，不等轮询
  document.addEventListener('click', () => { if (isBusy) guardUi(); }, true);
  window.addEventListener('resize', () => { refreshUI(); });

  // ── 恢复上次位置 ──
  const savedPos = localStorage.getItem('tts-btn-pos');
  if (savedPos) {
    const { left, top } = JSON.parse(savedPos);
    posX = parseInt(left) || posX;
    posY = parseInt(top) || posY;
  }

  // ── 状态提示 ──
  const toast = document.createElement('div');
  toast.id = 'tts-toast';
  toast.style.display = 'none';
  (document.documentElement || document.body).appendChild(toast);

  function showToast(msg, duration = 2000) {
    toast.textContent = msg;
    toast.style.display = 'block';
    if (duration > 0) setTimeout(() => { toast.style.display = 'none'; }, duration);
  }

  function showBusy(msg) {
    isBusy = true;
    if (msg) document.getElementById('tts-status').textContent = msg;
    startTicker(); // 播放全周期轮询（含等待首段期间），兼作控件防侵蚀守护
    refreshUI();
  }

  function clearBusy(msg) {
    if (msg) showToast(msg, 1500);
    else toast.style.display = 'none';
    isBusy = false;
    isPaused = false;
    stopTicker();
    setBar(0);
    document.getElementById('tts-prog-txt').textContent = '--:--';
    refreshUI();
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
    // 若选中位于正文段落内 → 段落模式（高亮+从该段起读并续读后文）
    try {
      browser.runtime.sendMessage({ type: 'extractParagraphs', selectionText: text }).then(res => {
        if (res?.paragraphs?.length && res.selectedParagraphIndex >= 0) {
          showBusy('合成中…');
          stopAudio();
          playToken++;
          allDone = false;
          totalChars = res.paragraphs.slice(res.selectedParagraphIndex).join('').length;
          scheduledChars = 0; scheduledDur = 0;
          setBar(0);
          document.getElementById('tts-prog-txt').textContent = '--:--';
          startTicker();
          browser.runtime.sendMessage({ type: 'readParagraphs', paragraphs: res.paragraphs, startPara: res.selectedParagraphIndex });
        } else {
          doRead(text);
        }
      }).catch(() => doRead(text));
    } catch { doRead(text); }
  });

  document.getElementById('tts-pp').addEventListener('click', () => {
    if (!audioCtx) return;
    if (isPaused) {
      audioCtx.resume().catch(() => {});
      isPaused = false;
    } else {
      audioCtx.suspend().catch(() => {});
      isPaused = true;
    }
    refreshUI();
  });

  document.getElementById('tts-prev').addEventListener('click', () => {
    try { browser.runtime.sendMessage({ type: 'seekPara', delta: -1 }); } catch { /* 忽略 */ }
  });
  document.getElementById('tts-next').addEventListener('click', () => {
    try { browser.runtime.sendMessage({ type: 'seekPara', delta: 1 }); } catch { /* 忽略 */ }
  });
  document.getElementById('tts-vol').addEventListener('input', e => {
    const v = e.target.value / 100;
    if (gainNode) gainNode.gain.value = v;
    localStorage.setItem('tts-vol', e.target.value);
  });

  document.getElementById('tts-stop').addEventListener('click', hardStop);

  function hardStop() {
    stopAll();
    clearHighlight();
    try { browser.runtime.sendMessage({ type: 'stop' }); } catch { /* 忽略 */ }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    isPaused = false;
    clearBusy('已停止');
  }

  // ── 进度显示：进度条 + 剩余时间 ──
  let totalChars = 0, scheduledChars = 0, scheduledDur = 0, timelineStart = 0;
  let ticker = null;

  function fmtRemain(sec) {
    if (!isFinite(sec) || sec < 0) return '--:--';
    const m = Math.floor(sec / 60), s = Math.round(sec % 60);
    return m > 0 ? `${m}:${String(s).padStart(2, '0')}` : `${s}s`;
  }

  function setBar(pct) {
    document.getElementById('tts-prog-bar').style.width = Math.max(0, Math.min(100, pct)) + '%';
  }

  function updateProgress() {
    if (!audioCtx || !totalChars || !scheduledChars || !timelineStart) return;
    // 总时长按字数外推；暂停时 currentTime 冻结，剩余自动不变
    const estTotal = scheduledDur * (totalChars / scheduledChars);
    const elapsed = Math.max(0, audioCtx.currentTime - timelineStart);
    const pct = estTotal > 0 ? Math.min(99, (elapsed / estTotal) * 100) : 0;
    setBar(pct);
    document.getElementById('tts-prog-txt').textContent = '-' + fmtRemain(Math.max(0, estTotal - elapsed));
  }

  function startTicker() {
    if (ticker) return;
    ticker = setInterval(() => { updateProgress(); guardUi(); }, 500);
  }

  function stopTicker() {
    if (ticker) { clearInterval(ticker); ticker = null; }
  }

  // ── 核心朗读逻辑：Web Audio 调度队列 ──
  let audioCtx = null;
  let gainNode = null;
  let activeSources = [];
  let nextStartAt = 0;
  let playToken = 0;
  let allDone = false;
  let queue = [];
  let scheduling = false;

  function getCtx() {
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      gainNode = audioCtx.createGain();
      gainNode.gain.value = (parseInt(localStorage.getItem('tts-vol') ?? '100') || 100) / 100;
      gainNode.connect(audioCtx.destination);
    }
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
    totalChars = text.length;
    scheduledChars = 0; scheduledDur = 0;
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
    nextStartAt = 0;
    timelineStart = 0;
  }

  function stopAll() {
    playToken++;
    stopAudio();
  }

  function b64ToArrayBuffer(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  // ── 正文提取与段落高亮（参考 mimo-reader 启发式，自实现）──
  const cleanText = s => (s || '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  let readingNodes = [];
  let currentHL = null;
  let hlStyleAdded = false;

  function ensureHlStyle() {
    if (hlStyleAdded) return;
    const st = document.createElement('style');
    st.textContent = `
      .tts-cur-para{background:rgba(255,220,90,.38)!important;outline:2px solid rgba(224,157,20,.82)!important;outline-offset:3px!important;border-radius:3px!important;scroll-margin-block:30vh!important;transition:background-color .18s ease, outline-color .18s ease!important}
      @media (prefers-color-scheme: dark){.tts-cur-para{background:transparent!important;outline:2px solid #fbbf24!important}}
    `;
    (document.head || document.documentElement).appendChild(st);
    hlStyleAdded = true;
  }

  function clearHighlight() {
    if (currentHL) currentHL.classList.remove('tts-cur-para');
    currentHL = null;
  }

  function highlightParagraph(index) {
    clearHighlight();
    const node = readingNodes[index];
    if (!node || !node.isConnected) return;
    ensureHlStyle();
    currentHL = node;
    node.classList.add('tts-cur-para');
    try { node.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' }); } catch { /* 忽略 */ }
  }

  function extractArticle(selectionText) {
    const selectors = [
      'article', "[role='main']", 'main', '.article-content', '.article__content',
      '.chapter-content', '.read-content', '.reader-content', '#content', '#chaptercontent', '.content',
    ];
    let best = null, bestScore = 0;
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!el.isConnected || el.closest('nav,header,footer,aside,form')) continue;
        const txt = cleanText(el.innerText || el.textContent);
        const pCount = el.querySelectorAll('p').length;
        const score = txt.length + pCount * 100;
        if (txt.length > 250 && score > bestScore) { best = el; bestScore = score; }
      }
    }
    if (!best) {
      for (const el of document.querySelectorAll('body div, body section')) {
        if (el.closest('nav,header,footer,aside,form')) continue;
        const txt = cleanText(el.innerText || el.textContent);
        const pCount = el.querySelectorAll('p').length;
        const score = txt.length + pCount * 120;
        if (txt.length > 300 && score > bestScore) { best = el; bestScore = score; }
      }
    }
    const source = best || document.body;
    let nodes = [...source.querySelectorAll('p')].filter(p => cleanText(p.innerText || p.textContent).length > 0);
    let paragraphs = nodes.map(p => cleanText(p.innerText || p.textContent));
    if (paragraphs.join('').length < 250) {
      paragraphs = cleanText(source.innerText || source.textContent).split(/\n+/).map(cleanText).filter(t => t.length > 0);
      nodes = paragraphs.map(() => source);
    }
    readingNodes = nodes;

    // 选区落点：定位选中文字在哪个段落
    let selectedParagraphIndex = -1;
    if (selectionText) {
      const normalized = cleanText(selectionText);
      if (normalized) {
        const live = window.getSelection();
        if (live && live.rangeCount && !live.isCollapsed) {
          try {
            const el = live.getRangeAt(0).startContainer;
            const pe = (el && el.nodeType === Node.ELEMENT_NODE ? el : el && el.parentElement);
            const pNode = pe && pe.closest ? pe.closest('p') : null;
            if (pNode) selectedParagraphIndex = nodes.indexOf(pNode);
          } catch { /* 忽略 */ }
        }
        if (selectedParagraphIndex < 0) {
          selectedParagraphIndex = paragraphs.findIndex(p => p.includes(normalized));
        }
      }
    }
    return { paragraphs, selectedParagraphIndex };
  }

  function enqueueChunk(b64, format, index, total, chunkLen, totChars, para) {
    queue.push({ b64, format, chunkLen: chunkLen || 0, para: typeof para === 'number' ? para : -1 });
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
          audioBuffer = await getCtx().decodeAudioData(b64ToArrayBuffer(item.b64));
        } catch (e) {
          console.warn('TTS decode failed, chunk skipped:', e.message);
          continue;
        }
        if (myToken !== playToken) return;
        const src = audioCtx.createBufferSource();
        src.buffer = audioBuffer;
        src.connect(gainNode);
        const now = audioCtx.currentTime;
        if (!timelineStart || nextStartAt === 0) timelineStart = now;
        const startAt = Math.max(now + 0.03, nextStartAt);
        src.start(startAt);
        nextStartAt = startAt + audioBuffer.duration;
        scheduledDur = nextStartAt - timelineStart;
        scheduledChars += item.chunkLen;
        activeSources.push(src);
        // 段落高亮跟随 + 进度上报（按实际开播时刻触发）
        if (item.para >= 0) {
          const paraIdx = item.para;
          const waitMs = Math.max(0, (startAt - now) * 1000);
          const myPlayToken = playToken;
          setTimeout(() => {
            if (myPlayToken === playToken) {
              highlightParagraph(paraIdx);
              try { browser.runtime.sendMessage({ type: 'paraProgress', para: paraIdx }); } catch { /* 忽略 */ }
            }
          }, waitMs);
        }
        src.onended = () => {
          activeSources = activeSources.filter(s => s !== src);
          if (activeSources.length === 0 && queue.length === 0 && allDone && myToken === playToken) {
            setBar(100);
            document.getElementById('tts-prog-txt').textContent = '0s';
            setTimeout(() => clearBusy('播放完成'), 400);
            allDone = false;
          }
        };
        showBusy(isPaused ? '已暂停' : '播放中');
      }
    } finally {
      scheduling = false;
      if (queue.length && myToken === playToken) pump();
    }
  }

  // ── 监听来自 background 的消息 ──
  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'stopped') {
      stopAll();
      clearBusy('已停止');
      clearHighlight();
    }
    if (msg.type === 'extractParagraphs') {
      sendResponse(extractArticle(msg.selectionText || ''));
      return false;
    }
    if (msg.type === 'getFullText') {
      sendResponse(document.body.innerText.trim());
    }
    if (msg.type === 'ttsStatus') {
      showBusy(msg.msg);
    }
    if (msg.type === 'togglePause') {
      if (audioCtx) {
        if (isPaused) { audioCtx.resume().catch(() => {}); isPaused = false; }
        else { audioCtx.suspend().catch(() => {}); isPaused = true; }
        refreshUI();
      }
      return false;
    }
    if (msg.type === 'pipelineStart') {
      // 跳段/重新起读：清旧队列与时间轴，保留面板
      stopAudio();
      playToken++;
      allDone = false;
      scheduledChars = 0; scheduledDur = 0; timelineStart = 0;
      setBar(0);
      document.getElementById('tts-prog-txt').textContent = '--:--';
      startTicker();
      showBusy('定位中…');
      return false;
    }
    if (msg.type === 'playChunk') {
      if (!isBusy) { showBusy('播放中…'); startTicker(); } // 右键菜单触发时补显面板
      if (typeof msg.para === 'number' && msg.para >= 0) currentPara = msg.para;
      enqueueChunk(msg.audioBase64, msg.format, msg.index, msg.total, msg.chunkLen, msg.totalChars, msg.para);
    }
    if (msg.type === 'playEnd') {
      allDone = true;
      if (activeSources.length === 0 && queue.length === 0) { setBar(100); setTimeout(() => { clearBusy('播放完成'); clearHighlight(); }, 400); allDone = false; }
    }
    if (msg.type === 'playAudio') {
      if (msg.error) {
        showToast('错误: ' + msg.error, 3000);
      } else {
        stopAll();
        showBusy('播放中…');
        startTicker();
        enqueueChunk(msg.audioBase64, msg.format, 0, 1, 0, 0);
        allDone = true;
      }
    }
    if (msg.type === 'ttsError') {
      stopAll();
      showToast('错误: ' + msg.error, 3000);
      clearBusy();
    }
  });
})();
