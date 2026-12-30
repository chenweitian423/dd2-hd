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
