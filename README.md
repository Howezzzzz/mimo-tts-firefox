# MiMo TTS Reader (Firefox 扩展)

基于 [IA20201/tts-browser-extension](https://github.com/IA20201/tts-browser-extension) 改造、并参考 [samuelhou/mimo-reader](https://github.com/samuelhou/mimo-reader) 的阅读体验与稳定性设计而成的 Firefox 网页朗读扩展，**原生直连小米 MiMo V2.5 TTS 官方 API**，无需自建后端。选中网页文字右键即可朗读，也支持自动提取正文连续朗读。

## 功能特性

- **MiMo 官方 API 直连**：填 API 地址 + Key 即用，无需本地 Python 服务
- **正文自动提取**：右键「朗读网页正文」时优先识别 `article` / `main` / 常见正文容器，过滤导航、侧栏、页脚等噪音；识别失败回退到整页文本
- **段落跟随**：当前朗读的正文段落自动高亮并平滑滚动到可视区域（深色模式下只保留描边，不改网页配色）
- **段落导航**：悬浮控制栏提供上一段 / 下一段，跳转立即生效并取消旧的合成请求
- **三种合成模型**（官方文档全功能）：
  - `mimo-v2.5-tts` — 预置音色（冰糖 / 茉莉 / 苏打 / 白桦 / Mia / Chloe / Milo / Dean）
  - `mimo-v2.5-tts-voicedesign` — 用自然语言文本描述设计音色
  - `mimo-v2.5-tts-voiceclone` — 上传参考音频复刻音色（仅 mp3 / wav，Base64 后 ≤10MB；自动按格式写入 `data:audio/...;base64,`，或填音频 URL）
- **结构化风格控制**：唱歌开关（仅预置音色）、方言下拉（东北话 / 四川话 / 河南话 / 粤语）、其他风格标签与底下自然语言/导演指令自动合并；开头风格前缀自动生成 `(唱歌 东北话 温柔 开心)` 等，支持 `()` `（）` `[]`
- **语速档位**：很慢 / 偏慢 / 正常 / 偏快 / 很快 五档，映射为自然语言语速指令并入 `user` 消息；默认“正常”不附加指令，保持旧行为
- **导演模式**：自然语言风格指令或角色·场景·指导三段式；弹窗提供「导演模板」一键填入
- **音色设计默认描述**：voicedesign 音色描述留空时使用默认「自然、清晰、温柔的标准普通话女声」
- **弹窗试听**：输入试听文本，直接用当前未保存的表单配置合成并播放；仅官方 API 直连模式可用
- **参考音频管理**：显示已保存本地样本的 MIME 与大小；无效/超限文件不覆盖旧样本；可一键清除参考音频（保存后生效）；因 Firefox 弹窗会被系统文件选择框关闭，选择本地文件改在常驻标签页 `voiceclone.html` 中完成并直接保存、自动返回
- **音频标签**：正文或选中文字中可直接写 `(风格)` 或 `[叹气]` `[轻笑]` `[屏息]` 等细粒度标签，原样发送给模型；唱歌需预置音色且自动放在最前
- **智能润色**：voicedesign 模式支持 `audio.optimize_text_preview`
- **低延迟流式播放**：`mimo-v2.5-tts` 流式请求按 SSE 增量到达即送入 Web Audio 边收边播（PCM16LE 24kHz，片段结束再计入进度）；voicedesign / voiceclone 的流式按官方说明整段返回
- **长文流水线**：按段落切分（每段请求 ≤300 字），逐段请求、边播边预取，首段完成即出声
- **超时与重试**：响应头 30s / 首个音频块 45s / 流空闲 30s / 总耗时 120s 超时；每个片段最多重试 2 次（1s、2s；429 遵循 `Retry-After`，上限 120s）；确定性 4xx 不重试；空音频流会重试
- **Web Audio 无缝连播**：不受后台标签节流，段落时间轴首尾衔接
- **控制面板**：上一段 / 暂停继续 / 下一段 / 停止、进度条 + 剩余时间
- **实时音量**：弹窗音量滑块立即作用于当前播放
- **快捷键**：`开始 / 暂停 / 继续朗读`、`上一段`、`下一段`（默认不占用按键，可在 Firefox 附加组件管理器里分配）
- **浅色 / 深色主题**：弹窗与网页控制栏跟随系统外观
- **页面离开自动停止**：刷新、跳转或关闭标签页时取消后台合成
- 兼容保留原有 **AstraTTS / MOSS / 本地 tts-platform** 引擎

## 安装

### Firefox 附加组件平台（addons.mozilla.org）
已提交 AMO 公开上架审核：https://addons.mozilla.org/zh-CN/firefox/addon/mimo-tts-reader/  
审核通过后可直接从 AMO 安装；审核期间请使用下方的临时载入或 `.xpi` 安装方式。

### 临时载入（正式版 Firefox 通用）
1. 克隆或下载本仓库
2. 地址栏打开 `about:debugging#/runtime/this-firefox`
3. 点「载入临时附加组件」，选择 `firefox/manifest.json`
4. ⚠️ 临时载入重启浏览器后失效，需重新载入

### 永久安装（Developer Edition / Nightly / ESR）
1. `about:config` 中将 `xpinstall.signatures.required` 设为 `false`
2. 将 `firefox/` 目录打包为 zip 并改后缀 `.xpi`（manifest.json 须在压缩包根目录）
3. `about:addons` → 齿轮 → 「从文件安装附加组件」

> 注：正式版 Firefox 强制要求商店签名，未签名扩展仅能临时载入。

## 配置使用

1. 点击工具栏扩展图标打开设置
2. 引擎选择 **MiMo TTS**，接入方式选择 **「官方 API 直连」**
3. 填写：
   - **API 地址**：默认 `https://api.xiaomimimo.com/v1/chat/completions`
   - **API Key**：你的 MiMo API Key（[获取地址](https://mimo.mi.com)）
   - **模型**：按需选择预置 / 音色设计 / 音色复刻
   - 音色 / 音色描述 / 参考音频等按所选模型显示
4. 保存设置 → 网页中右键「🔊 朗读网页正文」或「🔊 朗读选中文字」

### 快捷键
在 `about:addons` → 齿轮 → 「管理扩展快捷键」中，为以下命令分配按键（默认不占用按键）：

| 命令 | 功能 |
| --- | --- |
| 开始 / 暂停 / 继续朗读 | 空闲时开始朗读当前页正文；朗读中暂停或继续 |
| 朗读上一段 | 跳到当前正文的上一段重新开始朗读 |
| 朗读下一段 | 跳到当前正文的下一段重新开始朗读 |

## 仓库结构

```
firefox/
  manifest.json    # WebExtension 清单（MV2）+ commands 快捷键声明
  background.js    # 正文/段落流水线、导航、重试超时、MiMo API 直连、三种模型请求构造
  content.js       # 正文提取、段落高亮、浮标、控制面板、Web Audio 播放队列
  content.css      # 浮标、面板、高亮与深色样式
  popup.html       # 设置面板（含音量滑块、主题变量）
  popup.js         # 设置读写、音量实时调节、版本号读取、试听与参考音频管理
  voiceclone.html  # 音色复刻参考音频选择页（新标签页打开，避免弹窗被文件选择框关闭）
  voiceclone.js    # 参考音频校验、写入 storage、自动关闭
  icons/           # 图标
test/
  selftest.cjs       # 纯函数/流式解析/错误分类自检
  content-sim.cjs    # content.js 播放状态机模拟测试（Node DOM/AudioContext 桩）
  background-sim.cjs # background.js 段落流水线/导航/重试/快捷键/试听消息集成测试
  extract-sim.cjs    # 正文提取回归（pre 型长正文 + 页面噪音 <p>、段落高亮）
  popup-sim.cjs      # popup.js 表单联动（新字段、试听、参考音频状态/清除、保存）
  voiceclone-sim.cjs # 参考音频选择页（格式/大小校验、保存、自动关闭、清除）
.github/workflows/
  regression.yml   # GitHub Actions：语法检查 + 自检
```

## 测试

无需安装依赖，Node 18+：

```bash
node test/selftest.cjs
node test/content-sim.cjs
node test/background-sim.cjs
node test/extract-sim.cjs
node test/popup-sim.cjs
node test/voiceclone-sim.cjs
```

## 安全说明

- API Key 仅存储于浏览器 `storage.local`，只在直连请求时作为 `api-key` 头发送，源码不含任何内置密钥
- 若登录 Firefox 账号同步，请注意 `ttsSettings` 存储键可能被同步

## 许可

上游项目为 MIT。本改造沿用 MIT。

## 致谢

- [IA20201/tts-browser-extension](https://github.com/IA20201/tts-browser-extension)
- [samuelhou/mimo-reader](https://github.com/samuelhou/mimo-reader)（正文提取、高亮跟随、段落导航、悬浮控制、超时与重试策略等设计参考）
- [小米 MiMo 语音合成文档](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/audio/speech-synthesis-v2.5)
