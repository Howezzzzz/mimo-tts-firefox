(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const MAX_B64 = 10 * 1024 * 1024;

  function describeDataUri(uri) {
    const m = /^data:([^;,]+);base64,(.*)$/.exec(uri || '');
    if (!m) return null;
    const b64 = m[2];
    let pad = 0;
    if (b64.endsWith('==')) pad = 2;
    else if (b64.endsWith('=')) pad = 1;
    return { mime: m[1], bytes: Math.max(0, Math.floor(b64.length * 3 / 4) - pad) };
  }

  function pickMime(file) {
    const isMp3 = /\.mp3$/i.test(file.name) || /^audio\/(mpeg|mp3)$/i.test(file.type || '');
    const isWav = /\.wav$/i.test(file.name) || /^audio\/(x-)?wav(e)?$/i.test(file.type || '');
    if (isWav) return 'audio/wav';
    if (isMp3) return 'audio/mpeg';
    return null;
  }

  function setStatus(text, kind = '') {
    $('status').textContent = text;
    $('status').className = 'status' + (kind ? ' ' + kind : '');
  }

  async function loadSettings() {
    const data = await browser.storage.local.get('ttsSettings');
    return data.ttsSettings || {};
  }

  async function saveRefAudio(value) {
    const data = await browser.storage.local.get('ttsSettings');
    const settings = data.ttsSettings || {};
    settings.mimo = { ...(settings.mimo || {}), refAudio: value };
    await browser.storage.local.set({ ttsSettings: settings });
  }

  async function refreshCurrent() {
    try {
      const s = await loadSettings();
      const ref = s.mimo?.refAudio || '';
      const clear = $('clear-btn');
      if (ref.startsWith('data:')) {
        const info = describeDataUri(ref);
        $('current').textContent = info
          ? `本地样本（${info.mime}，约 ${(info.bytes / 1024).toFixed(0)} KB）`
          : '本地样本（格式未知）';
        clear.disabled = false;
      } else if (ref.startsWith('http')) {
        $('current').textContent = `音频 URL：${ref}`;
        clear.disabled = false;
      } else {
        $('current').textContent = '未保存参考音频';
        clear.disabled = true;
      }
    } catch (e) {
      $('current').textContent = '读取失败：' + (e?.message || e);
    }
  }

  let closing = false;
  async function closePage() {
    if (closing) return;
    closing = true;
    try {
      const tab = await browser.tabs.getCurrent();
      if (tab?.id != null) {
        await browser.tabs.remove(tab.id);
        return;
      }
    } catch { /* 回退 window.close */ }
    window.close();
  }

  $('ref-file').addEventListener('change', () => {
    const f = $('ref-file').files[0];
    if (!f) return;
    const mime = pickMime(f);
    if (!mime) {
      setStatus('仅支持 mp3 / wav 音频，请重新选择', 'err');
      $('ref-file').value = '';
      return;
    }
    if (Math.ceil(f.size / 3) * 4 + 64 > MAX_B64) {
      setStatus('Base64 编码后超过 10MB，请压缩文件或改用音频 URL', 'err');
      $('ref-file').value = '';
      return;
    }
    setStatus('正在读取并保存…');
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const res = String(reader.result || '');
        const b64 = res.includes(',') ? res.slice(res.indexOf(',') + 1) : res;
        await saveRefAudio(`data:${mime};base64,${b64}`);
        setStatus(`已保存：${f.name}（${mime}，约 ${(f.size / 1024).toFixed(0)} KB）。即将返回扩展…`, 'ok');
        await refreshCurrent();
        setTimeout(closePage, 1200);
      } catch (e) {
        setStatus('保存失败：' + (e?.message || e), 'err');
      }
    };
    reader.onerror = () => setStatus('读取文件失败，请重试', 'err');
    reader.readAsDataURL(f);
  });

  $('clear-btn').addEventListener('click', async () => {
    try {
      await saveRefAudio('');
      $('ref-file').value = '';
      await refreshCurrent();
      setStatus('已清除已保存的参考音频，可关闭本页或重新选择文件', 'ok');
    } catch (e) {
      setStatus('清除失败：' + (e?.message || e), 'err');
    }
  });

  $('close-btn').addEventListener('click', closePage);
  refreshCurrent();
})();
