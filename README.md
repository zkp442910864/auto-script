# 发货自动化控制台

统一操作 `login-auto`（登录与前置准备）、`shipping-auto`（创建发货单）和 `packing-auto`（装箱发货）。
提供快照、测试演练、正式执行、实时日志、截图预览和日志下载。

本项目同时附带桌面壳（Tauri 2，位于 `tauri2/`），可打成 macOS / Windows 安装包，双击即用：自动检查环境、拉取业务代码、安装依赖、启动本地服务，就绪后在界面点「在浏览器中打开」进入控制台。壳的用法与排查见 [`tauri2/docs.md`](tauri2/docs.md)。

### 备货单合规异常处理（可选）

在「创建发货单」中展开「商品合规异常处理」，选择一张 JPG/PNG 标签图，填写商品识别码并保存。配置保存在本机 `.web-runs/compliance.json`，删除图片立即生效。两个前置步骤共用同一份配置。启用前请核实图片、识别码、无需警示和各项第一条负责人及制造商信息均适用于本批商品。

批量加入发货台后按备货单号处理标签异常，删除已有主体标签图并上传指定图片。若识别提示未绑定土耳其负责人，编辑第一条合规信息并重试一次。缺少任一配置则跳过。最小执行每个前置步骤最多处理一单，测试及快照不提交。可运行 `node --test shipping-auto/compliance.test.js` 使用本地 Chrome 模拟验证。

## 启动

需要 Node.js 18+、本机已安装 Google Chrome。

```bash
# 在项目根目录，首次安装两套脚本的 playwright-core 依赖
npm run setup

# 启动 Web 控制台（Web 本身没有第三方依赖）
npm start
```

打开 <http://127.0.0.1:3000>。页面默认「优先使用用户浏览器，失败自动回退」；浏览器使用方式、检测按钮和准备步骤显示在三个流程上方。也可选「原来的独立 Chrome」，继续原有登录与执行流程。
关闭服务用 Ctrl+C。修改端口可设置环境变量 `PORT`，例如 macOS/Linux：`PORT=3100 npm start`；PowerShell：`$env:PORT=3100; npm start`。

## 使用用户浏览器（可选）

控制台优先连接 `127.0.0.1:9222` 的 Chrome 调试服务，可改为 1024–65535 的本机端口。只有执行时实际连接成功才会复用其登录状态；「检测用户浏览器」只检查调试服务，不判断店铺或登录是否有效。

1. 用下面的命令打开启用调试的 Chrome，首次在该窗口登录商家后台并选择店铺。后续仍使用同一用户目录，登录状态会保留。若该目录的窗口已在运行，请先关闭该窗口再用命令重开。
2. 在 Web 选择「优先使用用户浏览器」，填写与命令相同的端口，点击检测。
3. 先打开「登录与前置准备」检查页面；已有登录可留空账号密码，也可输入凭据并授权协议后自动登录。完成验证码和店铺选择后，点击「停止准备」，保留 Chrome 窗口。
4. 再使用创建发货单或装箱发货的快照、测试、正式执行。任务会新建标签页，结束或停止后保留窗口和页面。运行时请勿同时操作任务标签页。

macOS 终端：

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --user-data-dir="$HOME/.auto-user-chrome"
```

Windows PowerShell（如安装在其他位置，请替换 Chrome 程序路径）：

```powershell
& "$env:ProgramFiles\Google\Chrome\Application\chrome.exe" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 "--user-data-dir=$env:LOCALAPPDATA\AutoUserChrome"
```

Linux 终端：

```bash
google-chrome --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --user-data-dir="$HOME/.auto-user-chrome"
```

[Chrome 136 起要求调试时使用非默认用户目录](https://developer.chrome.com/blog/remote-debugging-port)，因此不能直接接管普通打开的日常 Chrome 窗口。这里连接的是用户按上述方式启动并登录的 Chrome，不会读取或复制日常浏览器的配置。

未开调试、端口不匹配、连接失败或无法新建任务标签页时，在业务开始前自动回退原来的独立 Chrome，共享 `shipping-auto/.pw-profile`。两种浏览器的登录状态分别保存；回退后如未登录，可先运行登录准备手动或自动登录。页面和日志显示本次实际方式及回退原因。任务开始后的页面错误或连接中断按原有错误处理，不自动重开浏览器或重跑业务。

Web 会记住当前控制台地址下的浏览器方式和端口。旧 API 请求未传新参数时仍使用独立方式；新参数在 `options` 内为 `{browserMode: 'auto'|'profile', browserPort: 9222}`。`GET /api/browser-check?port=9222` 检测选定本机端口，不接受远程地址。三个脚本的 CLI 默认行为不变，均可加 `--browser=auto --browser-port=9222`；发货、装箱原有显式 `--cdp=...` 保留，其连接失败仍报错。

## 操作含义

「登录与前置准备」使用独立脚本 `login-auto/index.js`。填写手机号或子账号邮箱、密码并勾选登录协议授权后，脚本会自动从扫码页切换到对应登录方式，填写并提交；验证码、店铺选择等步骤可在 Chrome 中手动完成。登录或页面加载失败时会保留窗口供手动继续。会话没有自动结束时间，也不会在登录成功后自动启动发货；请手动关闭 Chrome 或点击「停止准备」，释放登录配置后再运行后续流程。刷新或关闭控制台网页不会结束会话。

已保存浏览器登录信息时，账号密码框隐藏，按钮变为「打开页面」。只有观察到登录成功后才保存登录标记，Chrome 自动创建的 Cookie 数据库不算已登录；登录失效时会清除标记，结束准备后可重新填写账号密码。账号密码仅通过 IPC 交给本次登录子进程，不写入命令行、控制台状态或运行日志；后续复用 Chrome 配置保存的登录状态。

控制台会在输入、自动填充变更和提交时，将账号密码缓存到当前浏览器的 `localStorage`，刷新或重新打开同一地址后自动恢复。提交、运行结束和登录成功都不会清空这些输入。缓存只保存在当前浏览器、当前控制台地址；「清除登录信息」会同时删除缓存和清空输入框。登录协议授权不写入缓存。

原来的独立方式使用 Playwright 的 `launchPersistentContext`、`channel: chrome` 和有界面模式启动本机 Google Chrome，三个脚本统一使用 `shipping-auto/.pw-profile`，无需选择登录配置。每次任务各自启动 Chrome 窗口，登录状态共用；先结束登录准备以释放目录，再执行创建发货单或装箱。`node login-auto/index.js` 可单独打开准备会话；`node login-auto/index.js --probe` 按同样方式启动 Chrome，抓取扫码、手机号、邮箱登录页的截图和字段 JSON 到 `login-auto/shots/`，不输入账号或提交登录，完成后继续留窗。

| 流程 | 快照 | 测试 | 正式执行 |
| --- | --- | --- | --- |
| 创建发货单 | 执行 `probe`，抓取页面 DOM 和截图 | 执行 `--dry --debug --max-rounds=1`，验证页面操作，不提交数量和发货单 | 按指定数量与轮数真实修改、创建发货单 |
| 装箱发货 | 执行 `probe`，会勾选首行、打开抽屉并检查日期时间面板，不确认发货 | 执行 `--dry --debug --max-rounds=1`，演练流程，不确认发货 | 按箱数与轮数逐单确认发货 |

装箱自动复用前置登录保存的 `shipping-auto/.pw-profile` 登录状态。预约取货选择最近可选日期，时间优先 20:00；该时段不可选时回退最近可选时间。正式执行的轮数默认 200，测试固定只演练 1 轮。脚本步骤失败时仍可能以退出码 0 结束，因此页面显示 `EXIT 0` 只代表进程正常退出，业务结果请核对日志和截图。

装箱「测试」会实际勾选第一行、点击「批量装箱发货」、处理入口提醒，并填写箱数、物流与预约取货时间；完成提交前检查后，停在抽屉「确认发货」按钮前并保存 `dry-ready-*` 截图，不点击提交，也不触发提交后的二次确认。入口提醒出现时也会勾选「30天内不再提醒」；若平台提示发货/收货详细地址均相同，会点击「一起发货」，可能带入其他同地址单。测试只演练一轮，日志不计为真实发货成功。浏览器仍按原有方式清理，可在控制台查看最后一步截图。

执行过程中可点击日志区的「停止执行」，其他按钮和输入项禁用；停止会等待脚本和浏览器退出，已提交的业务操作不会撤销。后端全局锁同时拦截其他标签页的执行请求。页面刷新、关闭或短暂断网不终止正在运行的任务；SSE 重连后恢复当前任务和最近日志。任务正常结束、异常退出或启动失败后自动解除锁定。

页面展示最近 8 张截图，运行时每 5 秒更新。截图保存在各脚本 `shots/`，可点击查看原图。最新任务的完整日志可下载，所有任务日志保存在根目录 `.web-runs/*.log`；页面仅保留有限的最近输出，服务重启后不恢复运行状态和历史展示。不要在运行中重启服务；关闭服务会向脚本发送终止信号，并尽力关闭其浏览器。

控制台仅绑定本机 `127.0.0.1`，用于运行当前电脑上的脚本。独立方式下，Web 调用的快照、测试和正式执行会在完成后关闭浏览器，释放登录目录；登录准备和主动快照会持续保留窗口，直到用户关闭或停止。连接用户浏览器时，完成或停止仅断开连接，保留浏览器及其标签页。原有 `shipping-auto` 命令行行为保持不变，新增 `--close-browser` 参数可启用相同清理逻辑。

## 桌面壳（tauri2）

`tauri2/` 把本项目打包成桌面 App：双击启动，自动完成「检查环境 → 拉取业务代码 → 安装依赖 → 启动本地服务」，就绪后在壳的界面上点「在浏览器中打开」进入控制台。壳的界面没有设置项，仓库地址、分支、端口都写死在代码里。

- 安装包从 <https://github.com/zkp442910864/auto-script/releases> 下载：macOS 用 `macos-universal.dmg`（或 `macos-universal.app.zip`），Windows 用 `windows-x64-setup.exe`（`windows-x64.msi` 为尽力产出，可能没有）。只有改动涉及 `tauri2/` 时才会构建并自动发版。
- 首次启动：检测 Node.js（要求 18+，缺失时环境卡片里只有「安装 Node.js」一个按钮），把 `main` 分支的业务代码下载到应用数据目录下的 `business/`，执行 `npm run setup`，再启动本地服务做健康检查。之后每次启动复用已有代码与依赖，通常几秒就绪。
- 业务代码位置：macOS `~/Library/Application Support/com.koudouma.autoconsole/business`，Windows `%APPDATA%\com.koudouma.autoconsole\business`。顶栏「打开业务目录」可直接打开，同级的 `console.log` 是全部日志。
- 更新：点「检查更新」，比较的是根 `package.json` 的 `version`，不更换壳自身。覆盖更新不会动登录态、截图与运行日志，并在应用数据目录的 `backups/` 保留最近一次备份。
- 安装包未签名、未公证。macOS 提示「已损坏」时执行 `xattr -dr com.apple.quarantine "/Applications/发货控制台.app"`，或右键 →「打开」；Windows SmartScreen 提示时点「更多信息」→「仍要运行」。
- 要改壳本身（模块职责、前后端命令与事件契约、更新解压的安全约束、打包与发版），见 [`tauri2/docs.md`](tauri2/docs.md)。

## 开发与验证

```bash
npm run dev
npm test
npm run test:browser  # 独立临时 Chrome：CDP 连接、保留窗口、Web 桌面/移动端联调
npm run test:login  # 用本机 Chrome 对本地模拟登录页验证手机号/邮箱自动切换与提交
npm run test:packing  # 用本机 Chrome 对本地模拟页面验证装箱入口提醒与提交二次确认
```

测试使用模拟子进程验证日志、互斥、重连与错误恢复，不连接商家后台，也不执行真实订单。

```text
web/
  server.js          Node HTTP 服务、任务调度、SSE、日志和截图接口
  server.test.js     使用 node:test 的集成测试
  manual-snapshot.js 主动快照模式的 IPC 子进程
  public/            原生 HTML / CSS / JavaScript 控制台
shared/              浏览器会话共用逻辑与集成测试
shipping-auto/       原有创建发货单脚本及 docs.md
packing-auto/        原有装箱发货脚本及 docs.md
login-auto/          独立登录与前置准备脚本，复用现有 Playwright 依赖
tauri2/              Tauri 2 桌面壳及 docs.md
.githooks/           提交时自动递增版本号（bump-version.mjs、pre-commit）
.github/workflows/   CI：tauri2 变更即构建安装包并发布 Release
AGENT.md             项目与代理开发说明
```

页面所有「清除登录信息」按钮操作同一份项目共享 Chrome 登录配置及控制台本地账号密码缓存，清除后原方式的三个流程都需重新登录；不会删除用户浏览器的登录信息，如需清除请在其窗口中退出登录。清除前请关闭使用该配置的 Chrome 窗口，任务运行中不可清除。

## 主动快照（多步动态页面）

点击对应流程的「主动快照」，等待日志提示就绪，在 Chrome 中登录并手动操作到目标步骤。每次节点渲染完成后点击日志区的「抓取当前页面」，可以连续抓取弹窗、下拉面板和下一步页面。该模式只打开流程入口，不自动执行发货操作；手动操作仍按商家后台自身行为生效。

独立方式每次保存全部打开标签页的 PNG 和同名 JSON；用户浏览器方式仅保存本次任务标签页及其弹出页面的 PNG 和同名 JSON。JSON 包含页面 URL、抓取时间及各 frame 的当前 HTML。页面快照区可预览截图、下载 DOM，文件也保存在对应脚本的 `shots/` 下。跨多个页面的抓取按顺序执行，建议抓取期间暂停手动操作，完成后再进入下一步。点击「结束快照」关闭独立浏览器或断开用户浏览器连接，并释放任务锁；刷新控制台后仍可继续抓取。
