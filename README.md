# MiMo TTS Reader (Firefox 扩展)

基于 [IA20201/tts-browser-extension](https://github.com/IA20201/tts-browser-extension) 改造的 Firefox 网页朗读扩展，**原生直连小米 MiMo V2.5 TTS 官方 API**，无需自建后端。选中网页文字右键即可朗读，支持三种合成模式、流式低延迟、Web Audio 无缝连播和迷你播放控制面板。

## 功能特性

- **MiMo 官方 API 直连**：填 API 地址 + Key 即用，无需本地 Python 服务
- **三种合成模型**（官方文档全功能）：
  - `mimo-v2.5-tts` — 预置音色（冰糖 / 茉莉 / 苏打 / 白桦 / Mia / Chloe / Milo / Dean）
  - `mimo-v2.5-tts-voicedesign` — 用自然语言文本描述设计音色
  - `mimo-v2.5-tts-voiceclone` — 上传参考音频复刻音色（本地文件转 data URI，或填音频 URL）
- **风格与导演指令**：开头风格标签（如 `(唱歌)` / `(东北话)` / `(温柔 开心)`），以及自然语言 / 三段式导演指令
- **智能润色**：voicedesign 模式支持 `optimize_text_preview`
- **流式请求**：pcm16 SSE，首包更快，长文更跟手
- **长文流水线**：按句自动切 ≤300 字段落，逐段请求、边播边预取，首段完成即出声
- **Web Audio 无缝连播**：不受后台标签节流，段落时间轴首尾衔接
- **控制面板**：上一段 / 暂停·继续 / 下一段 / 停止、进度条 + 剩余时间、音量调节
- **段落高亮跟随**：自动提取网页正文，朗读时高亮当前段落并平滑滚动定位（参考 [mimo-reader](https://github.com/samuelhou/mimo-reader) 的启发式正文提取思路，自实现）
- **从选中处起读并续读后文**：选中正文中任意位置起读，自动定位到所在段落，之后继续朗读后续内容
- **上一段 / 下一段跳转**：按段落边界重新定位起读点
- **键盘快捷键**（可在 `about:addons` 快捷键设置里改）：Alt+Shift+R 朗读本页 / Alt+Shift+P 暂停继续 / Alt+Shift+N 下一段 / 上一段可自定义
- **优雅降级**：单段失败自动重试，最终失败跳过而非中断整篇
- 兼容保留原有 **AstraTTS / MOSS / 本地 tts-platform** 引擎

## 安装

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
4. 保存设置 → 网页选中文字 → 右键「🔊 朗读选中」

## 仓库结构

```
firefox/
  manifest.json    # WebExtension 清单（MV2）
  background.js    # 合成流水线、MiMo API 直连、三种模型请求构造
  content.js       # 页面浮标、Web Audio 播放队列、控制面板
  content.css      # 浮标与面板样式
  popup.html       # 设置面板
  popup.js         # 设置读写与交互
  icons/           # 图标
```

## 安全说明

- API Key 仅存储于浏览器 `storage.local`，只在直连请求时作为 `api-key` 头发送，源码不含任何内置密钥
- 若登录 Firefox 账号同步，请注意 `ttsSettings` 存储键可能被同步

## 许可

上游项目为 MIT。本改造沿用 MIT。

## 致谢

- [IA20201/tts-browser-extension](https://github.com/IA20201/tts-browser-extension)
- [小米 MiMo 语音合成文档](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/audio/speech-synthesis-v2.5)
