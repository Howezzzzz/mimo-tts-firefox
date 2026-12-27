# 扩展吸收 MiMoTTSReader 五项功能：方案与实施计划

**目标：** 在现有 Firefox 扩展里补上语速档位、结构化风格控制、音色设计默认描述/导演模板、弹窗试听、音色样本管理与清除。

**架构：** 沿用现有 `popup.html/js` 表单 + `browser.storage.local` 的 `ttsSettings` + `background.js` 请求构造。结构化风格在后台统一合成 `(唱歌 方言 风格)` 前缀；语速/导演/说话风格统一并入 `user` 消息；试听由 popup 把当前未保存表单配置发给后台合成 WAV，再在弹窗 `<audio>` 播放。

**约束：** Manifest V2 / Firefox 142+；不改数据收集声明；不引入依赖；API Key 只存本地；沿用现有超时与重试；测试用零依赖 Node 脚本。

## 决策

1. **语速**：`ttsSettings.mimo.speed` 默认 `5`（正常，不附加任何指令，保持旧行为）。其它档位映射为中文自然语言指令追加到 `user` 消息：`1 很慢`、`3 偏慢`、`5 正常`、`7 偏快`、`9 很快`。UI 用 5 档下拉。
2. **结构化风格**：新增 `singingMode: boolean`、`dialect: string`；与现有自由文本 `styleTag` 合并为一个前缀 `(唱歌 东北话 温柔 开心)` 放在首段 assistant 文本最前。唱歌仅 `mimo-v2.5-tts` 支持；非预置模型勾选唱歌时后台直接返回明确错误，popup 切模型时自动取消勾选。保留原有 `styleTag` 字段以兼容旧配置与高级输入。
3. **音色设计**：`voiceDesc` 留空时使用默认描述 `自然、清晰、温柔的标准普通话女声`；弹窗加「导演模板」按钮，一键填入 `角色/场景/指导/语速与顿挫/气息与实声/咬字与情绪` 模板。
4. **试听**：新增后台消息 `synthesizeTest`，接收 `text` + 当前 `mimo` 表单配置；仅直连模式支持；文本先按当前结构化风格加前缀，再走现有 `synthesizeMiMoDirect`（包含优化润色、复刻样本、流式开关等）。popup 在直接连接区域展示试听输入、按钮、状态与 `<audio>`。
5. **音色样本管理**：popup 加载时解析已保存的 data URI（MIME + 估算大小）并显示；文件选择遇到无效/超限时保留旧样本并提示；新增「清除参考音频」按钮，同时清空本地样本、URL 与文件输入；保存逻辑改为直接写 `URL || 本地样本`，不再用旧值兜底。

## 文件改动

- `firefox/background.js`：`buildStylePrefix`、`speedInstruction`、`mergeDirectorAndSpeed`、默认音色描述、`applyStyleTag` 使用合并前缀、`synthesizeMiMoDirect` 接入语速/默认描述/唱歌校验、`synthesizeTest` 消息处理。默认设置补 `speed/dialect/singingMode`。
- `firefox/popup.html`：语速下拉、方言下拉、唱歌勾选（预置音色区）、导演模板按钮、试听区域、参考音频清除按钮与说明。
- `firefox/popup.js`：读写新字段、模型切换取消唱歌、默认音色描述占位、导演模板、参考样本状态/清除、试听调用与播放、`buildDirectMimoConfig` 共用保存与试听配置。
- `firefox/popup.css` 无独立文件，样式写在 `popup.html`；补 `#test-audio` 等简单布局。
- `README.md`、`CHANGELOG.md`（未发布条目）。
- 测试：`test/selftest.cjs`（前缀/语速/默认描述/各模型 payload）、`test/background-sim.cjs`（结构化风格流水线、试听消息）、`test/content-sim.cjs` 保持通过；`node --check` + `web-ext lint`。

## 任务

- [x] **T1 后台请求构造**：实现 `speedInstruction(speed)`、`mergeDirectorAndSpeed(director, speed)`、`buildStylePrefix(cfg, model)`；默认 `DEFAULT_VOICE_DESC`；改造 `synthesizeMiMoDirect` 三种模型 `messages/audio` 构造；`applyStyleTag` 使用 `buildStylePrefix`；DEFAULTS.mimo 加 `speed:5, dialect:'', singingMode:false`。
- [x] **T2 试听消息**：实现 `synthesizeTest(msg)` 与 onMessage 分支，返回 `{ok, audioBase64, format}` / `{ok:false, error}`；校验直连、文本、唱歌模型限制；加风格前缀。
- [x] **T3 popup 表单与试听**：新增控件与样式；`buildDirectMimoConfig()` 共用保存与试听；加载/保存新字段；模型切换清唱歌；导演模板；参考样本状态、清除按钮、失效文件保留旧样本；试听按钮状态与音频播放。
- [x] **T4 测试**：selftest 增加前缀组合/唱歌错误/语速映射/默认音色描述/三模型 user 消息与 audio 参数；background-sim 增加结构化风格流水线与 `synthesizeTest`；新增 popup-sim；更新受影响的既有断言。
- [x] **T5 文档与验证**：更新 README/CHANGELOG 未发布条目；跑全部测试、语法检查与 `web-ext lint`；检查 `git diff` 不包含密钥。

## Review Focus

- 旧配置（无 `speed/dialect/singingMode`）行为不变：默认不附加语速指令、不改变前缀。
- `voiceDesc` 留空时 voicedesign 仍能合成，且 `optimize_text_preview` 仍在 `audio` 内。
- 唱歌模式只在预置模型生效；非法组合报错且不发起 fetch。
- 参考音频清除后保存确实清空（不会回退到旧的 data URI）；无效文件不会覆盖旧样本。
- 试听使用当前未保存的表单值（API Key/模型/音色/风格/复刻样本）且不写入 `ttsSettings`。

## 验证命令

```bash
node --check firefox/background.js && node --check firefox/content.js && node --check firefox/popup.js
node test/selftest.cjs && node test/content-sim.cjs && node test/background-sim.cjs && node test/extract-sim.cjs
npx --yes web-ext@latest lint -s firefox
```
