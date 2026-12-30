# 双截龙 II · HD-2D（iOS 自签版）

把 FC/NES《双截龙 II：复仇》（Double Dragon II — The Revenge，Technos Japan 1989）跑进一套**自动 HD-2D 渲染管线**的 iOS 自签 App：jsnes 模拟器在网页层跑 ROM，WebGL2 负责高清重绘，外壳是 WKWebView。ROM 原样运行、玩法 100% 原版；「HD-2D」是渲染层的自动处理，不是逐场景手工重绘素材。

- 适用：iPhone 15 Pro Max / iOS 18（最低 iOS 15，横屏，仅 arm64）
- 现成 IPA：**[DD2HD-unsigned.ipa](https://github.com/chenweitian423/dd2-hd/releases/download/v1.0-ios.1/DD2HD-unsigned.ipa)**（274,379 B，sha256 `7acde987…f20f1`，tag `v1.0-ios.1`；历史版本见 [Releases](../../releases)）
- 已在 iOS 26.2 模拟器（iPhone 17）实跑：本地服务、ROM 加载、jsnes、WebGL2 HD-2D 管线、音频与触控 UI 全部正常，标题画面见 `preview/` 与 CI artifact `sim-screenshots`；Chromium 无头下验证过 60 fps、三滤镜、触控/键盘/存档读档
- 内置 ROM：`web/rom/dd2.nes`（iNES 1.0，mapper 4 / MMC3，PRG 128 KB + CHR 128 KB，262,160 B，CRC32 `a0f7027d`，MD5 `b94be0bf2e861bca19339920cd786f53`）
- 仅供个人自签自用；游戏版权归 Technos Japan / Arc System Works 所有，请勿分发

## 一、怎么装（Windows，免费 Apple ID）

1. 下载未签名 IPA：[Releases](https://github.com/chenweitian423/dd2-hd/releases) 里的 `DD2HD-unsigned.ipa`（或 Actions 最近一次成功构建的 artifact）。
2. Windows 安装 [Sideloadly](https://sideloadly.io/)，数据线连 iPhone 并「信任此电脑」。
3. 把 IPA 拖进 Sideloadly，填 Apple ID，点 Start，按提示完成双重认证。
4. iPhone「设置 → 通用 → VPN与设备管理」信任证书后启动。
5. 进游戏后点一下屏幕出声；横屏游玩。

## 二、注意事项

| 事项 | 说明 |
|---|---|
| 7 天掉签 | 免费 Apple ID 有效期 7 天；同 Bundle ID（`com.dd2hd.ios`）重签即可，设置/即时存档不丢 |
| 想自动续签 | AltStore + AltServer（同 Wi-Fi 自动重签），或 $99/年签 1 年 |
| 首次出声 | WebAudio 需一次用户手势；点一下屏幕/任意按键即可 |
| 没有菜单键 | 屏幕**左右边缘向内滑**（上半屏）= 打开/关闭设置菜单，等同 `Esc` |
| 存档 | 即时存档写 `localStorage`（约 1.2–1.6 MB JSON），重签同 ID 保留；重置游戏才能清空进度 |
| 内存 | 单条 4:3 画面 + 3 个 FBO，iPhone 11 及以上稳；WebContent 被系统回收会自动重载页面 |
| 版权 | ROM 为自备的《双截龙 II》FC 卡带 dump，仅自签自玩 |

## 三、操作

| 输入 | 映射 |
|---|---|
| 触屏 | 左下虚拟摇杆（八向）；右下 B（左黄）/ A（右红）；左侧功能键 SELECT / START；左上「菜单」 |
| 键盘 | 方向键 / WASD；`J`/`Z`=B，`K`/`X`/空格=A；`Enter`=START；`Shift`=SELECT；`Esc`=菜单 |
| 手柄 | 标准映射：A/X→NES A，B/Y→NES B，Back→SELECT，Start→START，十字键/左摇杆→方向 |

## 四、画面滤镜与设置

| 滤镜 | 做法 |
|---|---|
| **HD-2D**（默认） | Catmull-Rom 双三次放大 + 反振铃 → 高光阈值泛光（1/4 降采样 + 双向高斯）→ 冷暖分层调色（提饱和/对比/冷暗部/暖高光）→ 暗角 |
| 像素 | 原始 256×240 最近邻点对点，无任何后期 |
| CRT | 最近邻 + 显像管桶形 + 扫描线 + 荫罩 + 轻微色散 + 泛光 |

音效增强（开/关）：高通 → 低架 +3 dB@170Hz → 高架 −2 dB@6.8kHz → 压缩器 → 干声 + 短房间混响（合成 IR 0.85 s）。只是音色润色，**不是重新编曲**——FC 原声无法凭空变出编曲版。

## 五、怎么重新构建 / 换 ROM

```bash
# 云端（Windows 友好）：push 后 Actions 自动出未签名 IPA；打 tag 发 Release
git tag v1.0-ios.2 && git push origin v1.0-ios.2

# 本地 macOS（有 Xcode 命令行工具即可，无 .xcodeproj）
bash scripts/build.sh      # 产物 dist/DD2HD-unsigned.ipa

# 本地预览（任意系统，Node/Chrome 非必需）
python -m http.server 18080 --directory web   # 然后浏览器打开 http://127.0.0.1:18080/
```

换 ROM：把新的 iNES `.nes` 放到 `web/rom/dd2.nes`（或改 `engine.js` 的 `ROM_URL`）即可，引擎与 ROM 无关，mapper 支持范围由 jsnes 决定。

## 目录

| 路径 | 说明 |
|---|---|
| `web/index.html` `style.css` | 页面、HUD、虚拟手柄、设置面板、加载页 |
| `web/engine.js` | 模拟器驱动 + WebGL2 HD-2D 管线 + WebAudio + 输入 + 存读档 |
| `web/jsnes.min.js` | jsnes 1.2.1（MIT，`web/jsnes.LICENSE.txt`） |
| `web/rom/dd2.nes` | 双截龙 II ROM |
| `Sources/` | WKWebView 壳 + 127.0.0.1 静态服务 |
| `Resources/Info.plist` 图标 | 横屏/全屏/120 Hz/本地网络；图标截自标题画面 |
| `scripts/` `.github/workflows/` | `swiftc` 直编 + IPA + 模拟器冒烟 |
| `tools/preview.py` `preview2.py` | 无头 Chromium 预览/冒烟脚本（开发用） |
| `docs/ENGINE.md` | 渲染管线、协议、验证记录（内部） |
