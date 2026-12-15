# SillyTavern R6.3

基于 [SillyTavern 1.19.1](https://github.com/SillyTavern/SillyTavern/tree/82b64a45c34facbc98ff4b9f33c067d3ccab6a17) 的非官方修改版。2026-12-15 整理，主要改善打开酒馆和长对话流式输出时的体验。[安卓版本](https://github.com/qiuqing005/SillyDroid-R6) 单独维护。

[下载 R6.3 网页版和校验文件](https://github.com/qiuqing005/SillyTavern-R6/releases/tag/v6.3.0)

## 改了什么

- R6.3 减少流式事件解析、Markdown 修复和段落更新的重复工作。关闭平滑流式时按原顺序交付数据，开启时在新数据或结束信号到达后追赶积压。保留原有刷新设置和插件回调。仅在开启事件追踪时记录逐包调试信息。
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
