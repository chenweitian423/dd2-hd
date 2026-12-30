# 双截龙 II · HD-2D（iOS 自签版）v2.0

把 FC/NES《双截龙 II：复仇》（Double Dragon II — The Revenge，Technos Japan 1989）做成 HD-2D 观感的 iOS 自签 App：jsnes 跑原版 ROM，WebGL2 做 HD-2D 渲染，WKWebView 做外壳。

**v2.0 更新（回应用户反馈）**

- **HD-2D 重绘场景**：第 1 关两屏背景用 AI 逐屏重绘成 HD-2D 像素画全景（砖墙/卷帘门/暖光窗户/路灯/天际线/围栏细节），按 NES 画面滚动逐像素平移与滑屏；其余关卡当前走「忠实高清重制」（原色 + 锐利放大 + 角色投影），往 `SCENES` 补全景即自动升级
- **颜色修复**：彻底移除 v1 的 split-tone 调色（那是"颜色变丑"的根源）；不再改任何色相，只保留高光泛光 + 轻微暗角
- **角色投影**：从 NES 精灵层实时生成模糊投影（左上方来光、右下偏移），2.5D 立体感
- **HD HUD**：底部血条/分数区改成重绘的深色玻璃面板 + 橙色高光线，NES HUD 文字按像素对齐叠在上面
- **金手指**：无敌（IAYEAA）· 一击倒地（AITXUY）· 无限命（生命锁定 9），设置菜单可随时开关、即时生效
- **一键必杀**：右下新增紫色「必杀」按钮（键盘 `L` / `C`），自动输入 A+B 旋风腿

- 适用：iPhone 15 Pro Max / iOS 18（最低 iOS 15，横屏，仅 arm64）；Bundle ID `com.dd2hd.ios`
- 现成 IPA：**[DD2HD-unsigned.ipa v2.0-ios.1](https://github.com/chenweitian423/dd2-hd/releases/download/v2.0-ios.1/DD2HD-unsigned.ipa)**（3,083,041 B，sha256 `eb4e4e76…d2ec9`；v1 旧版见 Releases）
- 已在 iOS 26.2 模拟器（iPhone 17）实跑 v2：本地服务、全景图加载、WebGL2 管线、必杀键 UI、音频与触控全部正常（CI `sim-screenshots`）；Chromium 无头下验证：第 1 关全景/滑屏/投影/金手指/必杀/三滤镜 60 fps 无报错
- 内置 ROM：`web/rom/dd2.nes`（iNES 1.0，mapper 4 / MMC3，PRG 128 KB + CHR 128 KB，262,160 B，CRC32 `a0f7027d`，MD5 `b94be0bf2e861bca19339920cd786f53`）
- 场景全景：`web/assets/m1_s0.png`、`m1_s1.png`（1280×960，由 `art_src/dd2_m1_street.png`、`dd2_m1_skyline.png` 经 `tools/prep_scenes.py` 清理底部伪影生成；参考构图来自 NES 背景截图 `tools/extract_assets.py` 同源思路）
- 仅供个人自签自用；游戏版权归 Technos Japan / Arc System Works 所有，原版美术参考自 ROM，请勿分发

## 一、怎么装（Windows，免费 Apple ID）

1. 下载 `DD2HD-unsigned.ipa`（Releases）。
2. Windows 安装 [Sideloadly](https://sideloadly.io/)，数据线连 iPhone 并「信任此电脑」。
3. 拖入 IPA → 填 Apple ID → Start → 完成双重认证。
4. iPhone「设置 → 通用 → VPN与设备管理」信任证书后启动（横屏）。
5. 进游戏点一下屏幕出声。

## 二、注意事项

| 事项 | 说明 |
|---|---|
| 7 天掉签 | 免费 Apple ID 7 天；同 Bundle ID 重签，设置/即时存档/金手指开关保留 |
| 画面提示 | 右上角角标显示「HD-2D 场景」= 正在用重绘全景；「HD-2D」= 忠实高清重制模式（第 1 关以外） |
| 金手指在哪 | 左上「菜单」→ 金手指：无敌 / 一击倒地 / 无限命（即时生效） |
| 必杀键 | 右下紫色「必杀」= A+B 旋风腿；键盘 `L` 或 `C` |
| 边缘内滑 | 屏幕左右边缘向内滑（上半屏）= 打开/关闭设置菜单 |
| 存档 | 即时存档写 `localStorage`（约 1.2–1.6 MB JSON），重签同 ID 保留 |
| 版权 | ROM 为自备卡带 dump，仅自签自玩 |

## 三、操作

| 输入 | 映射 |
|---|---|
| 触屏 | 左下摇杆；右下 B（黄）/ A（红）/ 必杀（紫）；左侧 SELECT / START；左上 菜单 |
| 键盘 | 方向键 / WASD；`J`/`Z`=B，`K`/`X`/空格=A；`L`/`C`=必杀；`Enter`=START；`Shift`=SELECT；`Esc`=菜单 |
| 手柄 | 标准映射：A/X→NES A，B/Y→NES B，Back→SELECT，Start→START，十字键/左摇杆→方向 |

## 四、滤镜与金手指

| 项 | 说明 |
|---|---|
| HD-2D（默认） | 第 1 关：AI 重绘全景 + 角色投影 + 高光泛光 + 轻暗角；其它画面：NES 背景/精灵分层的忠实高清重制 + 投影 |
| 像素 | 原始 256×240 最近邻，无任何后期 |
| CRT | 最近邻 + 弧面 + 扫描线 + 荫罩 + 色散 + 泛光 |
| 音效增强 | 高通/低架/高架/压缩/轻混响（润色，不重新编曲） |
| 无敌 | Game Genie `IAYEAA` → ROM `$8078` 读替换 `05` |
| 一击倒地 | Game Genie `AITXUY` → ROM `$AF6B` 读替换 `50`（拳击直接击倒敌人） |
| 无限命 | 每帧把 P1 命数 `$0432` 写回 9 |

## 五、怎么重新构建 / 加场景

```bash
# 云端（Windows 友好）：push 后 Actions 出未签名 IPA；打 tag 发 Release
git tag v2.0-ios.2 && git push origin v2.0-ios.2

# 本地 macOS（有 Xcode 命令行工具即可，无 .xcodeproj）
bash scripts/build.sh      # 产物 dist/DD2HD-unsigned.ipa

# 本地预览（任意系统；Windows 注意避开 8708-8807 端口段）
python -m http.server 18080 --directory web    # 浏览器打开 http://127.0.0.1:18080/

# 重新生成场景资源（需要 pillow）
python tools/prep_scenes.py
```

**给某关加 HD-2D 全景**：把该关每个 NES 屏幕（256×240 的 0..190 行）重绘成 4:3 图（建议 1280×960），放到 `web/assets/`，然后在 `web/engine.js` 的 `SCENES` 里按任务号登记，例如 `1: ['assets/m2_s0.png', ...]`（`0` = 第 1 关，`1` = 第 2 关，任务号读自 RAM `$0422`）。全景按 NES 滚动像素 1:1 拼接平移，每屏 256 宽。

## 目录

| 路径 | 说明 |
|---|---|
| `web/engine.js` | 模拟器驱动 + WebGL2（全景/重制/投影/HUD 面板/泛光）+ 相机跟踪 + 金手指 + 必杀 + 输入 + 存读档 |
| `web/index.html` `style.css` | 页面、HUD、虚拟手柄（含必杀键）、设置面板（含金手指）、加载页 |
| `web/assets/m1_s*.png` | 第 1 关两张 HD-2D 全景 |
| `art_src/` | AI 重绘原始图（2368×1728） |
| `tools/prep_scenes.py` | 清理原始图底部 HUD 残留 → 输出 1280×960 全景 |
| `tools/preview3.py` | 无头 Chromium 冒烟：全景/滑屏/金手指/必杀/滤镜 |
| `Sources/` | WKWebView 壳 + 127.0.0.1 静态服务 |
| `scripts/` `.github/workflows/` | `swiftc` 直编 + IPA + 模拟器冒烟 |
| `docs/ENGINE.md` | 引擎细节、金手指解码、验证记录（内部） |
