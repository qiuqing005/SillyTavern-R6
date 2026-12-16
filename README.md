# SillyTavern R6.4

基于 [SillyTavern 1.19.1](https://github.com/SillyTavern/SillyTavern/tree/82b64a45c34facbc98ff4b9f33c067d3ccab6a17) 的非官方修改版。2026-12-16 更新，主要改善打开酒馆和长对话流式输出时的体验。[安卓版本](https://github.com/qiuqing005/SillyDroid-R6) 单独维护。

[下载 R6.4 网页版和校验文件](https://github.com/qiuqing005/SillyTavern-R6/releases/tag/v6.4.0)

## 启动性能

同一份 240 条聊天记录，从页面导航开始计时。就绪时间取聊天读取、聊天加载事件和应用初始化全部完成的时刻。各组为 3 次独立测试的中位数，单位为秒。

| 版本 | 首批显示 | 桌面可输入 | 桌面就绪 | 手机模拟可输入 | 手机模拟就绪 |
|---|---:|---:|---:|---:|---:|
| 官方 1.19.1 | 240 条 | 5.57 | 10.25 | 5.28 | 10.07 |
| R6.3 | 240 条 | 0.90 | 7.89 | 0.90 | 8.12 |
| **R6.4 默认** | 240 条 | 0.75 | **4.47** | 0.67 | **4.13** |
| **R6.4 渐进** | 30 条 | 0.74 | **2.48** | 0.76 | **2.46** |

默认模式按账号原有条数恢复。显示全部 240 条时，就绪耗时比官版减少 **56.4%（桌面）和 59.0%（手机模拟）**。在“聊天/消息处理”中开启“渐进恢复聊天记录（每次 30 条）”后，全部历史仍在内存，向上滚动时补页。使用依赖完整页面的扩展时建议保留默认模式。

本机无头 Chrome，桌面 1365 × 860，手机 390 × 844 触控模拟，手机端运行安卓内置服务。每轮使用新账号和浏览器上下文，预热 `lib.js`，启用 NVWA 液态玻璃与另外五个扩展。结果不含公网往返、安卓原生冷启动、后续补页或模型响应。真机和不同插件组合的耗时会有差异。

<details>
<summary>长回复流式实测</summary>

关闭平滑流式，刷新设置为 30 FPS。每组各 1 次，模拟上游约 6 秒发出 4800 个事件，共 48000 个字符。下表给出上游发完后到各阶段的延迟，单位为毫秒。

| R6.4 | 最后事件 | 正文写入页面 | 下一帧回调 | 生成流程返回 |
|---|---:|---:|---:|---:|
| 桌面默认 | 40.3 | 70.5 | 222.7 | 343.5 |
| 手机模拟默认 | 2.0 | 35.6 | 215.0 | 329.7 |
| 桌面渐进 | 0.8 | 26.6 | 134.1 | 250.6 |
| 手机模拟渐进 | 1.8 | 29.4 | 200.1 | 473.9 |

四组的事件顺序、最终正文、页面文本和保存回读均通过核对。帧回调与屏幕实际显示时间有差异。

</details>

## 改了什么

- R6.4 将背景索引移到后台，合并分词请求，预加载已知扩展的依赖，减少历史消息重复布局。可选渐进模式会为已识别的模板和世界书渲染钩子保留原有加载范围。
- 减少流式事件解析、Markdown 修复和段落更新的重复工作。关闭平滑流式时按原顺序交付数据，开启时在新数据或结束信号到达后追赶积压。保留原有刷新设置和插件回调。仅在开启事件追踪时记录逐包调试信息。
- 启动时按当前账号读取服务端设置，优先加载所选背景、主题和输入框。可以提前打字，发送仍等初始化完成。设置并发写入发生冲突时会阻止旧页面覆盖新内容。
- 构建脚本预处理核心样式、模板和模块。运行时校验内容指纹，保留扩展加载路径。更新前端源码后请重新生成启动包。
- 长回复会复用未变化的普通段落，保留正则、Markdown、净化和格式化钩子。复杂内容回到常规渲染，结束时完整格式化并保存。阅读历史时保留滚动位置。
- 支持可选的 NVWA 液态玻璃适配。默认不附带该插件、字体、壁纸或任何私人配置。没有经过指纹匹配的资源时使用常规加载。

## 本地运行

使用 Node.js 22.19 或兼容的较新版本、npm 10 和 Git。建议先在独立目录运行。迁移前请备份自己的数据、配置和插件。

```sh
git clone https://github.com/qiuqing005/SillyTavern-R6.git
cd SillyTavern-R6
npm ci --omit=dev --ignore-scripts
npm ci --prefix tools/startup-pack
node tools/startup-pack/build.mjs
```

Linux 或 macOS 运行 `SILLYTAVERN_STARTUP_PACK=1 node server.js --browserLaunchEnabled=false`。PowerShell 可执行以下两行。

```powershell
$env:SILLYTAVERN_STARTUP_PACK = '1'
node server.js --browserLaunchEnabled=false
```

打开 <http://127.0.0.1:8000/>。将 `SILLYTAVERN_STARTUP_PACK` 设为 `0` 并重启可切回常规启动路径，流式修改仍然生效。默认设置面向本地使用。模型连接请参阅 [SillyTavern 文档](https://docs.sillytavern.app/)。

## 测试

在仓库根目录执行。第二条命令需要本机安装 Chrome，使用独立临时账号和模拟流式响应，无需模型密钥。结果保存在 `test-results/`。

```sh
node --test "tests/*.test.mjs"
node tools/startup-pack/sillytavern-stream.cjs --plain --history=240 --size=48000
```

`--mobile` 模拟手机视口，`--scroll=resume` 检查恢复跟随，`--compat` 检查格式化钩子和节点替换。性能阈值受设备、浏览器和后台负载影响。单次通过无法保证每个第三方插件组合都兼容。

## 可选资源

需要复现 NVWA 相关测试时，将自行取得的 [NVWA-Liquid-Glass](https://github.com/jjing8235-afk/NVWA-Liquid-Glass) 完整目录放在 `fixtures/NVWA-Liquid-Glass/`。适配目标为 2.0.7 的特定文件集，校验以实际字节为准。壁纸编码需要带 libwebp 的 FFmpeg，编码结果也需匹配。请勿通过改写哈希绕过检查。

```sh
node tools/startup-pack/build-nvwa.mjs
node tools/startup-pack/build-wallpaper.mjs
node --test "tests/*.test.mjs"
node tools/startup-pack/sillytavern-stream.cjs --history=240 --size=48000
```

缺少可选素材和构建产物时，四项相关测试跳过。`fixtures/` 仅用于构建和测试，实际使用仍需在酒馆中安装并启用插件。

## 许可与来源

本仓库依照 [GNU AGPL-3.0](LICENSE) 发布。版权归 SillyTavern 贡献者及相应修改者所有，第三方资源沿用各自条款。本版本的源码入口位于欢迎面板。继续修改并提供网络服务时，请向用户提供实际运行版本的对应源码。上游项目见 [SillyTavern/SillyTavern](https://github.com/SillyTavern/SillyTavern)。
