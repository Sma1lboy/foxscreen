# foxscreen — Tauri/TS AI 视频剪辑器

## 这是什么

foxscreen(codefox 家族)是一个 AI 视频剪辑器,跑在 **Tauri**(Rust 壳 + 系统 WebView)上。
**基础能力(一体,不分内核/壳)**:导入任意视频(将来也能从录制开始)→ 端上 Whisper 转写 →
keep/cut 初剪(启发式去口头禅 / 自带 key LLM)→ 标准 NLE 多轨时间线精修(Pixi 真预览)→ 导出。
整条链同时有 GUI 和 headless CLI 两个入口,agent 与人用同一套引擎。

血统(只作归属,不再作架构叙事):fork 自 openscreen(MIT,保留 `LICENSE`/`ATTRIBUTION.md`);
转写驱动剪辑的算法源自原生 Swift 原型,完整保留在 **`ref/cutti-swift/`**(纯参考 / 测试 oracle)。
包名 `@foxscreen/cutti-core`、`src/lib/cutti` 等为历史命名,新代码/文档一律称 foxscreen。

## 目录(bun workspaces monorepo)

```
/Users/jacksonc/i/foxscreen/    ← 仓库根(workspace 编排;依赖 hoist 在根)
├── packages/
│   ├── cutti-core/             @foxscreen/cutti-core —— 可移植引擎(browser+node 都安全)
│   │     src/engine/           model + AIActionExecutor + persistence(纯,Web Crypto)
│   │     src/timeline/         NLE clip 时间线单一真相源:clipModel/trackModel/transitionModel
│   │     │                     + ops.ts(原子 TimelineOp 执行器)——子路径导出 ./timeline(根 index 会撞名)
│   │     src/llm.ts            自带 key 的 OpenAI 兼容 keep/cut
│   │     src/pipeline.ts       转写→keep/cut→编辑后 flat Project(无渲染类型)
│   │     src/transcribe.ts     纯转写算法 runTranscription(desktop worker 与 CLI 共用)
│   │     src/captionSegment.ts CaptionSegment 单一真相源
│   ├── cli/                    @foxscreen/cli —— 剪辑 agent 的软件 API(headless,命令名 foxscreen,见下)
│   │     src/cli.ts            transcribe / init / inspect / apply / firstcut / ai / edit(inspect|apply|ops|add-media|remove-media)
│   │     src/edit.ts           edit 子命令:直接操作 desktop .foxscreen 项目
│   │     src/transcribe.ts     transcribe 子命令:ffmpeg+Whisper(node)→ transcript.json
│   │     fixtures/             sample-transcript.json
│   └── desktop/                @foxscreen/desktop —— Tauri app(GUI 编辑器)
│         src/                  renderer(React/TS)+ src/lib/cutti(desktop 桥,接 core)
│         src-tauri/            Tauri main/lib/conf/capabilities(Rust 壳)
├── examples/                   sample segment project.json
├── scripts/selftest.mjs        自测 harness(10 步)
├── docs/                       计划 / 决策记录(含 tauri-migration.md)
└── ref/cutti-swift/            原生 Swift 原型(纯参考)
```

## 架构

引擎是共享包,"导入视频 → 转写 → 真 keep/cut → 真预览里剪"链路打通。三个包的分工:

1. **packages/cutti-core**(`@foxscreen/cutti-core`,历史包名):纯引擎,**无渲染类型、browser+node 安全**。
   desktop 渲染层(Web Crypto)和 cli(node)从这**一份**源跑同一套逻辑——消灭了原 daemon 的重复副本。
   - `pipeline.ts` = 转写→`runFirstCut`/`runFirstCutAI`→编辑后 flat Project(启发式去口头禅 / LLM 决策器 / 真 `applyActionBatch`)
2. **packages/cli**(`@foxscreen/cli`):headless harness + **剪辑 agent 的软件 API**。
   `firstcut <transcript.json>` = 转写→真 keep/cut→`project.foxscreen` + 剪除摘要;`inspect` 验证产物。
   **端到端链(视频进→时间线出,全 headless)**:`transcribe <media>` = ffmpeg 抽 mono16k → 与 desktop
   captioning worker 同一份 core `runTranscription`(Transformers.js node 后端跑 whisper-tiny,首跑下模型后离线)
   → transcript.json;`firstcut/ai --timeline <video>` = keep/cut 结果经 core `timeline/fromFlat.ts`
   (`timelineFromFlat`,有单测)烘成 **desktop editor 项目**(每句留存 = track 0 一个 clip 首尾相接、
   源窗口保留、视频注册进媒体库;speedRate≠1 等有损处打 warning)——GUI 可直接 Load,`edit` ops 可继续精修。
   已实测:`say` 合成语音 → transcribe(21 词级 segments)→ firstcut 剪 14 留 7 → edit inspect 验证。
   **`edit inspect/apply/ops`** = NLE 链路:对 **desktop GUI 保存的项目文件** 做原子 TimelineOp 批
   (split/trim/move/删/ripple/复制/**insertClip** 插入顺移/setClip 变换·校色·音频·**变速**·**crop/flip**/
   轨道/转场/**rippleDeleteRanges** 范围级删除合拢),
   批 = 原子 + fail-fast(报错带合法 id 列表),只碰 `timelineClips/tracks/transitions` 三键,
   其余(editor regions/mediaLibrary)原样 round-trip,GUI 可直接重开。
   **AI-friendly 约定**:TIMELINE 秒(绝对输出时间)vs SOURCE 秒(clip 媒体内,`source = inSec+(t−startSec)×speed`),
   区间一律半开 `[start,end)`;`edit ops` 开头就写坐标系;`inspect --json` 省略默认值字段 + 每轨列 `gaps`;
   `apply` 每 op 打一行 delta + 时长前后。
   **pro NLE wave-1(全部纯 core ops.ts + 单测,零渲染耦合除转场导出)**:
   ① **audio-ducking** `edit duck --music-track`(voice 轨 silencedetect 反相 → 每 music clip 写 volume keyframe
   包络,GUI 导出混音生效、CLI 代理顶轨打 warning)+ `edit inspect-audio`(ebur128/volumedetect 读 LUFS/峰值 + 归一化建议,
   inspect-color 的音频孪生);clip volume 上限放宽到 [0,4]（+12dB headroom)。
   ② **gap/track 管理** `closeGaps`(单轨或全未锁轨,fromSec/toSec 开窗,幂等)/`insertGap`(单轨插空隙,骑跨 clip 不动)/
   `reorderTracks {order}`(排列轨道,clip trackIndex 自动 remap,flags+customName 随轨)/`renameTrack`(customName 覆盖,过 reindex 不丢)。
   ③ **markers** 第四类项目键 `markers[]`(点/区间,TIMELINE 秒,kind comment|chapter|todo|beat)= 跨会话持久记忆 +
   章节源;`addMarker/setMarker/removeMarker` + `edit add-markers`;**只随全局时间编辑移动**(全局 rippleDeleteRanges 移/丢、
   all-tracks insertClip 右移;轨级 ripple 与 move/trim/split 不动);`edit export-chapters --format youtube|ffmpeg`。
   ④ **trim-suite** `trimClip {ripple:true}`(顺移下游,两端都迁右缘)+ `slipClip {clipId,bySec}`(滑源窗,槽位/时长不变)+
   `inspect --json` 的 `handles {headSec,tailSec}`(源余量,规划 extend/slip);roll/slide 是文档化的原子 batch 配方(不加 op)。
   ⑤ **transition-types** `Transition.kind`(crossfade/dip-to-black/wipe-left|right/slide-left|right)+ 可选 `durationSec`
   (锚在 overlap 中心裁窄,过宽 clamp+warn)+ `setTransition`;导出 `sequenceExporter` 按 kind 混合(wipe 硬边/slide 位移/dip 黑场),
   预览仍 export-only(时间线只标区间)。默认值(crossfade/未设 durationSec)存储与 inspect 皆省略,老项目 byte 不变。
   **pro NLE wave-2(同一 recipe:纯 core + 单测 + 对抗验证)**:
   ① **beat-detect** core `timeline/beats.ts` 纯 JS DSP(spectral flux onset + 自相关 BPM + downbeat 相位,零依赖)
   → `edit detect-beats <media>` 出 beats.json sidecar(SOURCE 秒,类比 transcript.json);`remove-silence/remove-words`
   加 `--snap-beats <beats.json> [--snap-tol 0.12]` 把剪点吸到节拍(snap 在源时间、映射前做)。无 op、无模型变更。
   ② **av-linking** `TimelineClip.linkGroupId`(组 id 分布在 clip 上,组是派生的)+ `linkClips/unlinkClips` op;
   move/delete/rippleDelete/trim 对整组扇出(同 delta,J-cut 偏移保留;锁轨伙伴 = 拒绝整批;`linked:false` 逃逸);
   所有删除路径(deleteClip/rippleDeleteClip/rippleDeleteRanges/removeTrack)自动解散 1 人组。CLI `edit link/unlink`。
   ③ **text-animations** `clip.textAnimation`(入场 fadeIn/popIn/slideUp + 卡拉 OK wordReveal/wordPop/wordCycle/
   highlightPop/highlightBlock)+ `wordTimings`(clip 相对秒);`add-captions --animate <preset> [--highlight #hex]`
   一键卡拉 OK 字幕(源词时间自动映射);导出逐词绘制,预览 export-only。**不变量**:任何移动 clip 左源边的编辑
   (split 右半/start-trim/range-cut 幸存段)在纯层丢 wordTimings(ops 层额外 ⚠);typewriter/exit 已在 wave-3 落地(见下)。
   ④ **ops-fuzz** `ops.fuzz.test.ts`(fast-check,固定 seed 400 runs 进 gate,FUZZ_RUNS=N 环境变量做长狩猎)
   数据驱动生成器覆盖全 op 面 + 8 不变量属性(原子性/id 唯一/无重叠/组≥2 人/marker 有限非负);
   `timeline/validateProjectFile.ts` 纯校验器(精确 path+message)统一 loadEditorProject 的门 + `edit validate [--strict]`。
   fuzzer 实战战果:挖出并修掉 setClip{speed} 可压穿 MIN_CLIP_LENGTH、addTransition 默认 id 用 Date.now() 破坏
   executor 确定性(改走批 makeId)、removeTrack 孤儿化 link 组三个真 bug。
   **pro NLE wave-3**:
   ① **auto-shorts**(Opus-Clip 对标,**零新 op、零新 clip 字段**)core `highlights.ts`(在包根,挨着 `llm.ts`)
   = 纯 `buildHighlightMessages`/`parseHighlights`(容错 JSON + 服务端 SNAP:模型秒吸到 segment 边界、start-0.15/end+0.25
   夹紧、丢过短/过长、丢 >50% IoU 重叠留高分、按分降序取 count)/`findHighlights`(注入 fetchImpl,同 aiKeepCut)+
   `reframePatch`(16:9→9:16 静态锚定裁切,anchorX/Y 偏置,超 2× clamp+警告)。`edit highlights <transcript>` 打分动词
   → 排名候选(**SOURCE 秒,分数只排序不是真相**);`--make <n>` 把候选烘成 9:16 短片 = timelineFromFlat(raw)或
   补集 rippleDeleteRanges(--project)+ reframe setClip,盖 `canvas` hint,大声 warn(无字幕/静态裁切/canvas 未被导出消费)。
   env 同 `ai`;`EditorProjectFile.canvas?` 是 round-trip 的 hint(本波导出不读),`groupCaptionSegments` 从 add-captions 提出复用。
   ② **text-anim-wave3** 补齐 wave-2 推迟项:`typewriter` 逐字入场(纯 `typewriterVisibleChars`,无需 wordTimings,
   导出画每行已显前缀、pill 全尺寸)+ 出场槽 `textAnimation.out`(fadeOut/popOut/slideDown,`clipExitState` 镜像入场、
   `clipBlockState` 入场×出场合成,窗口各夹到时长一半不过中点);`add-captions --animate typewriter [--exit fadeOut]`。
   text clip 在屏生命期 = 裸 `outSec−inSec`(与 activeTextClips 一致,speed 不折算)。
   ③ **speed-ramps** 变速 clamp 放宽 **0.1–10×**(atempoChain 链式分解到 ffmpeg 安全 [0.5,2])+ `freezeFrame` op
   (纯 op 收 imagePath;CLI `edit freeze-frame` 先 ffmpeg 抽帧再 apply,split+插 image clip+单轨顺移,marker 不动)+
   `rampSpeed` op(`rampClipSpeed` 纯函数:SOURCE 秒分段点 → N 段首尾相接、首段继承 id、净 delta 顺移下游,
   fuzzer 抓过段长压穿 MIN_CLIP_LENGTH 已修;CLI `edit ramp --points "src:speed,…"|--preset ramp-to-slow`)+
   `reversed` 倒放布尔(`clipSourceTimeAt` 镜像一行贯穿 split/trim/导出/inspect-color;split 倒放分支左半带后段源窗;
   音频静音 gainAt=0;FCPXML 递减 timeMap + start=首显帧,附核对 warning;预览不能倒播,CLI render 打 warning)。
   link 组:freeze/ramp 的顺移镜像 trimClip ripple 对伙伴扇出。
   ④ **compound-clips** 嵌套时间线:`kind:"sequence"` 载体 clip(`sequenceId` 指向项目级 `sequences` map,
   子时间线 = 同一 3 键 triple,**无 markers**,子 clip 数组持久化仍叫 `timelineClips`)+ `addSequence` op
   (applyTimelineOps 可选 `ctx.seqs` 只读上下文:存在/非空/findCycle/outSec clamp/carrier 禁 speed)+
   CLI `edit nest/explode/sequences/add-sequence` + `--sequence <id>` 作用域 inspect/apply(同一套 op 编辑子时间线,
   marker op 被明确拒绝);validateProjectFile 校验 sequences map(复用 clip 检查、子重复 id、cycle=error、
   depth>8 warning);FCPXML 原生 `<media><sequence>`+`<ref-clip>`(同子去重;二级嵌套载体不带,warning 指路 explode);
   导出/预览/代理渲染 = 载体黑场 + warning(诚实边界,先 `edit explode` 再出片)。
   **文本/字幕 clip**:`kind:"text"` 的 clip 是画在画面之上的 overlay(不参与视频排序/音频,无需跨轨
   合成)——`addText` op 放置、`setClip {text,textStyle}` 改写;`textStyle` 有 fontSize(1080p 基准随
   canvas 缩放)/color/背景 pill/anchorV(top|center|bottom 带)/bold/italic,位置用 posX/posY 相对带偏移。
   导出在视频/转场/gap 三条路径逐帧绘制;Pixi 预览暂缓(export-first 先例)。
   **image 静帧 clip**:`kind:"image"` 是「画面」(参与 sequencing/合成/transform/crop/校色/特效,和 video clip 同路)
   但**无音频、无源时间线**(`[inSec,outSec)` = 显示时长,`gainAt` 恒 0)——`addImage` op 放置(默认 track 1
   铺满 = 背景,footage 在其上合成:纯 NLE 的「背景=底轨图片」,取代全局 wallpaper)。GUI 拖图入媒体库/时间线
   即成 image clip;满屏底图在预览里显示为 backdrop(替代 wallpaper),导出逐帧画(缓存 ImageBitmap)。
   **限制**:预览不能"播放穿过"纯图片段(停/拖可看、导出正常,image clip 不喂 `<video>`);CLI 代理
   render / FCPXML 暂不出图(打 warning,GUI 导出才合成)。
   **`edit add-captions <transcript>`** = 字幕宏:词组到 --max-words(源静音 >1s 断组),每组源区间映射到
   **剪辑后**时间线(被剪的词自动无字幕、跨剪辑点的组自动分段),落成 text clip 到 --track(缺轨自动 addTrack)。
   **转写驱动精修(Descript 式,对任意已存项目可反复做)**:`edit remove-silence`(ffmpeg silencedetect
   真音频检测,--noise/--min-dur/--keep 留呼吸拍,无需转写)先紧节奏,再 `edit remove-words <transcript>`
   (--match "um,uh" 词面匹配大小写标点无关 / --indices;--pad tight|balanced|loose 控留白)——
   源时间词区间经 core `timeline/sourceMap.ts`(`sourceRangesToTimeline`,speed/trim-aware,已剪掉的词自动跳过、
   幸存相邻段自动合并)映射到 timeline,一次原子 rippleDeleteRanges 全轨删除。已在 say 合成语音上实测。
   **clip 级变速**:`TimelineClip.speed`(0.25–4,源窗口不动、timeline 长度重算)贯穿模型纯函数
   (`clipSpeed/clipSourceTimeAt`)、split/trim、渲染计划、预览(playbackRate + seek 换算)、导出
   (视频按 speed 采样源帧:快放跳帧/慢放 frame-hold,音频按源率取样);fromFlat 现在直接携带 speedRate。
   **keyframes**:`setKeyframes` 六属性动画(volume/opacity/scale/rotationDeg/posX/posY),
   clip 相对秒(随 clip 移动)、linear|hold|smooth 插值、整轨替换 []=清除;动画轨覆盖静态字段,
   setClip 写静态自动清轨;gainAt/导出逐帧应用(core `timeline/keyframeModel.ts`,预览暂缓)。
   **特效(canvas 子集)**:`setClip {effects:{blur,vignette,grain}}`(导出生效;glow/锐化/抠像与完整调色
   同属像素级管线专项,见 docs/agentic-editing-alignment.md 落地状态)。
   **多机位对齐**:`edit sync <ref> <target>` = 音频包络互相关(100Hz,±window),报 offset+置信度,
   --apply 移动目标 clip(负向对齐自动 trim 头);合成 0.7s 偏移实测 0.971 置信精确命中。
   **量化读色**:`edit inspect-color --at <秒>` = timeline 时刻 → 顶层 clip 源帧(speed/trim-aware)
   → ffmpeg signalstats(luma min/avg/max、RGB 均值、饱和、冷暖偏)+ 当前 grade + 调整 hints——
   agent 不用「看」就能校色(palmier inspect_color 等价)。
   **CLI 出片**:`edit render` = ffmpeg 代理渲染(顶轨剪切/gap 黑场/变速 atempo/音量,真 mp4——
   口播链全覆盖;transform/crop/调色/字幕/多层合成属 GUI 导出,缺什么打什么 warning);
   `edit export-fcpxml` = core `timeline/fcpxml.ts` 纯生成(spine+gap/连接 clip/title/timeMap 变速/
   adjust-transform/crop/音量 dB,调色与 flip 不带并警告),Resolve/FCP 可直接导入。
   **生成式素材(Remotion/HyperFrames 等渲染产物)**:引擎零耦合——clip 只认渲染出的 sourcePath;
   `add-media --origin "<kind>:<comp路径>"` 在 mediaLibrary 资产上记**原文件索引 + 指纹**(mtime:size),
   `edit media-status` 报 fresh/stale/missing(源 comp 改了 = stale + 指路重渲)。foxscreen 不负责渲染,
   重渲循环归外部工具/skill,再 add-media 刷新指纹——dynamic-link 的解耦版。
   **`edit add-media/remove-media`** = 独立子命令(不进 ops 批,mediaLibrary 是项目级概念不进纯 timeline 模型):
   按 `sourcePath` 去重(重复添加 = 更新 name/duration,不重复建条目),`stat` 兜底探测文件大小;
   `addClip` 本身只需 `sourcePath` 就能播,注册进 mediaLibrary 只是为了 GUI 媒体库里看得见,非必需。
   **默认 project space**:`~/foxscreen/<project>/`(project.foxscreen + assets/ 常规素材 + refs/ 生成式
   素材源 + renders/ 出片);跨项目原始素材在 `~/foxscreen/stock/`。路径全在项目内,origin 索引持久。
   **剪辑 agent 模式(参考 mc-launcher)**:原子能力 = core `timeline/ops.ts` 纯执行器;API = 本 CLI;
   harness = Claude Code + repo skill **`.claude/skills/video-edit/SKILL.md`**(inspect→计划 ops→apply→inspect 验证的循环,
   口播 keep/cut 与 NLE ops 两条链路统一在一个 agent 下)。加新 op 加在 core ops.ts + 单测,CLI 只做 IO。
3. **packages/desktop/src/lib/cutti**(desktop 桥,依赖 core):
   - `adapter.ts` flat Project→openscreen region(耦合 `@/components/video-editor/types`、`@/hooks/useEditorHistory`)
   - `firstCut.ts` / `integration.ts` = 调 core 的纯 pipeline,再 `cuttiToRegions` 映射成 region
   - `playback.ts` trim-skip 决策(preview 跳过被剪区间)

**desktop 三步(`VideoEditor` 工具栏 + `VideoPlayback`):**
- **① 转写→真 keep/cut**:`初剪` = 自带 Whisper → core 引擎删口头禅/过短句
- **② 自带 key LLM**:`AI 剪` = 转写 → LLM(localStorage `cutti.llm.apiKey`/`baseUrl`/`model`,历史 key 名)选剪 → 引擎执行
- **③ trim 真剪**:`VideoPlayback` 播放跳过 cut gap(`playback.ts`;无 trim 时 no-op)
- (`字幕 demo` = demo 按钮,跑引擎 deleteSegment+setSpeed)

**标准 NLE 时间线**(在转写驱动之上长出的常规剪辑器骨架;**纯模型已搬到 core `src/timeline/`**,
desktop `video-editor/timeline/{clipModel,trackModel,transitionModel}.ts` 只是 re-export shim,单测随代码在 core):
- `clipModel.ts` = `TimelineClip` 模型 + 纯函数(split/duplicate/nudge/offset/paste/rippleDelete/gainAt…,均单测)。
- `trackModel.ts` = `TimelineTrack`(mute/solo/lock/kind)+ 纯函数(`isTrackAudible` solo 优先、`effectiveClipGain`、
  add/removeTrack 重排、lock 查询;均单测)。playback(`timelineRender.planAudioGainAt`)与导出
  (`exporter/sequenceExporter`)都按轨道 mute/solo 计音量。
- `ClipTimeline.tsx` = 多轨道直接操作:拖动移动/跨轨、左右把手 trim、磁吸开关、缩放;每轨左侧 124px **固定 header 槽**
  (mute/solo/lock/删除),所有时间元素右移 `TRACK_HEADER_WIDTH` 避免遮挡(指针↔时间映射要减回去)。
- **键盘**(`VideoEditor` 捕获 keydown):Delete/Shift+Delete(普通/ripple)、S/B split、Cmd+D 复制、Cmd+C/V、
  方向键 nudge(Shift=1s);锁定轨道的 clip 全部跳过;不冲突已有 undo/redo/Space。
- **多选**:`selectedClipIds: string[]`(单选时派生 `selectedClipId` 喂单 clip inspector)。Shift/Cmd-click 切换、
  空白处 marquee 框选(`clipsInMarquee` 纯函数+单测);拖动选中之一 = 整组同移;删/复制/nudge/split 全作用于选区
  (锁定的 clip 跳过),每个 bulk 操作一条 undo;>1 时 inspector 显示「N clips selected」+ Mute all / Delete。
- **叠化转场**(`transitionModel.ts`,MVP = 给两个同轨重叠 clip 的重叠区做 crossfade,不 ripple/不移 clip):
  `Transition{id,fromClipId,toClipId}` 只存 id,窗口由 clip 当前位置实时算(`overlapWindow`/`activeTransitions`,拖开即自动失效);
  `crossfadeAlpha` 线性。时间线在重叠区给 + 加 / 点 hatch 删(各一条 undo,进 `useEditorHistory`+持久化);
  导出 `sequenceExporter` 在窗口内解码两 clip 帧按 alpha 混合。**Pixi 实时预览暂不渲染转场**(headless 验不了)。均单测(29 例)。

**编辑器 v2 改版**(对齐 `docs/design/editor-v2-mockup.dc.html`,分片 S1–S3 已落地,计划见 `docs/design/editor-v2-plan.md`):
- **设计系统**:UI 字体 Plus Jakarta Sans、数字/时间码 IBM Plex Mono(`@fontsource/*` 本地打包,无 CDN);dark token 对齐
  mockup(bg `#0d0e10`/panel `#121417`,新增 `--chrome`/`--panel` token,primary→`#ea7a52`);时间码/百分比全走 `font-mono`。
- **顶部菜单栏**(`VideoEditor`):foxscreen 字标 + File/Edit/View/Help 真下拉(全部接现有 handler:新建/打开/保存/导出、
  撤销/重做/分割/复制/删除、缩放/吸附、快捷键/教程)+ 项目名/已保存指示 + undo/redo 按钮 + 橙色 **Export** 主按钮。
- **底部状态栏**(28px):就绪点 + `N tracks · M clips`(实时)+ 分辨率/fps/codec/时长(mono)。
- **媒体库网格**(`MediaBin`):搜索 + 类型 chips(全部/视频/音频/图片)+ 2 列缩略图卡(时长徽标、音频波形卡)+ `N assets · 大小`
  footer;保留拖到时间线;`MediaAsset` 加可选 `duration/size/thumbnail/peaks`(导入暂只填 id/path/name,缺省优雅降级)。
- **分页 inspector**(`ClipInspector`):属性 / 颜色 / 音频 三 tab。clip 模型加 `posX/posY/scale/rotationDeg/opacity/blendMode`
  + 校色 `exposure/contrast/saturation/temperature`(均可选默认 + 可撤销 + 持久化 + 单测;`buildClipCanvasFilter`/`clipTransform` 纯函数)。
  **按转场先例:导出 `sequenceExporter.drawClipFrame` 应用 transform/globalAlpha/合成/`ctx.filter`,Pixi 预览留到 S4**。音频 tab 接现有 gain/mute/fade。
- **S4(已落地,除转场)**:Pixi 预览渲染 transform/composite/校色 —— `VideoEditor` 把 `activeClip` 传进
  `VideoPlayback`,`applyClipVisuals` 复用同一批 clipModel 纯函数:transform 挂 `videoContainer`(pivot=舞台中心,
  posX/posY 按 stage/源宽比例近似导出像素)、opacity/blendMode 挂 videoSprite(`pixi.js/advanced-blend-modes` 补
  overlay 等)、校色走新纯函数 `clipColorMatrix`(CSS filter 规范的色彩矩阵合成,`ColorMatrixFilter` 消费,与
  `buildClipCanvasFilter` 同序同值,单测 8 例)。**预览转场 crossfade 仍未做**(需第二 video 源 + 双 sprite,继续
  export-only);颜色直方图暂略。Pixi 视觉效果 headless 验不了,待用户跑 Tauri 实测。

**编辑器 v3 精修统一**(设计真相源 docs/design/editor-v3-mockup.html,四批已全部落地):
- 色彩语义:terracotta 只做交互/选中;`--audio` 金 = 音频、`--textclip` 紫 = 文本 clip(index.css 双主题);
  时间线 clip = 中性石墨 + 单 1.5px 选中描边 + 变速徽标,无装饰 shadow/glow。
- 控件系统:`ui/Segmented.tsx`(唯一 segmented,active=深 terracotta 白字,SEG_* 常量供 shadcn Tabs 复用)
  + `ui/SliderRow.tsx` + index.css 全局 range 样式(3px 轨道 + 白 thumb terracotta 环)——媒体库 chips/
  inspector tabs/Background tabs/Export 段全走同一套;主按钮一律扁平纯色白字。
- 顶栏三分组:菜单|项目名+4px 保存点(居中,drag region)|动作;冗余 Load/Save 移除(File 菜单有),
  录制收成 icon,Export 单入口。
- 启动页:EditorEmptyState 即 launcher——`listWorkspaceProjects` bridge(Tauri fs 扫 ~/foxscreen)出项目卡
  (名称/时长/clip 数/日期),点卡走 loadProjectFileFromPath;headless 用 `?seed=launcher` 出双 demo 卡。
- 注:FormatSelector/GifOptionsPanel 是死代码(导出 UI 内联在 SettingsPanel),待删。

**编辑器 v4(agent dock,四片已全部落地)**:借鉴 ChatCut(chatcut.io)布局、皮肤走 v3 token。真相源
`docs/design/editor-v4-mockup.html` + 切片计划 `editor-v4-plan.md` + 借鉴清单 `chatcut-reference.md`(截图 `ref-chatcut/`)。
- **S1 agent 终端 dock**(用户决策:terminal-first,不做 chat 气泡层):左侧 360px 可折叠 dock 装真 pty
  `claude` 会话(`AgentDock` + 升级版 `ClaudeTerminal`,自 SettingsPanel 迁入;cwd=项目目录、折叠 CSS 隐藏
  不杀会话、重启按钮、xterm 配色随亮暗主题、claude 缺失=输出嗅探出安装指引空态)。
  **外部变更胶水**:`useProjectFileWatcher`(1.5s mtime 轮询,markSelfWrite 立即抓保存后 mtime)——agent
  在终端里改盘上项目 → 无未保存编辑自动 reload(一条 history push),有则确认条不静默覆盖。
  **随手修掉的先前真 bug:GUI saveProject 之前只写 `{version,media,editor}`,时间线/媒体库保存即丢**;
  现在全量写 `timelineClips/tracks/transitions/mediaLibrary` + `loadedProjectExtrasRef` 把 GUI 不认识的键
  (markers/sequences/canvas…)原样 round-trip(与 CLI 同一契约);snapshot/hasUnsavedChanges 同口径含时间线。
- **S2 转写面板**(SettingsPanel「转写」tab):transcript.json sidecar 词级 span(已剪=划线灰、口头禅=红 pill、
  多源项目带来源选择器默认最重源,映射永远锁单源),点删/清口头禅 = core sourceMap → 一次原子
  rippleDeleteRanges(一条 undo);统计 footer 剪后口径。
- **S3 时间线 clip 视觉**:video clip 内嵌 filmstrip(asset 级抽帧缓存、按源窗口切片、speed/trim aware)+
  audio clip 金波形(优先读持久化 `MediaAsset.peaks`,缺则解码并回写资产);ResizeObserver 防零宽首绘;
  headless 无媒体时回落石墨(`?seed=demo` 不回归)。
- **S4 字幕样式画廊 + MG 模板**(「Caption Styles」tab):每 preset 一张 canvas 卡(core 求值器渲代表帧,
  out 卡采样出场窗),选中 text clip 直接应用(styles tab 豁免单 clip 早退)/无选中设为 add-captions 默认;
  MG 模板(标题卡/lower-third/章节页)= 纯 op 批放置。`textPresets.ts`(core)。
- Pixi 预览边界不变(dock/面板均 headless-safe);终端与真 agent 回合需 Tauri 手测。

**主题**:terracotta 暖橙(取自 kobe Claude 品牌色 + codefox shadcn 变量结构);`ThemeContext` + 工具栏
`ThemeToggle`(light/dark/system,持久化 localStorage `foxscreen.theme`)。light 模式已基本补齐(media/preview/
时间线/面板都走变量);openscreen 个别深色面板仍有零星硬编码,见到即接变量(emerald→`--primary` 已扫多处)。

**自助冒烟(headless QA)**:`bun run dev:web`(:17420)+ `browserDevMock`(非 Tauri+DEV 装惰性 native-bridge mock,
对 cursor 等按真 shape 返回空数据)→ **`?windowType=editor&seed=demo`** 渲染**完整带 clip 的编辑器**(媒体库+
多轨时间线+clip inspector)。⚠️ 非 Tauri 下 `windowType` 默认为空 = 黑屏启动窗,少了这个参数会误判成回归。
`scripts/ui-gallery.sh` 截所有页面(空/各面板/light/dark/populated)供 `/browse` 复核;`main.tsx` DEV 全局 error
logger 把真实抛错打到 console(React 只打组件栈)。预览 `VideoPlayback`(Pixi/WebGL)在 headless 仍崩,故预览本身验不了。

**统一 undo/redo**:`useEditorHistory` 已扩到含 `timelineClips`+`tracks`(单一栈,Cmd+Z/Y 同覆盖 region 与
clip/轨道)。拖动/trim 一次手势 = 一条 undo(手势末提交);split/dup/paste/delete/ripple/nudge、轨道 mute/solo/lock、
加/删轨各一条(删轨 = 轨+其 clip 原子一条)。派生 seed effect 走 `replacePresent`(不进历史)。`applyLoadedProject`
把 clips/tracks 折进同一 `pushState`(载入后不能 Cmd+Z 回上一个项目)。纯 reducer 已导出+单测。

**已验证**:`bun run selftest` **10/10 全绿** —— desktop/core/cli 三处 tsc=0、biome 干净、
vitest 全绿(含 clipModel/trackModel/useEditorHistory 纯函数)、cli firstcut 冒烟、cargo build、tauri-mode vite build。
clip 编辑 / 轨道控制 / 载入经 `?seed=demo` headless 实测无回归(Cmd+D 复制、mute 高亮、+加轨)。

**纯 Tauri(Electron 已移除)**:`packages/desktop/electron/`、`electron-builder.json5`、vite-plugin-electron、
electron 系依赖、openscreen 旧 Electron CI(build.yml/winget/nix/homebrew/discord)全部删除。`window.electronAPI`
类型搬到 `src/native/electron-api.d.ts`(ambient 全局,运行时由 `electronApiShim` 提供)。原 Electron 原生录屏后端
(ScreenCaptureKit Swift / wgc-capture C++)随之删除——录屏在 Tauri 下仍 stubbed(`RECORDING_DEFERRED`),将来 Rust 侧重写。

**发版 / Windows 测试**:`tauri.conf.json` `bundle.active:true` + 全套图标(`icons/icon.ico` 等,`tauri icon` 生成)。
本机 `bun run --cwd packages/desktop tauri:build` 出 mac `.dmg`(已验)。**Windows 不能在 mac 交叉编译** →
`.github/workflows/release.yml`(tauri-action,windows+mac,手动 dispatch 或 `v*` tag)在 CI 出 `.msi`/`.exe` 上传为 artifact;
需先把仓库 push 到 GitHub remote(当前无 remote)。`ci.yml` 改成 bun `selftest` 门禁。

**渲染边界(更新)**:**导出已支持跨轨合成**——同一时刻多轨 video clip 逐层绘制(track 0 最上),
底层经带背压的 FramePump 双流 lockstep 解码(内存 O(1),`renderCompositedSegment`);`applyLayout` op
(10 模板:PIP×4/并排/上下/grid_2x2/main_sidebar/three_up/full,fill 裁剪 fit 信箱)按 slot 纯几何算
posX/posY/scale/crop(core `timeline/layouts.ts`,单测)。**Pixi 预览仍只放最顶 clip**(布局效果用导出验);
clip crop 预览暂 export-only,flip 预览已生效;文本/字幕 overlay 不受任何限制。

**待打磨(非阻塞)**:`mediaAssets` 仍非 undoable(撤销某 asset 最后一条 clip 会被 seed effect 重新补一条占位 —
沿用既有 seed 语义)。trim-skip 用 timeupdate(~4x/s),进 cut 可能过冲 ~250ms。LLM key 走 localStorage(无设置 UI)。
「初剪/AI 剪/字幕 demo」+ ThemeToggle 文案硬编码(dev,待 i18n)。

## 硬规矩

- **i18n 必须同步**:用户可见文案走 `t("ns.key")`,不硬编码(中文为真相源)。注:openscreen 的 `i18n:check`
  本就有旧债键失败(autoZoom/autoFocus 等),非本项目引入。「初剪/AI 剪/字幕 demo」/ThemeToggle 按钮目前硬编码 dev 触发,productize 时补 i18n。
- **提交信息**:禁止任何 Claude/Anthropic/AI 署名或 "Generated with" footer。
- **删除**:未经明确"删除/remove"指令,不执行 rm 等破坏性操作。
- **MIT 归属**:保留 openscreen 的 `LICENSE` 与版权(见 `ATTRIBUTION.md`)。

## 常用命令

```bash
bun install                      # 装依赖(workspace,bun.lock;依赖 hoist 在根)

# desktop 真身(默认 = Tauri;端口 17420)—— 导入/编辑/预览/导出
bun run dev                      # 根脚本 → cd packages/desktop && tauri dev;见 docs/tauri-migration.md
bun run selftest                 # 10 步自测:desktop/core/cli tsc + biome + core/desktop vitest + cli firstcut/edit 冒烟 + cargo + vite build

# 发版构建(安装包)
bun run --cwd packages/desktop tauri:build   # 本机平台安装包(mac=.dmg);bundle.active 已开
# Windows 安装包:push 到 GitHub 后,Actions → "Release build"(release.yml,tauri-action)手动跑,下 artifact

# 引擎 / agent 无 GUI 测试入口(@foxscreen/cli)
bun run packages/cli/src/cli.ts firstcut packages/cli/fixtures/sample-transcript.json --out /tmp/p.foxscreen
bun run packages/cli/src/cli.ts inspect /tmp/p.foxscreen
# LLM 版:CUTTI_LLM_API_KEY=sk-... bun run packages/cli/src/cli.ts ai <transcript.json> --out p.foxscreen

# 端到端(视频进→时间线出,全 headless;transcribe 需 ffmpeg,首跑下 whisper-tiny 权重)
bun run packages/cli/src/cli.ts transcribe talk.mp4 --out /tmp/t.json
bun run packages/cli/src/cli.ts firstcut /tmp/t.json --timeline talk.mp4 --out /tmp/cut.foxscreen
bun run packages/cli/src/cli.ts edit inspect /tmp/cut.foxscreen

# 剪辑 agent NLE 链路(对 desktop GUI 保存的项目;op schema 见 `edit ops` 或 core timeline/ops.ts)
bun run packages/cli/src/cli.ts edit inspect <project.foxscreen> --json
bun run packages/cli/src/cli.ts edit apply <project.foxscreen> ops.json --out edited.foxscreen
bun run packages/cli/src/cli.ts edit ops
bun run packages/cli/src/cli.ts edit add-media <project.foxscreen> <src.mp4> --name "B-roll" --out edited.foxscreen

# Descript 式精修(先紧静音、再删口头禅;transcript 为源时间,映射自动)
bun run packages/cli/src/cli.ts edit remove-silence <project.foxscreen> --out tight.foxscreen
bun run packages/cli/src/cli.ts edit remove-words tight.foxscreen /tmp/t.json --match "um,uh" --pad balanced --out final.foxscreen

# wave-1 pro NLE(全部 = core ops.ts 纯执行器 + 单测,GUI/CLI 同源)
bun run packages/cli/src/cli.ts edit close-gaps <project.foxscreen> --out tight.foxscreen        # 合拢空隙(默认全轨;insert-gap/reorder-tracks/rename-track 同族)
bun run packages/cli/src/cli.ts edit duck <project.foxscreen> --music-track 2 --amount -12dB --out ducked.foxscreen   # 音乐自动闪避人声(volume keyframe 包络)
bun run packages/cli/src/cli.ts edit inspect-audio <project.foxscreen> --at 3          # 量化读响度(LUFS/峰值 + 归一化音量建议)
bun run packages/cli/src/cli.ts edit add-markers <project.foxscreen> markers.json --out marked.foxscreen   # 标记(点/区间,addMarker/setMarker/removeMarker)
bun run packages/cli/src/cli.ts edit export-chapters marked.foxscreen --format youtube   # kind:"chapter" 标记 → YouTube/ffmpeg 章节
# trimClip {ripple:true} 顺移 / slipClip {clipId,bySec} 滑源窗 / inspect --json 的 handles;
# addTransition {kind,durationSec} 六种转场 + setTransition —— 见 `edit ops`

# wave-2 pro NLE
bun run packages/cli/src/cli.ts edit detect-beats music.mp4 --out beats.json     # 节拍分析 sidecar(SOURCE 秒)
bun run packages/cli/src/cli.ts edit remove-silence <p> --snap-beats beats.json --out tight.foxscreen   # 剪点吸节拍
bun run packages/cli/src/cli.ts edit link <p> <clipA> <clipB> --out linked.foxscreen   # A-V 编组(move/delete/trim 整组联动)
bun run packages/cli/src/cli.ts edit add-captions <p> t.json --animate wordReveal --out karaoke.foxscreen  # 卡拉OK字幕
bun run packages/cli/src/cli.ts edit validate <p> --strict --json               # 项目文件 schema 校验(精确 path+message)

# wave-3 pro NLE
bun run packages/cli/src/cli.ts edit highlights t.json --json                   # AI 自动切片:排名候选(SOURCE秒,分数只排序)
bun run packages/cli/src/cli.ts edit highlights t.json --make 1 --source talk.mp4 --out short.foxscreen  # 烘成 9:16 短片(零新 op)
bun run packages/cli/src/cli.ts edit add-captions <p> t.json --animate typewriter --exit fadeOut --out cap.foxscreen  # 逐字入场+出场
bun run packages/cli/src/cli.ts edit freeze-frame <p> --clip <id> --at 12.5 --dur 3 --out froze.foxscreen  # 定格帧(抽帧+split+顺移)
bun run packages/cli/src/cli.ts edit ramp <p> --clip <id> --preset ramp-to-slow --out ramped.foxscreen     # 分段变速(SOURCE 秒分段点)
bun run packages/cli/src/cli.ts edit reverse <p> --clip <id> --out rev.foxscreen   # 倒放(音频静音;预览不能倒播,导出/FCPXML 生效)
bun run packages/cli/src/cli.ts edit nest <p> <clipA,clipB,...> --name "Intro" --out nested.foxscreen  # 选区收成嵌套时间线(载体 clip)
bun run packages/cli/src/cli.ts edit inspect nested.foxscreen --sequence <seqId> --json   # 作用域编辑:同一套 op 改子时间线
bun run packages/cli/src/cli.ts edit explode nested.foxscreen <carrierId> --out flat.foxscreen  # 拍平回宿主(map 条目保留可复用)

# 出片(headless):代理渲染真 mp4(顶轨剪切+变速+音量;transform/字幕/多层要 GUI 导出)+ Resolve/FCP 互通
bun run packages/cli/src/cli.ts edit render final.foxscreen --out final.mp4
bun run packages/cli/src/cli.ts edit export-fcpxml final.foxscreen --out final.fcpxml
```

> 环境注:`electron`/`sharp` 二进制从 github 下载会撞企业 TLS 拦截。已在用户授权下用
> `NODE_TLS_REJECT_UNAUTHORIZED=0 npm rebuild sharp` + `node node_modules/electron/install.js` 补齐。
> 重装依赖若再撞证书,同法处理(或配 `NODE_EXTRA_CA_CERTS`)。
