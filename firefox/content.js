(function () {
  'use strict';

  let hasSelection = false;
  let isBusy = false;   // 合成/播放中
  let isPaused = false;
  let doneTimer = null, toastTimer = null;

  // ── 浮动按钮：默认隐藏，选中文字或播放中才显示 ──
  const btn = document.createElement('div');
  btn.id = 'tts-read-aloud-btn';
  btn.textContent = '🔊';
  btn.title = 'TTS: 选中文字后点击朗读';
  btn.style.display = 'none';
  document.body.appendChild(btn);

  // ── 控制面板：播放时唯一控件（状态+暂停/继续+停止+进度条+剩余时间）──
  const panel = document.createElement('div');
  panel.id = 'tts-panel';
  panel.style.display = 'none';
  panel.innerHTML = `
    <span id="tts-status">播放中</span>
    <button id="tts-pp" title="暂停">⏸</button>
    <button id="tts-stop" title="停止">⏹</button>
    <div id="tts-prog-wrap"><div id="tts-prog-bar"></div></div>
    <span id="tts-prog-txt">--:--</span>
  `;
  document.body.appendChild(panel);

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

  // ── 状态提示 ──
  const toast = document.createElement('div');
  toast.id = 'tts-toast';
  toast.style.display = 'none';
  document.body.appendChild(toast);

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
    doRead(text);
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
    document.getElementById('tts-status').textContent = isPaused ? '已暂停' : '播放中';
    refreshUI();
  });

  document.getElementById('tts-stop').addEventListener('click', hardStop);

  function hardStop() {
    stopAll();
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

  function getCtx() {
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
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

  function enqueueChunk(b64, format, index, total, chunkLen, totChars) {
    queue.push({ b64, format, chunkLen: chunkLen || 0 });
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
        src.connect(audioCtx.destination);
        const now = audioCtx.currentTime;
        if (!timelineStart || nextStartAt === 0) timelineStart = now;
        const startAt = Math.max(now + 0.03, nextStartAt);
        src.start(startAt);
        nextStartAt = startAt + audioBuffer.duration;
        scheduledDur = nextStartAt - timelineStart;
        scheduledChars += item.chunkLen;
        activeSources.push(src);
        src.onended = () => {
          activeSources = activeSources.filter(s => s !== src);
          if (myToken === playToken) checkDone();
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
      stopAll();
      clearBusy('已停止');
    }
    if (msg.type === 'getFullText') {
      const els = ['tts-read-aloud-btn', 'tts-panel', 'tts-toast'].map(id => document.getElementById(id));
      const prev = els.map(el => el && el.style.display);
      els.forEach(el => { if (el) el.style.display = 'none'; });
      const text = document.body.innerText.trim();
      els.forEach((el, i) => { if (el) el.style.display = prev[i]; });
      sendResponse(text);
    }
    if (msg.type === 'ttsStatus') {
      showBusy(msg.msg);
    }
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
    if (msg.type === 'playChunk') {
      enqueueChunk(msg.audioBase64, msg.format, msg.index, msg.total, msg.chunkLen, msg.totalChars);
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
})();
