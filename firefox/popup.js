const $ = id => document.getElementById(id);
const clampVolume = v => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 80;
};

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
}
$('mimo-model').addEventListener('change', toggleMimoModel);

// 参考音频文件 → data URI（音色复刻用）
let refAudioDataUri = '';
$('mimo-ref-file').addEventListener('change', () => {
  const f = $('mimo-ref-file').files[0];
  if (!f) return;
  if (f.size > 10 * 1024 * 1024) { $('mimo-ref-status').textContent = '文件超过 10MB，请改用音频 URL'; return; }
  const reader = new FileReader();
  reader.onload = () => {
    refAudioDataUri = reader.result;
    $('mimo-ref-status').textContent = `已选：${f.name}（${(f.size / 1024).toFixed(0)} KB）`;
  };
  reader.onerror = () => { $('mimo-ref-status').textContent = '读取失败'; };
  reader.readAsDataURL(f);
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
  $('mimo-ref-url').value = (s.mimo?.refAudio || '').startsWith('http') ? s.mimo.refAudio : '';
  if ((s.mimo?.refAudio || '').startsWith('data:')) { $('mimo-ref-status').textContent = '已保存上次上传的参考音频（重新选文件可替换）'; }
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

// 保存设置
$('save-btn').addEventListener('click', async () => {
  const prev = (await browser.storage.local.get('ttsSettings')).ttsSettings || {};
  const prevMimo = prev.mimo || {};
  const oldRef = prevMimo.refAudio || '';
  const mimoMode = $('mimo-mode').value;
  const settings = {
    engine: $('engine').value,
    volume: clampVolume($('volume').value),
    mimo: mimoMode === 'direct' ? {
      ...prevMimo,
      mode: 'direct',
      server: $('mimo-server').value,
      api: $('mimo-api').value.trim(),
      apiKey: $('mimo-apikey').value.trim(),
      model: $('mimo-model').value,
      voice: $('mimo-voice-direct').value,
      voiceDesc: $('mimo-voice-desc').value,
      optimizePreview: $('mimo-optimize-preview').checked,
      refAudio: $('mimo-ref-url').value.trim() || refAudioDataUri || (oldRef.startsWith('data:') ? oldRef : ''),
      styleTag: $('mimo-style-tag').value,
      stream: $('mimo-stream').checked,
      director: $('mimo-director-direct').value,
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
