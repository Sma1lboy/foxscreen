# 编辑器 v4 方向 — agent chat dock(对齐 `editor-v4-mockup.html`)

真相源:`docs/design/editor-v4-mockup.html`;借鉴清单:`chatcut-reference.md`(ChatCut,截图 `ref-chatcut/`)。
原则:**抄布局不抄皮肤**——token/色彩语义原样延续 v3(terracotta 只做交互、紫=文本/字幕、金=音频、clip=石墨)。

## 已有地基(不用新建)

- **pty 层已合入**:`src-tauri/src/pty.rs`(portable-pty,`pty_*` commands + `pty://output|exit` 事件)
  + `ClaudeTerminal.tsx`(xterm,跑真 `claude` 会话,目前挂在 SettingsPanel)。S1 = 升格,不是新建。
- **headless 冒烟**:`?seed=demo` + browserDevMock + `scripts/ui-gallery.sh`;Pixi 预览 headless 验不了(既有边界)。
- **engine 直连**:desktop 渲染层直接 import core——转写点删不需要绕 CLI 子进程,
  `sourceRangesToTimeline` + `applyTimelineOps` 走 `useEditorHistory`(一条 undo)。
- **i18n**:全部新文案走 `t("ns.key")`,zh-CN 真相源 + 各 locale 补真实翻译;主题一律 CSS 变量。

## 分片(集成顺序 = 冲突最小优先;S1 动全局布局,最后落)

**S3 — 时间线 clip 视觉(`timeline/ClipTimeline.tsx`,最隔离)**
video clip 内嵌缩略图条(按 asset 粗间隔抽帧缓存,按 clip 源窗口取段绘制;无缩略图时回落石墨,
headless 仍绿)+ audio clip 金波形(`MediaAsset.peaks` 已有可选字段,缺则导入时 Web Audio 解码补);
离屏 canvas 缓存,拖动/缩放不逐帧重算。速度徽标/选中描边等 v3 语义不动。

**S4 — 字幕样式画廊 + MG 预设卡(素材库 tab,自包含组件)**
caption 样式卡 = 小 canvas 上用 core textAnimation 求值器实时渲一帧示意(preset × 9 + out 槽),
点击 = 对选中 text clip `setClip {textAnimation}` 或设为 add-captions 默认;MG 预设卡(标题/lower-third/
章节页)= 纯 op 批放置带样式的 text clip 模板。引擎零耦合(不引外部渲染)。

**S2 — 转写面板(Descript 式,side-panel 新 tab)**
词级 span 渲染 transcript.json(项目旁 sidecar,路径记进 editor state);经 core sourceMap 反查:
已剪词=划线灰、口头禅词面命中=红 pill、当前选区高亮;点删/框删 = 源词区间 →
`sourceRangesToTimeline` → 一次原子 `rippleDeleteRanges`(直连 core,一条 undo);
「清掉全部口头禅」chip = remove-words 同款词面匹配。无 transcript 时空态引导跑转写。

**S1 — agent 终端 dock(旗舰,最后集成;动 VideoEditor 全局布局)**
**用户决策(2026-07-12):不做自定义 chat 层,直接用终端。** mockup 里的气泡/bullets 结构化渲染
是未来可选层,本波不建。
- 左侧 360px 可折叠 dock,内容 = 现有 **ClaudeTerminal**(pty.rs + xterm,真 `claude` 会话)
  从 SettingsPanel 迁入升格为主视图;会话 **cwd = 当前项目目录**(pty spawn 支持 cwd,不支持则补 Rust 参数)。
- 终端生命周期:折叠不杀会话(不 unmount);显式重启按钮;`claude` 不存在 → pty 报错转 i18n 安装指引空态。
- **agent 改盘 → 时间线刷新**(与 chat 无关的关键 GUI 胶水,保留):监测已加载项目文件外部变更
  (mtime 轮询或 Tauri fs watch)→ 无未保存编辑则经 loadProjectFileFromPath 自动 reload(一条 history push),
  有未保存编辑则 i18n 确认条,不静默覆盖。
- xterm 主题跟随 app 亮暗(挂载/切换时从 CSS 变量读色)。
非 Tauri/headless:dock 渲染占位说明(终端需 Tauri),`?seed=demo` 截图不回归。

## 每片通用 gate

`bun run selftest` 全绿 + 新文案 i18n 全 locale + 主题变量无硬编码 + headless `?seed=demo` 截图无回归;
Pixi/子进程等 headless 验不了的部分,PR note 里显式标「需 Tauri 手测」并给测试步骤。
