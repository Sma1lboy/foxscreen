# 剪辑能力对齐:foxscreen × palmier-pro(2026-07)

对标 [palmier-pro](https://github.com/palmier-io/palmier-pro)(YC S24,Swift 原生「video editor built for AI」)
的 agent 工具面(~40 工具,`Sources/PalmierPro/Agent/Tools/`),盘点 foxscreen 现有 CLI/ops 能力的差距。
MCP/live 协作**不在本轮范围**——我们只保证 CLI 提供能力,重点是剪辑能力本身。

## 我们已有(且部分领先)

| 能力 | foxscreen | palmier | 备注 |
|---|---|---|---|
| 转写 | `transcribe`(whisper 端上,词级) | get_transcript(本地/云,说话人分离) | 我们缺说话人分离、segments 粒度 |
| 转写→初剪 | `firstcut`/`ai` + `--timeline` 烘成 clip 项目 | 无一键 firstcut(只有 remove_words) | **我们的差异化主场** |
| clip 基础 ops | add/split/trim/move/delete/rippleDelete(整 clip)/duplicate | add/insert/move/remove/split | 语义相近 |
| 变换/合成 | setClip posX/posY/scale/rot/opacity/blendMode | transform(0-1 归一)+ blend | 他们多 crop、flip |
| 调色 | exposure/contrast/saturation/temperature | +tint/highlights/shadows/blacks/whites/色轮/曲线/hue 曲线/LUT(~40 参数) | 我们是子集 |
| 轨道 | add/remove/mute/solo/lock | reorder/mute/hidden/syncLock | 各有:我们有 solo,他们有 syncLock |
| 转场 | crossfade(重叠区) | (未见独立转场工具) | 我们有 |
| 批处理 | ops 批原子 + fail-fast | 每工具一次调用 + undo 工具 | 文件式 CLI 用 `--out` 天然可回退 |

## 差距(按对我们价值排序)

### 第一梯队 — 转写驱动编辑闭环(我们的主场,必补)

1. **`edit remove-words` / `edit remove-silence`**:对**已有 timeline 项目**继续删词/删静音
   (现在 keep/cut 只能在 firstcut 一次性发生;palmier 的 remove_words 支持按索引/按词面匹配
   "um/uh",`cutAggressiveness` tight/balanced/loose 控制留白)。
2. **范围级 ripple**:`rippleDeleteRange {trackIndex, ranges:[[a,b],…]}` —— 跨 clip 按时间段删并合拢,
   是 remove-words/remove-silence 的底层原语(我们只有整-clip ripple)。
3. **词→timeline 映射**:transcript 词索引 ↔ clip 帧位置的稳定映射
   (palmier 公式:`frame = clip.start + (wordSec×fps − trimStart)/speed`),这是 2→1 的桥。
4. **clip 级 speed**:TimelineClip 无速度字段(segment 引擎有 setSpeed,fromFlat 只能打 warning)。
   变速要贯穿 clip 模型 + 预览 + 导出。

### 第二梯队 — NLE 核心补洞

5. **insertClips(splice 语义)**:在某点插入并把右侧顺移(我们 addClip 不 ripple)。
6. **crop + flip**:transform 缺这两项;也是 layout 的前置。
7. **文本 / 字幕 clip**:clip 时间线只有音视频;palmier 的 add_texts/add_captions(字幕按
   captionGroup 折叠、karaoke 逐词高亮)是成片刚需。openscreen 有 caption 渲染可复用。
8. **apply_layout 布局宏**:PIP/并排/网格 = transform+crop 之上的模板(9 种 preset,
   fill/fit + anchor 控裁切),做完 6 之后是纯宏。

### 第三梯队 — 打磨/高级

9. keyframes(palmier:volume/opacity/rotation/position/scale/crop 六属性,linear/hold/smooth)。
10. 调色扩展(色轮/曲线/LUT)+ `inspect_color`(直方图/分区 RGB/偏色量化——agent 不用「看」也能校色)。
11. 特效:blur/sharpen/grain/vignette/glow/clarity/chroma-key(固定渲染顺序)。
12. detect_beats(音乐卡点)/ sync_clips(多机位对齐)/ denoise。
13. **CLI export**(我们导出只在 GUI;palmier 还能出 FCPXML/XMEML 给 Resolve/Premiere)。
14. `edit inspect --json` 瘦身:默认值省略、track gaps 显式、窗口化查询、mutation delta
    (palmier 的 token 经济学,agent 回合数直接受益)。

## 值得抄的设计细节

- **有损处显式 warning 而非静默丢**(我们 fromFlat 已同款)。
- 工具描述里写清**坐标系**(timeline 帧 vs 源秒)、**半开区间 [start,end)**、id 从哪来。
- remove_words 的 `matches`(词面匹配,大小写/标点无关)+ `words`(索引/区间)双模式。
- 布局/校色这类「组合操作」做成**宏工具**,不让 agent 手算 transform。
- agent 指令:先 remove_silence 再 remove_words(先紧节奏);改完读 delta 不全量重读。

## 落地状态(2026-07-09 本轮完成)

三个梯队已全部落地,除两项**明确立项后置**:

- ✅ 第一梯队:rippleDeleteRanges / sourceMap 词映射 / remove-silence + remove-words / clip speed
- ✅ 第二梯队:insertClip / crop+flip / 文本字幕 clip + add-captions / applyLayout 10 模板 + **导出跨轨合成**(FramePump lockstep)
- ✅ **image 静帧 clip**(`kind:"image"` + `addImage` op):背景不再是全局 wallpaper,而是底轨一张铺满的静图,
  footage 在其上合成——纯 NLE 模型。是「画面」(参与 sequencing/合成/transform/crop/校色/特效),无音频、
  无源时间线(`[inSec,outSec)` = 显示时长)。GUI 拖图入轨即成 image clip、满屏底图显示为预览 backdrop;
  导出逐帧画(缓存 ImageBitmap,drawClipLayer 已收 ImageBitmap)。**预览暂不能"播放穿过"纯图片段**
  (停/拖可看、导出正常);CLI 代理 render / FCPXML 暂不出图(打 warning,GUI 导出才合成)。
- ✅ 第三梯队:keyframes 六属性(linear/hold/smooth)/ inspect-color 量化读色 / 特效子集(blur/vignette/grain)/
  edit sync 多机位音频对齐 / CLI 出片(render 代理 mp4 + export-fcpxml)
- ✅ **speed-ramps(变速斜坡 / 定格 / 倒放)**:R0 speed 夹取放宽 `0.25–4 → 0.1–10`(render `atempoChain`
  把速度分解成 ffmpeg 安全的 [0.5,2] 链)。R1 `freezeFrame` op(纯宏:split + 插入 image 定格帧,同轨顺移;
  CLI `edit freeze-frame` 先 ffmpeg 抽帧到 assets/,speed/trim/reverse-aware)。R2 `rampSpeed` op(纯
  `rampClipSpeed`:N 段定速分区源窗、首段继承 id,按净 delta 顺移下游;CLI `edit ramp --points`/`--preset
  ramp-to-slow|ramp-from-slow`)。R3 `reversed?` 布尔(单点镜像 `clipSourceTimeAt`,split/trim/insert/ripple/
  导出/inspect-color 全继承;`gainAt` 倒放静音;FCPXML 发递减 timeMap;导出 FramePump 缓冲反序出帧;
  CLI `edit reverse [--off]`)。freeze/ramp 对链接组按同 delta 扇出下游(锁轨伙伴拒绝整批)。
  **R4(逐点 timeMap 平滑曲线)= 门开着但不做**:FCP 几十年都是分段定速;真需要平滑再单独立项
  (`timeMap?: Array<{timelineSec, sourceSec}>` 二分+lerp,与 speed/reversed 快路互斥)。R2 留下的是普通
  clip,R4 可无迁移采纳。
- ⏸ **后置专项 1 — 像素级视觉管线**:完整调色(色轮/曲线/hue 曲线/LUT)、glow/锐化/绿幕抠像都需要逐像素/卷积
  处理,canvas filter 架构到顶;正确做法是导出与预览共用一条 WebGL(或 WebGPU)shader 管线,单独立项。
- ⏸ **后置专项 2 — detect-beats 卡点**:需要真节拍检测(onset/spectral flux);PCM 提取管线已就绪
  (sync 在用),算法或引入依赖(如 aubio wasm)单独评估。

## 建议落地顺序

**第一轮(转写驱动闭环)**:`rippleDeleteRange` op(core+单测)→ 词→timeline 映射
→ `edit remove-silence` / `edit remove-words`(CLI,吃 transcript.json)→ clip speed 字段贯穿。
做完后 agent 能对任意 timeline 项目反复做 Descript 式编辑,而不是一次性 firstcut。

第二轮:insert/crop/flip/文本字幕 clip → layout 宏。第三轮按需。
