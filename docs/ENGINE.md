# 双截龙 II HD-2D — 引擎与验证记录（内部）

## 1. 输入与目标

- ROM：`E:\game\模拟器游戏\小霸王游戏机珍藏合集\rom\双截龙2.nes` → `web/rom/dd2.nes`
  - 262,160 B；iNES 1.0；mapper 4 (MMC3)；PRG 128 KB、CHR 128 KB；水平镜像；无 trainer / 无电池
  - CRC32 `a0f7027d`，MD5 `b94be0bf2e861bca19339920cd786f53`，SHA1 `e4fbbe69b3b539b198ae0e037fdc2558074a283f`
  - ROM 内字符串：`DOUBLE DRAGON THE REVENGE`、`!BY TECHNOS JAPAN CORP.`
- 目标：iOS 自签 IPA，`com.dd2hd.ios`，iPhone 15 Pro Max / iOS 18，横屏。

## 2. 为什么不是「快打那种」手工 HD-2D

《SD快打 HD-2D》自带 24.8 MB 的 `sdPacked` 素材包（逐场景全景、调色盘、手工镜头与特效参数）与 874 KB 专用逻辑，是打包者针对那一款游戏长期手工制作的。对任意 FC ROM 不具备可复制的自动化路径（素材需要美术重画）。

本工程交付的是**通用 FC→HD-2D 自动渲染引擎**：同一套引擎换 ROM 即用；「高清」来自 GPU 后处理，而非新增美术资产。

## 3. 模拟器层（jsnes 1.2.1，MIT）

- `new jsnes.NES({ onFrame, onAudioSample, sampleRate: ctx.sampleRate, preferredFrameRate: 60, emulateSound })`
- `onFrame(buf)`：`buf` 为 `ppu.buffer`，长度 256×240 的普通数组，元素为 `0x00RRGGBB`（`ppu.js` 中 `(r<<16)|(g<<8)|b`），每调用一次 `nes.frame()` 触发一次。
- `onAudioSample(l, r)`：浮点 −1..1，采样率 = `opts.sampleRate`（我们用 AudioContext 的采样率，48000）。jsnes 内部按 `sampleTimerMax` 自行重采样，pitch 正确。
- `loadROM()` 只接受**二进制字符串**（`data.indexOf("NES\x1a")`），由 `ArrayBuffer` 分 32 KB 块 `String.fromCharCode.apply` 拼成。
- 帧循环：`requestAnimationFrame` + 累加器，`FRAME_MS = 1000/60`，单次最多追 5 帧，dt 上限 100 ms。
- 触控：`nes.buttonDown(1, i)` / `buttonUp`，`i` = `jsnes.Controller.BUTTON_*`（A=0,B=1,SELECT=2,START=3,UP=4,DOWN=5,LEFT=6,RIGHT=7）。三路输入（键盘 / 触屏 / 手柄）各自维护位掩码，OR 后与上次比较，仅对变化的位调用按下/抬起。

## 4. 渲染管线（WebGL2）

资源：`nesTex` 256×240 RGBA8（NEAREST）；`sceneRT` 画布同尺寸（LINEAR）；`bloomA/B` 画布 1/4（LINEAR）。
画布像素：`min(dpr,2)` × CSS 尺寸，上限 2.6 M 像素（超出按等比缩小）；总像素超出即重算。
NES 画面按 4:3 居中（`viewRect`），两侧黑边在 scene 内 `clear` 为黑；后续 pass 对黑边无副作用。

| Pass | 程序 | 关键点 |
|---|---|---|
| 上传 | — | `UNPACK_FLIP_Y_WEBGL=true` + `texSubImage2D` 256×240，CPU 端把 `0xRRGGBB` 拆成 RGBA8 |
| 1 scene | `FS_SCENE` | HD-2D：`crispBicubic` = Catmull-Rom 4×4（16 抽头，`crWeight` 分段多项式）后 clamp 到最近 2×2 texel 的 min/max（反振铃）；pixel/CRT：`nearestColor` |
| 2 bloom | `FS_BLOOM_DOWN` | 4 抽头盒式降采样到 1/4；亮度 `0.2126/0.7152/0.0722`，`smoothstep(0.52, 0.92, lum)` 取高光 |
| 2b blur | `FS_BLUR` | 经典 5 抽头线性化 9 抽头高斯：权重 0.227027 / 0.316216×2 / 0.070270×2，偏移 1.384615、3.230769，先横后纵 |
| 3 final | `FS_FINAL` | `uFilter` 0=直通 scene（pixel）；1=HD-2D；2=CRT |

HD-2D 调色（`grade`）：饱和度 ×1.16；对比 ×1.08；暗部 (−0.012, +0.002, +0.024)、亮部 (+0.030, +0.012, −0.022) 的 split-tone；暗角 `1 − 0.62·|q|²`（q=uv−0.5）；bloom 叠加 0.9。

CRT：桶形 `uv = 0.5 + cc·(1 + 0.055·r²)`（越界判黑）；R/B 通道 ±0.0012 色散；扫描线 `0.76+0.24·cos(y·H·2π/3)` 混 85%；荫罩 `0.94+0.06·sin(x·W·2π/3)`；bloom 0.75×0.55；暗角 0.35。

性能：932×430@1x 在 SwiftShader 软件渲染下 55–60 fps；iPhone（硬件 GPU）上限由 2.6 M 像素 / 60 fps 决定。

## 5. 音频

- `AudioContext({sampleRate:48000, latencyHint:'interactive'})`，失败回退默认构造；`ScriptProcessorNode(2048, 0, 2)` 拉取 16384 样本的环形缓冲（`AUDIO_RING=1<<14`）。
- jsnes 在 `nes.frame()` 内成批产出样本压入 ring；消费者以 ctx 采样率匀速取走；欠载输出 0，不推进读指针；上下文 resume/恢复时清空 ring（`flushAudioRing`）避免陈旧数据爆音。
- FX 链：`script → highpass 30 → lowshelf +3.0dB@170 → highshelf −2.0dB@6800 → DynamicsCompressor(−16dB, knee 18, ratio 3.2, att 4ms, rel 160ms) → dry 0.88 → fxOut`；并行 `→ convolver(合成 IR 0.85s, decay 2.6, xorshift 噪声, 首 64 样本淡入) → wet 0.18 → fxOut`。
- 开关：`fxOut` / `bypass(0.8)` 两路用 `setTargetAtTime(…, 0.02)` 交叉淡入淡出；`master` 0.9 → destination。
- 首次 `pointerdown`/`keydown` 调 `unlockAudio()`（`ctx.resume()`）；`visibilitychange` → `setPaused`，隐藏时 `ctx.suspend()`、恢复时 `resume()` + 清 ring。

## 6. 即时存档

- `nes.toJSON()` → 删除 `romData`（262 KB 二进制串）→ `JSON.stringify(state, replacer)`，其中 typed array 被替换为 `{__ta: 构造名, d: 普通数组}`；`JSON.parse(raw, reviver)` 还原为 typed array。
- **坑**：`ppu.curNt` 是 `NameTable` 实例引用，序列化后变成普通对象（无方法）。读档时若 `state.ppu.curNt.getTileIndex` 不存在，按 `name` 在 `nes.ppu.nameTable` 里找回活实例再 `fromJSON`。
- 体积：标题画面约 1.25 MB，关卡内约 1.25–1.6 MB JSON；`localStorage` 两个 key：`dd2hd.save.data.v1`、`dd2hd.save.time.v1`。
- PAPU 不在 `toJSON` 内，读档瞬间音频相位不还原（无感）。`fromJSON` 后需 `flushAudioRing`。

## 7. 设置与壳的契约

- `localStorage['dd2hd.settings.v1']` = `{ filter: 'hd2d'|'pixel'|'crt', fx: boolean }`。
- 壳（Swift）只做四件事：`127.0.0.1:18766` 静态服务（`/`→`index.html`，HTML 带 CSP `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:`）、WKWebView 全屏横屏（`mediaTypesRequiringUserActionForPlayback=[]`、`allowsInlineMediaPlayback`）、失败重试 5 次 + WebContent 被回收自动重载、左右边缘内滑（屏高上 62%）→ `window.__dd2Back()`（页面内开关菜单）。
- 页面不依赖任何原生桥；可脱离 App 在任意桌面/移动浏览器直接跑（`python -m http.server --directory web`）。

## 8. 验证记录（2026-12-30，本机 Windows 无 Xcode）

`tools/preview.py` / `preview2.py`（Playwright + Chromium 无头 + SwiftShader，视口 932×430，即 iPhone 15 Pro Max 横屏 CSS 尺寸）：

| 项 | 结果 |
|---|---|
| 启动 | `__dd2.state().booted` 0.17 s；控制台无 error（仅 ScriptProcessor 弃用 warning） |
| 帧循环 | 软件渲染 55–60 fps（`__dd2.fps`） |
| 渲染 | 标题、菜单、剧情字幕、第 1 关街景在 HD-2D / 像素 / CRT 三滤镜下均正常；HD-2D 下霓虹与亮色有泛光、字缘平滑，对比像素模式可见边缘重绘 |
| 音频 | `ctx.state=running`、48000 Hz、ring 持续产出（wpos/rpos 前进）、输出峰值 0.10–0.13（非静音） |
| 触屏输入 | 拖动摇杆向右 → `mask=128`（RIGHT），松开 `0`；按住 A → `mask=1`（A）|
| 键盘 | `Enter` 走完 标题→剧情→关卡；`ArrowRight` 可移动角色 |
| 读档 | 关卡内 `saveState()` → 走两步 → `loadState()` → 画面与状态回到存档点，无异常 |
| 菜单 | `#btnMenu` / `Esc` 打开设置面板，布局正常（见 `preview/07_menu.png`） |

CI（GitHub Actions `macos-15`：Xcode 16.4 / iPhoneOS 18.5 SDK；run 52692391268，commit `07e2f8e`）：

| 项 | 结果 |
|---|---|
| IPA | 274,379 B；内容 16 项（DD2HD 可执行 203,216 B arm64、web/ 5 文件 + rom/dd2.nes 262,160 B、Icon60@2x/3x、Info.plist）；公开下载 sha256 `7acde987d4aee84c1760f8049cdda30de64b7f56ae6d11351e96c34f3c8f20f1`（GitHub 存储侧会重写 zip 头部的 extra 字段，与本地 `unzip artifact.zip` 解出的字节仅在 zip 头上有 160 字节差异，内部 16 个文件 CRC/SHA-256 完全一致） |
| 模拟器 | iPhone 17 / iOS 26.2：`DD2HD: page load finished`；截图为横屏标题画面（Akklaim / DOUBLE DRAGON / 双截龍 II），HUD、左侧 SELECT/START + 摇杆、右侧 A/B 布局正确，画面经过 HD-2D 管线渲染（WebGL2 在 iOS WebKit 下可用） |

注意：GitHub 免费 `macos-15` runner 排队 1–15 分钟不等，偶发排队超 15 分钟被取消（job 无步骤、conclusion=cancelled）→ 重新 rerun；`simctl install` 首次可能超过 60 s 看门狗被截断，但 CoreSimulator 后台继续完成，launch 仍可用。

未验证项：真机（15PM/iOS 18）帧率与发热、Sideloadly 签名后首次启动、真机蓝牙手柄、真机 `safe-area` 实际值、真机 AudioContext 首次解锁时序。

## 9. 截图（`preview/`，Chromium）

`01_title_hd2d.png` `02_title_pixel.png` `03_title_crt.png` `05_after_start2.png`（标题菜单）`06_after_start3.png`（剧情字幕）`11_holding_right.png`（第 1 关街景）`07_menu.png`（设置面板）`13_after_load.png`（读档后）

---

# v2.0 — HD-2D 全景重绘 + 金手指 + 一键必杀（2026-12-30 第二轮）

## 10. 为什么改

用户反馈 v1："贴图没有高清画，颜色变得很难看"，要求按作者（半人半灵的庭师_Yu，B站 BV1x12MzqEZD 热血足球HD-2D / SD快打HD-2D）的效果做，并加金手指 + 一键必杀。

作者效果的拆解（对照 SD快打 HD-2D 实机截图 `sdport_probe/hd_13.png`）：背景是逐屏重绘的 HD 像素画全景（配 NES 调色板风格色彩、暖光霓虹、新阴影）；角色是像素精灵叠在上面 + 地面软投影；HUD 重画；镜头随 NES 滚动平移。作者本人也是 AI 重度使用（"Token额度真的不够用"），即 AI 重绘美术 + 自研 JS 引擎。

v1 的问题：① 全屏调色 split-tone 把红路变品红、整体发脏；② 背景仍是 NES 原图高倍放大，没有"新画"。

## 11. v2 渲染管线（`web/engine.js`）

输入：`nes.ppu.buffer`（合成帧，0xRRGGBB）、`nes.ppu.bgbuffer`（仅背景层）→ `frameTex / bgTex`，`maskTex` = frame≠bg 且非 HUD 行（row≥186）且非左侧 16px 列黑边（x<16 且 frame=0）。三张 256×240 RGBA 纹理每帧 `texSubImage2D`（flip Y）。

管线（filter=hd2d 时）：
1. **背景 pass（`FS_BG`）**：
   - mode=1 全景：`SCENES[mission]` 的图按 256px/屏拼成一条横向长卷，采样坐标 `sx = worldX + uv.x*256`（`idx=floor(sx/256)`、`fx=fract`），只绑 2 张纹理 `uPanoA=idxA / uPanoB=idxA+1`，`useA = step(|idx-indexA|,0.5)` 选择；`uZoom`（±0.8% 呼吸）+ `uPan`（±0.3% 漂移）让画面"活着"。全景画在 4:3 视图顶部 **186/240** 区域（正好是 NES 场景行 0..186）。
   - mode=0 重制：`crispBicubic`（Catmull-Rom 4×4 + 2×2 反振铃）采样 `bgTex`。
   - 阴影：`shadowAt()` 以 `uMask` 9 抽头（中心 0.20，边 0.11，角 0.09）在 (+2.6, +3.6) NES 像素偏移处模糊采样（光从左上），`col *= 1 - sh*0.9*(0.58,0.56,0.50)`。
2. **精灵 pass（`FS_SPR`）**：`discard` 规则 = 最近邻 mask<0.5 或 NES 行 ≥ uMaxRow（全景 186 / 重制 240）；否则 `crispBicubic(frameTex)` 原色输出（**不调色**）。
3. **HUD pass（`FS_HUD`，仅全景模式）**：画在底部 54/240 区域；取 `frameTex` 底部 54 行（NES 186..239）最近邻；黑底替换成深蓝玻璃面板（`mix(#030406,#0d0f1b)` 自上而下）+ 顶部橙色高光线 `vec3(.98,.56,.29)`（uv.y 0.95..0.985）；非黑像素（HUD 文字/血条）原位叠加。
4. **bloom**：亮部阈值 0.72 → 1/4 降采样 → 5 抽头线性化 9 抽头高斯横纵 → 叠加 0.55（不再有 split-tone / 饱和度提升，颜色=原色或全景原图）。
5. **final**：`col = scene + bloom*amt`，暗角 `1 - 0.42*q²`；pixel/CRT 走 v1 的原味路径（CRT 仍带 0.6 泛光与扫描线等）。

已知修正记录：全景 `texImage2D` 需 `UNPACK_FLIP_Y_WEBGL=true`（否则上下颠倒）；HUD 黑带实际从 NES 第 186 行开始（不是 190）；若把 HUD 行纳入 mask，`FS_SPR` 会把 frame 的黑底+HUD 字顶画进全景底部形成"鬼影文字"，必须 clip `row>=186`。

## 12. 相机跟踪（无 RAM 滚动量，用图像相关）

NES 的 scroll 在 jsnes 里读不到稳定值（`regHT/regFH` 在帧末被 $2006 写回 0）。改用 `bgbuffer` 帧间相关性：
- 每帧在行 30..189（步 9）、列 22..225（步 6）共 612 个采样点，对 dx∈[−8..8] 统计 `bg[x] == prev[x+dx]`，取 mismatch 最小者；`mismatch/612 < 0.16` 且 dx≠0 时 `worldX += dx`（相机右移 → 内容左移 → dx>0）。
- 仅在 `gameStarted && lives>0 && mission==0 && bgRatio>0.25` 时追踪；`gameStarted` 在首次读到 `$0432>0` 时置位；离场/读档/重置时清 `primed`。
- `bgRatio` = 每 173 像素采样一次 `bgbuffer` 非黑比例（战场 ~0.68–0.78，标题/剧情 ~0.15 以下），用于区分游戏画面与字幕/过场。
- 实测：第 1 关 屏 A（静态 0）→ 清敌后连续滚动 0→256（逐帧累计，worldX 采样 70/100/166/201/245）→ 屏 B 静态 256。每屏恰 256px，滑屏时把两张全景并排按 worldX 像素 1:1 平移，与 NES 滚动同步。
- 第 1 关以外（worldX 越界/任务≠0/字幕）自动退回重制模式；`panoOK` 状态显示在右上角角标（"HD-2D 场景" / "HD-2D"）。

## 13. 美术资产（AI 重绘）

- 参考：lab 模式下用 `bgbuffer` 渲染第 1 关屏 A（B11 砖楼/卷帘门/青色窗楼/品红路）与屏 B（天际线/青色铁丝网/墨绿墙/品红路）截图（768×576，仅前 190 行）→ `ref/bgA_clean.png`、`bgB_clean.png`。
- ImageGen（图生图 edit 模式，2368×1728 4:3）：prompt 要求"保持 image 1 的构图与比例，重绘成 HD-2D 像素画立体场景（Octopath 式光影），加砖块/管线/暖光窗/路灯/湿地面反光/泛光，配色忠实（salmon 粉墙、teal 窗、navy 天际线、magenta 路），不要人物/HUD/文字（除 B11）"。产物：`art_src/dd2_m1_street.png`、`art_src/dd2_m1_skyline.png`（1:1 裁切可见 4~6px 像素格、砖缝/卷帘/灯晕等新细节，构图与 NES 对齐）。
- `tools/prep_scenes.py`：原始图底部（≥1600 行）混入了参考图带下来的 HUD 黑带与"BILLY AND JIMMY LEE…"残留文字 → 用 1560..1600 行的干净路面 ping-pong 平铺覆盖，再缩到 1280×960 → `web/assets/m1_s0.png`、`m1_s1.png`（各 ~1.4MB）。
- 全景在引擎中映射到 NES 行 0..186（画生成参考时按 0..190，约 2% 纵向压缩，肉眼不可辨）。

## 14. 金手指（Game Genie 解码 + ROM 读钩子）

- 解码：字母表 `APZLGITYEOXUKSVN`→0..15；6/8 位按 nesdev 公式还原 addr/data/compare。**地址即 ROM 立即数字节本身**（例：`AASVETGE`→0xEE58:04→08，对应 `LDY #$04; STY $0432`，可见 `$0432`=P1 命数、`$EE32`=A 立即数→`STA $0422`=任务号）。
- 实现：`nes.mmap.load` 包一层，`addr===p.addr` 直接返回替换值（与 mapper bank 无关，CPU 地址级 Hook）。`settings` 持久化，`rebuildPatches()` 即时增删。
- 采用：无敌 `IAYEAA`→`0x8078←0x05`；一击倒地 `AITXUY`→`0xAF6B←0x50`；无限命 = 每帧 `cpu.mem[0x0432]=9`（`gameStarted` 后才写，避免污染标题检测）。
- 已验证未采用：8 位"选关"代码（`PAUTXTAA` 等 → `0xEE32` 写 1..0x0E）在 v=1 可进第 2 关（PH3 屋顶），v≥2 在 jsnes 上触发未实现操作码（`nes.stop` 缺失 → 崩溃），放弃。
- 实测：无敌+一击倒地 自动推关 70 秒无崩溃、分数正常累加、能推进到第 1 关第二屏。

## 15. 一键必杀

- 触屏按钮 `#btnSpecial`（紫）与键盘 `L`/`C` → `armSpecial()`：`SRC.macro |= A|B`，`macroFrames=7`（≈117ms），帧循环倒数到 0 自动释放。`applyButtons()` 的有效掩码 = kb|touch|gp|macro。
- 游戏内效果：A+B 同时按下的旋风腿（截图 `preview/v2_04_special_a.png` 可见踢腿姿态）。

## 16. v2 验证（Chromium 无头 932×430，SwiftShader）

`tools/preview3.py` / `tools/dbg_reach_b.py`：
- 控制台无 error（仅 ScriptProcessor 弃用 warning）；HD-2D 模式 60 fps（958×... 932×430@1x 软件渲染）。
- 第 1 关：`panoOK=true`、`bgRatio 0.677`；屏 A 全景+角色投影+HUD 面板正常；清敌后相机滚动：worldX 0→70→100→166→201→245，滑屏连续（`v2_02_slide.png`、`dbg_slide_hd.png` 可见 A/B 两屏拼接近乎无缝），玩家精灵在滑屏中带投影正确叠加；到 245 时屏 B 全景（天际线+围栏+墨绿墙）完整显示（`v2_09_screen_b_full.png`）。
- 修掉的问题：翻转 Y（全景倒置）、HUD 黑带起点 186、鬼影文字（sprite mask 含 HUD 行）、pano 底残留字（prep 平铺）。
- 金手指：三个开关菜单高亮、`toast` 提示；无敌/一击倒地下自动推关通过第二屏；`infLives` 写入后命数锁定（HUD 显示 ×9 待真机复核）。
- 必杀：`armSpecial` 后 90ms 截图见旋风腿姿态；mask 在宏窗口内应为 `A|B=3`（之后归 0）。
- 滤镜：pixel / crt / hd2d 切换截图正常（`v2_06_pixel.png`、`v2_07_crt.png`）。
- 菜单：金手指区 3 个开关 + 存档/读档/重置，布局正常（`v2_08_menu.png`）。
- 未验证：真机帧率/发热、Sideloadly 签名；第 1 关第二屏之后的关卡画面（尚无全景，走重制模式）；无限命对 HUD ×N 显示的实际影响。

## 17. 下一步（如需继续逼近作者全关卡效果）

1. 用同样流程给第 2..9 关逐屏做 AI 重绘全景：先用金手指自动推关或 GG 选关采集每关每屏 `bgbuffer` 参考图（本轮的 lab 脚本思路），生成后按 `SCENES[mission]` 登记即可，引擎无需改动（任务号 `$0422` 区分）。
2. 可选增强：全景分层视差（天空/远景/近景各一层，随相机以 0.6/0.8/1.0 速度移动）、必杀光效/命中粒子、HD 字体 HUD（读 RAM 数值重绘血条数字）。
