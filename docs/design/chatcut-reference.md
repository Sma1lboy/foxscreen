# ChatCut 借鉴参考(editor-v4 输入)

来源:https://chatcut.io/(截图存 `ref-chatcut/`,2026-07-12 抓取)+ 用户提供的 app 截图
(`00-app-editor-chat.png`)。ChatCut = "AI video editing assistant":chat 驱动的剪辑 agent +
标准 NLE 时间线 + 生成式素材,和 foxscreen「agent 与人用同一套引擎」的定位几乎重合——
**它的差异化(headless agent 链路)我们已建完,它领先的是壳**。

## 截图索引

| 文件 | 内容 | 对 foxscreen 的价值 |
|---|---|---|
| `00-app-editor-chat.png` | 完整 app:左 chat + 右上素材库/预览 + 下时间线 | v4 总布局蓝本 |
| `01-hero-demo.png` / `01b-hero-editor-ui.png` | 官网 hero 内嵌的 demo 编辑器(chat 泡泡、action bullets、内联缩略图、"Open in editor"橙按钮、双 MG 轨) | chat dock 的信息结构 |
| `02-agent-editing.png` | "Edit Like an Expert Editor" 多机位轨道选段图 | 营销叙事(非 UI) |
| `03-motion-graphics.png` | Motion graphics 预设卡片库(Quote Card/Lower Third…) | 素材库 tab 的预设卡 UI |
| `04-text-based-editing.png` | **Transcript 卡:填充词红 pill 高亮 + 卡内 prompt 输入 + "54 words · 0:43" footer** | GUI 转写面板的直接蓝本 |
| `05-captions-styles.png` | 字幕样式轮播(Plain/TikTok Pop/Submagic…) | textAnimation preset 画廊 |
| `06-music.png` | AI 音乐生成卡(风格/BPM) | 远期(引擎零耦合,同生成式素材路线) |

## 能力映射(他们展示的 ≈ 我们已有的)

| ChatCut 展示 | foxscreen 现状 |
|---|---|
| "Removed 12 fillers · 3 repeated takes" | `edit remove-words` / `remove-silence`(CLI 每 op delta 行天生就是这格式) |
| "Found 4 highlights" | `edit highlights`(wave-3) |
| "Cut sequence · 7 cuts · 20s" | `rippleDeleteRanges` 原子批 + duration before/after |
| Transcript 填充词高亮点删 | 转写链 headless 全有;**GUI 面板缺** |
| 字幕 20+ styles | `textAnimation` 9 preset + out 槽;**样式画廊 UI 缺** |
| Motion Graphics from a sentence | 生成式素材 origin 机制(外部渲染 + add-media 指纹);**预设卡 UI 缺** |
| MG/V1/A1 彩色轨 + clip 缩略图/波形 | 轨道/kind 全有;**时间线 clip 内嵌缩略图/波形缺**(现为石墨块) |
| "Open in editor →" agent→GUI 交接 | `--out` 项目文件 GUI 直接 Load(已通) |
| ChatGPT/Codex plugin 入口 | Claude Code + video-edit skill(同构,我们的 agent 面更宽) |

## 抄改规则(布局抄,皮肤不抄)

1. **色彩**:他们中性浅灰 + 玫红 MG clip + 绿音频。我们保持 v3 语义:terracotta 只做
   交互/选中/主按钮(他们的橙色 "Open in editor" 恰好印证);MG/文本 clip = `--textclip` 紫;
   音频波形 = `--audio` 金;video clip 维持石墨 + 缩略图。
2. **布局**:左 chat dock(~360px,全高)+ 右侧上分栏(tabs 面板 | 预览)+ 时间线 + 28px 状态栏。
   v3 的 inspector 收进右侧 tabs(属性/颜色/音频跟随选中 clip 弹出),媒体库降为 tabs 之一。
3. **chat dock 内容直接吃 CLI 输出**:action bullets = `edit apply` 的 per-op delta note;
   "Worked for Xm" = 会话时长;内联缩略图 = `edit frame --at`。不新造格式。
4. **Transcript 面板**(04 蓝本):词级 pill,填充词红、已剪词划线灰、高光区 terracotta 下划线;
   卡内输入框直接发 agent;footer 词数/时长 mono。
5. **输入框细节**:`@` 引用媒体库素材;effort/模型选择器放输入框左下(他们 "5.5 Extra High")。
6. **字幕样式画廊**(05 蓝本):preset 卡 = 真帧上渲染当前 preset 的静态示意,横向轮播。

## 实施切片建议(v4,按依赖排)

- **S1 chat dock**:xterm/portable-pty 跑 Claude Code(已有分支先例)或轻 chat UI 直调 CLI;
  bullets 解析 delta 行;"打开成品" = loadProjectFileFromPath。
- **S2 transcript 面板**:transcribe 产物 + sourceMap 反查(词 → 现存/已剪),点删 = remove-words --indices。
- **S3 时间线 clip 视觉**:video clip 缩略图条(ffmpeg 抽帧缓存)+ audio clip 波形(mediaLibrary peaks 复用)。
- **S4 caption 样式画廊 + MG 预设卡**:textAnimation preset 选择器;生成式素材卡接 media-status。

设计真相源:`editor-v4-mockup.html`(token 延续 v3)。
