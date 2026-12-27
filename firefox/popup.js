const $ = id => document.getElementById(id);
const clampVolume = v => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 80;
};
const VALID_SPEEDS = [1, 3, 5, 7, 9];
const DIALECTS = ['东北话', '四川话', '河南话', '粤语'];
const DIRECTOR_TEMPLATE = '角色：\n场景：\n指导：\n- 语速与顿挫：\n- 气息与实声：\n- 咬字与情绪：';

// 版本号直接读扩展清单，避免与界面副本不一致
const manifest = browser.runtime.getManifest?.();
if (manifest) $('app-version').textContent = 'v' + manifest.version;

// 引擎切换：显示/隐藏对应设置面板
$('engine').addEventListener('change', () => {
  const engine = $('engine').value;
  ['mimo', 'astra', 'moss'].forEach(e => {
    $(`${e}-settings`).classList.toggle('hidden', e !== engine);
  });
});

// MiMo 接入方式切换：直连 / 本地服务
function toggleMimoMode() {
  const direct = $('mimo-mode').value === 'direct';
  $('mimo-direct-box').classList.toggle('hidden', !direct);
  $('mimo-server-box').classList.toggle('hidden', direct);
}
$('mimo-mode').addEventListener('change', toggleMimoMode);

// 模型切换：显示对应音色配置区
function toggleMimoModel() {
  const m = $('mimo-model').value;
  $('mimo-v-preset').classList.toggle('hidden', m !== 'mimo-v2.5-tts');
  $('mimo-v-vd').classList.toggle('hidden', m !== 'mimo-v2.5-tts-voicedesign');
  $('mimo-v-vc').classList.toggle('hidden', m !== 'mimo-v2.5-tts-voiceclone');
  if (m !== 'mimo-v2.5-tts') $('mimo-singing').checked = false;
}
$('mimo-model').addEventListener('change', toggleMimoModel);

// 参考音频文件 → data URI（音色复刻用；官方仅支持 mp3 / wav，Base64 不超过 10MB）
let refAudioDataUri = '';
function describeDataUri(uri) {
  const m = /^data:([^;,]+);base64,(.*)$/.exec(uri || '');
  if (!m) return null;
  const b64 = m[2];
  let pad = 0;
  if (b64.endsWith('==')) pad = 2;
  else if (b64.endsWith('=')) pad = 1;
  const bytes = Math.max(0, Math.floor(b64.length * 3 / 4) - pad);
  return { mime: m[1], bytes };
}
function renderRefStatus(note) {
  const status = $('mimo-ref-status');
  if (note) { status.textContent = note; return; }
  const url = $('mimo-ref-url').value.trim();
  if (refAudioDataUri) {
    const info = describeDataUri(refAudioDataUri);
    const desc = info ? `${info.mime}，约 ${(info.bytes / 1024).toFixed(0)} KB` : '格式未知';
    status.textContent = `已保存本地样本：${desc}${url ? '（填写 URL 时优先使用 URL）' : ''}`;
    return;
  }
  status.textContent = url ? `当前使用音频 URL：${url}` : '未选择参考音频';
}
$('mimo-ref-file').addEventListener('change', () => {
  const f = $('mimo-ref-file').files[0];
  if (!f) return;
  const isMp3 = /\.mp3$/i.test(f.name) || /^audio\/(mpeg|mp3)$/i.test(f.type || '');
  const isWav = /\.wav$/i.test(f.name) || /^audio\/(x-)?wav(e)?$/i.test(f.type || '');
  if (!isMp3 && !isWav) {
    renderRefStatus('仅支持 mp3 / wav 音频，未替换当前样本');
    return;
  }
  if (Math.ceil(f.size / 3) * 4 + 64 > 10 * 1024 * 1024) {
    renderRefStatus('Base64 编码后超过 10MB，未替换当前样本；请压缩或改用音频 URL');
    return;
  }
  const dataMime = isWav ? 'audio/wav' : 'audio/mpeg';
  const reader = new FileReader();
  reader.onload = () => {
    const res = String(reader.result || '');
    const b64 = res.includes(',') ? res.slice(res.indexOf(',') + 1) : res;
    refAudioDataUri = `data:${dataMime};base64,${b64}`;
    renderRefStatus();
  };
  reader.onerror = () => { renderRefStatus('读取失败，未替换当前样本'); };
  reader.readAsDataURL(f);
});
$('mimo-ref-url').addEventListener('input', () => renderRefStatus());
$('mimo-ref-clear').addEventListener('click', () => {
  refAudioDataUri = '';
  $('mimo-ref-file').value = '';
  $('mimo-ref-url').value = '';
  renderRefStatus('已清除参考音频（点击“保存设置”后生效）');
});

// 导演模式模板一键填入
$('mimo-director-template').addEventListener('click', () => {
  const el = $('mimo-director-direct');
  el.value = DIRECTOR_TEMPLATE;
  el.focus();
});

// 刷新 MiMo 音色列表，返回 Promise
async function refreshMimoVoices(server, selectedVoice) {
  try {
    const resp = await fetch(`${server}/voices`);
    const data = await resp.json();
    const sel = $('mimo-voice');
    sel.innerHTML = '';
    const all = [...(data.built_in || []), ...(data.custom || []).map(v => v.name)];
    all.forEach(name => {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      sel.appendChild(opt);
    });
    // 设置选中的音色
    if (selectedVoice && all.includes(selectedVoice)) {
      sel.value = selectedVoice;
    }
  } catch (e) {
    // 服务器未启动，保持默认选项
  }
}

// 刷新 AstraTTS 音色列表
async function refreshAstraAvatars(server, selectedAvatar) {
  try {
    const resp = await fetch(`${server}/api/tts/fs/avatars?useV2=${$('astra-v2').checked}`);
    const data = await resp.json();
    const sel = $('astra-avatar');
    sel.innerHTML = '';
    const avatars = data.avatars || data || [];
    avatars.forEach(avatar => {
      const opt = document.createElement('option');
      opt.value = avatar.id || avatar;
      opt.textContent = avatar.id || avatar;
      sel.appendChild(opt);
    });
    if (selectedAvatar) sel.value = selectedAvatar;
  } catch (e) {
    // 服务器未启动，保持默认选项
  }
}

// 加载已保存的设置
async function loadSettings() {
  const data = await browser.storage.local.get('ttsSettings');
  const s = data.ttsSettings || {};
  $('engine').value = s.engine || 'mimo';
  const volume = clampVolume(s.volume);
  $('volume').value = volume;
  $('volume-value').textContent = volume + '%';
  $('mimo-mode').value = s.mimo?.mode || 'direct';
  $('mimo-api').value = s.mimo?.api || 'https://api.xiaomimimo.com/v1/chat/completions';
  $('mimo-apikey').value = s.mimo?.apiKey || '';
  $('mimo-model').value = ['mimo-v2.5-tts', 'mimo-v2.5-tts-voicedesign', 'mimo-v2.5-tts-voiceclone'].includes(s.mimo?.model) ? s.mimo.model : 'mimo-v2.5-tts';
  $('mimo-voice-direct').value = s.mimo?.voice || 'mimo_default';
  $('mimo-voice-desc').value = s.mimo?.voiceDesc || '';
  $('mimo-optimize-preview').checked = s.mimo?.optimizePreview || false;
  $('mimo-singing').checked = !!s.mimo?.singingMode;
  const sp = Number(s.mimo?.speed);
  $('mimo-speed').value = String(VALID_SPEEDS.includes(sp) ? sp : 5);
  const dialect = s.mimo?.dialect || '';
  $('mimo-dialect').value = DIALECTS.includes(dialect) ? dialect : '';
  const storedRef = s.mimo?.refAudio || '';
  refAudioDataUri = storedRef.startsWith('data:') ? storedRef : '';
  $('mimo-ref-url').value = storedRef.startsWith('http') ? storedRef : '';
  $('mimo-ref-file').value = '';
  renderRefStatus();
  $('mimo-style-tag').value = s.mimo?.styleTag || '';
  $('mimo-stream').checked = s.mimo?.stream || false;
  $('mimo-director-direct').value = s.mimo?.director || '';
  $('mimo-server').value = s.mimo?.server || 'http://localhost:18900';
  $('mimo-director').value = s.mimo?.director || '';
  $('mimo-auto-director').checked = s.mimo?.autoDirector || false;
  toggleMimoMode();
  toggleMimoModel();
  $('astra-server').value = s.astra?.server || 'http://localhost:5000';
  $('astra-v2').checked = s.astra?.useV2 || false;
  $('moss-server').value = s.moss?.server || 'http://localhost:18083';
  $('moss-ref-audio').value = s.moss?.refAudio || 'assets/audio/zh_1.wav';
  // 触发引擎切换
  $('engine').dispatchEvent(new Event('change'));
  // 先从服务器获取音色列表，再设置保存的值（仅服务模式；直连模式手填音色）
  if ($('mimo-mode').value === 'server') await refreshMimoVoices($('mimo-server').value, s.mimo?.voice);
  await refreshAstraAvatars($('astra-server').value, s.astra?.avatar);
}

// 刷新按钮事件
$('mimo-refresh').addEventListener('click', () => refreshMimoVoices($('mimo-server').value, $('mimo-voice').value));
$('astra-refresh').addEventListener('click', () => refreshAstraAvatars($('astra-server').value, $('astra-avatar').value));

// 音量拖动：立即作用于正在播放的页面并持久化，下次朗读沿用
$('volume').addEventListener('input', async () => {
  const volume = clampVolume($('volume').value);
  $('volume-value').textContent = volume + '%';
  browser.runtime.sendMessage({ type: 'setVolume', volume }).catch(() => {});
  const stored = (await browser.storage.local.get('ttsSettings')).ttsSettings || {};
  await browser.storage.local.set({ ttsSettings: { ...stored, volume } });
});

// 当前直连表单配置（保存与试听共用，包含未保存的输入）
function buildDirectMimoConfig() {
  const model = $('mimo-model').value;
  const speed = Number($('mimo-speed').value);
  return {
    mode: 'direct',
    server: $('mimo-server').value,
    api: $('mimo-api').value.trim(),
    apiKey: $('mimo-apikey').value.trim(),
    model,
    voice: $('mimo-voice-direct').value,
    voiceDesc: $('mimo-voice-desc').value,
    optimizePreview: $('mimo-optimize-preview').checked,
    refAudio: $('mimo-ref-url').value.trim() || refAudioDataUri,
    styleTag: $('mimo-style-tag').value,
    singingMode: model === 'mimo-v2.5-tts' && $('mimo-singing').checked,
    dialect: $('mimo-dialect').value,
    speed: VALID_SPEEDS.includes(speed) ? speed : 5,
    stream: $('mimo-stream').checked,
    director: $('mimo-director-direct').value,
  };
}

// 试听当前表单配置
$('test-btn').addEventListener('click', async () => {
  const statusEl = $('test-status');
  const audio = $('test-audio');
  const btn = $('test-btn');
  const text = $('test-text').value.trim();
  if (!text) { statusEl.textContent = '请输入试听文本'; return; }
  if ($('engine').value !== 'mimo' || $('mimo-mode').value !== 'direct') {
    statusEl.textContent = '试听仅支持 MiMo 官方 API 直连';
    return;
  }
  const mimo = buildDirectMimoConfig();
  if (!mimo.apiKey) { statusEl.textContent = '请先填写 API Key'; return; }
  btn.disabled = true;
  statusEl.textContent = '合成中…';
  try {
    audio.pause();
    audio.hidden = true;
    audio.removeAttribute('src');
    const res = await browser.runtime.sendMessage({ type: 'synthesizeTest', text, mimo });
    if (!res?.ok) throw new Error(res?.error || '试听合成失败');
    audio.src = `data:audio/wav;base64,${res.audioBase64}`;
    audio.hidden = false;
    statusEl.textContent = '合成完成，准备播放…';
    audio.play().then(() => {
      statusEl.textContent = '合成完成，正在播放（关闭弹窗会停止）';
    }).catch(() => {
      statusEl.textContent = '合成完成，请点击播放器播放';
    });
  } catch (e) {
    statusEl.textContent = '试听失败：' + (e?.message || e);
  } finally {
    btn.disabled = false;
  }
});

// 保存设置
$('save-btn').addEventListener('click', async () => {
  const prev = (await browser.storage.local.get('ttsSettings')).ttsSettings || {};
  const prevMimo = prev.mimo || {};
  const mimoMode = $('mimo-mode').value;
  const settings = {
    engine: $('engine').value,
    volume: clampVolume($('volume').value),
    mimo: mimoMode === 'direct' ? {
      ...prevMimo,
      ...buildDirectMimoConfig(),
    } : {
      ...prevMimo,
      mode: 'server',
      server: $('mimo-server').value,
      api: $('mimo-api').value.trim(),
      apiKey: $('mimo-apikey').value.trim(),
      model: $('mimo-model').value,
      voice: $('mimo-voice').value,
      director: $('mimo-director').value,
      autoDirector: $('mimo-auto-director').checked,
    },
    astra: {
      server: $('astra-server').value,
      avatar: $('astra-avatar').value,
      useV2: $('astra-v2').checked,
    },
    moss: {
      server: $('moss-server').value,
      refAudio: $('moss-ref-audio').value,
    },
  };
  await browser.storage.local.set({ ttsSettings: settings });
  const status = $('save-status');
  status.textContent = '已保存';
  setTimeout(() => { status.textContent = ''; }, 2000);
});

loadSettings();
