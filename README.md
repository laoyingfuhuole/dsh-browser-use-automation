# dsh-browser-use-automation

DeepSeek Harness 的后台浏览器自动化插件。模型用 Playwright 驱动本机 Google Chrome，每个对话拥有自己的窗口和标签页，各对话默认共享网站登录。首次打开页面才启动浏览器，空会话查询标签、请求或下载时无需启动。

## 1.1.1 升级说明

- 关闭或重置对话时，插件会保留在专用 Chrome 中手动另开的窗口，以及已移出任务窗口的标签。退出 Chrome 或重载插件前仍请保存草稿。
- 页面加载或脚本长时间无响应时，插件会取消该标签排队中的操作。其他标签可以继续工作。脚本超时后仍可能修改页面，请先用 `browser_use_state` 检查，避免重复提交。
- 扩展 DSH 预发布版本兼容范围，修复首次启动的超时计算和工具卸载时的错误处理。升级后无需修改 1.1.0 的配置。

### 从 1.1.0 之前的版本升级

- **所有窗口模式都只支持 Google Chrome。** Windows 找不到 Chrome 时会提示安装，不再自动切换到 Edge。原来指定了 `msedge` 的用户，请移除核心配置 `channel` 或环境变量 `BROWSER_USE_CHANNEL`，或将它改成 `chrome` 后重载。自定义浏览器路径也请改为 Chrome。
- 已有的 Chrome 专用资料可以继续使用。插件不会读取、迁移或删除旧的 `playwright/msedge` 资料。曾用 Edge 登录或在 Windows 上只设置过自定义浏览器路径的用户，可能需要在 Chrome 里重新登录一次。
- 默认仍在无界面模式下工作。想从程序坞或任务栏接手原网页，可启用实验性原生后台窗口。共享模式下通过工具关闭最后一个窗口后，浏览器进程默认保留 10 秒，方便下一次启动。

## 安装和升级

在 dshmarket 的原条目安装或更新 `dsh-browser-use-automation`。使用 CLI 时指定需要安装的 profile，例如 `dsh plugin --profile web add dsh-browser-use-automation`。如需从本地安装，可将命令末尾的包名替换为下载的 `.tgz` 绝对路径，然后重载相应的 DSH profile。[npm 安装包](https://www.npmjs.com/package/dsh-browser-use-automation) · [GitHub Release](https://github.com/laoyingfuhuole/dsh-browser-use-automation/releases/latest)

插件支持从 DSH 0.1.1-rc.2 到 0.4 系列的宿主，预发布版本以 [package.json](package.json) 逐个声明的补丁版本范围为准。宿主及两个 SDK 的版本范围保持一致。最低需要 Node.js 22.19。使用 CLI 时还要满足宿主的 Node.js 要求，例如 DSH 0.3.0-rc.3 需要 `^24.22.3 || >=26.13.1`。桌面版自带运行环境。

安装前请确认本机已有 [Google Chrome](https://www.google.com/chrome/)。插件的运行依赖只有 `playwright-core`，安装及更新插件无需下载浏览器。

**从 0.9.0 升级**前请结束正在运行的网页任务。升级后第一次访问需要账号的网站，请在插件专用的 Chrome 资料中登录一次，之后新对话可复用。旧 Electron 登录资料、下载的运行时都保留在磁盘原处。需要原版 Dock 窗口或通知、剪贴板逐次授权时，可从原包切回 0.9.0 并重载。旧的 `ELECTRON_PATH` 和 `BROWSER_USE_BACKEND` 配置在 1.0 中不再参与浏览器选择。[0.9.0 说明](https://github.com/laoyingfuhuole/dsh-browser-use-automation/blob/v0.9.0/README.md)

## 浏览器、窗口与登录

| 配置 | 行为 |
| --- | --- |
| 默认 | 无界面运行。每个对话首次操作时分配独立窗口，窗口内可开多个标签。默认共用持久登录资料，退出账号会影响使用同一资料的对话。 |
| `BROWSER_USE_WINDOW_MODE=native` | 实验性原生后台窗口。macOS 和 Windows 上的 Chrome 直接创建最小化窗口，可从程序坞或任务栏恢复。也可在核心组件设置 `windowMode: native`。 |
| `BROWSER_USE_NATIVE_IDLE_MS` | 在原生模式下共享登录时生效。工具关闭最后一扇窗口后，空进程默认保留 10000 毫秒，供同一 DSH 实例中的下一次访问复用。设为 0 可立即退出。 |
| `BROWSER_USE_HEADLESS=0` | 使用原生可见窗口、地址栏和标签栏，适合手动或扫码登录。也可在核心组件配置 `headless: false`。可见模式启动窗口或切换标签时可能切到前台。 |
| `BROWSER_USE_CHANNEL=chrome` | 默认值，通常无需设置。核心组件的 `channel` 配置优先。 |
| `BROWSER_USE_EXECUTABLE_PATH` | 指定非标准安装的 Chrome 可执行文件绝对路径。Windows 使用 `chrome.exe`，macOS 使用应用包内的 `Contents/MacOS/Google Chrome`。 |
| `BROWSER_USE_SESSION_MODE` | `shared` 默认共享登录，`conversation` 按对话持久保存登录，`isolated` 每个对话使用临时资料，关闭或重置后新任务使用全新资料，原临时资料随对应浏览器进程退出而清除。 |

在启动 DSH 时传入环境变量。用可见模式完成登录、关闭插件浏览器后，切回无界面模式即可继续使用同一账号。共享资料位于 `$DSH_HOME/browser-use/playwright/chrome/shared`，`DSH_HOME` 默认为 `~/.dsh`。可用 `BROWSER_USE_USER_DATA_DIR` 指定专用资料根目录。关闭或重置只影响发起操作的对话，其他对话的页面和草稿可继续使用。

## 从程序坞或任务栏接手原生窗口（实验性）

启动 DSH 前设置 `BROWSER_USE_WINDOW_MODE=native`，或在核心组件设置 `windowMode: native`。可选值还有 `headless` 和 `visible`。组件的 `windowMode` 优先于环境变量，显式窗口模式优先于旧的 `headless` 开关。未配置时保留原有默认行为。

1. 告诉模型「填写完成后留给我审核，不要提交」。工具会选中目标标签并暂停该对话，不生成审核链接。
2. 从 Windows 任务栏或 Mac 程序坞按标题找到最小化的浏览器窗口。可使用原生地址栏和所有标签页，手动修改直接作用于网页。不要关闭仍需保留的标签。
3. 看完后再次最小化原窗口（Mac 可按 ⌘M），再告诉模型下一步。切换到其他应用不会解除暂停。重新最小化只结束交接，不代表批准提交。模型应重新获取快照。

在插件专用 Chrome 中，按 ⌘N（Windows 为 Ctrl+N）另开的独立窗口会保留。关闭或重置任务时，插件只清理能确认仍在原任务窗口里的页面。拖到其他窗口的标签和创建过程中已经跳转、无法核实归属的页面会保留。按 ⌘T 或 Ctrl+T 在任务窗口内新增的标签仍属于任务。独立窗口与原任务共用该浏览器的登录资料，新的自动化任务不会接管其中的草稿。

手动关闭最后一个窗口且已没有其他任务时，插件会立即退出该 Chrome 进程。模型通过关闭工具释放最后一个窗口、且没有其他任务或页面时，原生共享模式默认保留空进程 10 秒。退出 Chrome、停用或重载插件核心仍可能关闭全部插件窗口，请提前保存工作。

原生模式使用插件专用浏览器资料。它通过 Playwright 私有管道加载随包的窗口辅助扩展，使用 Chrome 的标签 API 在不激活整扇窗口的情况下切换标签。扩展没有网站权限、网页注入脚本或对外消息接口。需要浏览器允许通过管道加载本地扩展，受管理设备可能禁用此能力。失败时不会退回到主动弹出窗口。

在 macOS 和 Windows 上，原生模式沿用 Chrome 记住的窗口尺寸，启动时不指定 `width` 和 `height`，以免浏览器覆盖初始最小化状态。插件会先确认窗口已最小化，再访问目标网页。共享进程不会向新对话转交旧标签或未提交的草稿。空进程在保留期间仍占用内存。重置活动对话、退出浏览器或停用核心不会启动新的保留计时。

进入网页后，从程序坞或任务栏恢复窗口会暂停自动化，插件不会把窗口自动收回。

在 Windows 上，如果最小化启动时网页可用区域过小，插件会暂时为网页提供可操作的渲染尺寸（默认 1400 × 900），从任务栏恢复窗口时改回实际尺寸。网站另开的弹窗和系统对话框仍可能影响前台，Windows 任务栏体验尚待实机验证。需要全程无界面时保留默认模式。

Windows 关闭最后一个窗口时，浏览器可能清除仅在本次会话有效的 Cookie，即使进程仍在复用。持久登录按网站设定的有效期保留。需要继续使用临时登录时，请保留至少一个对话窗口。插件不会复制或延长 Cookie 的有效期。

Windows 原生窗口最小化时，浏览器可能没有可截图的显示画面，恢复后再次最小化也可能遇到这种情况。插件会优先检查单个绘制层能否覆盖完整视口，已恢复原生尺寸时也可以尝试浏览器截图。含 iframe、多个图层或滚动长页等情况可能无法截图，插件会提示使用网页快照或正文读取，并保留窗口的最小化状态。需要稳定截图的任务请使用默认无界面模式。

## 无界面模式下的人工审核

可以直接对模型说「把表格填好，先不要提交，留给我人工审核」。保持默认无界面模式即可。普通任务不启动审核服务，也不会自动打开审核页。

1. 模型在提交前调用 `browser_use_review`，把本机链接发回当前对话。插件保留原标签页里的输入、滚动位置和登录状态，暂停该对话的自动操作。其他对话可继续工作。
2. 在运行 DSH 的电脑上打开完整链接，先看只读实时画面。确认顶部显示的网站来源，点「接手操作」后可点击、滚动、输入、粘贴文字或亲自提交。操作直接作用于原网页。页面跳转后需重新接手，网页弹框和文件请求仍由 DSH 处理。
3. 点「结束审核」撤销链接并保留页面。此操作本身不会提交表单，也不代表批准后续操作。要让模型继续工作，请告诉它下一步怎么做。模型需要重新获取页面快照。

链接仅监听 `127.0.0.1`，自生成起 30 分钟有效。**请勿转发链接**，本机拿到完整链接的人可抢先使用。首次打开后链接即被兑换，可以刷新当前审核页。直接关掉审核页会保留暂停状态，可请模型取消审核并在 DSH 确认，或等到期后重新申请。关闭原标签、停用基础组件、退出或重载插件会结束审核。

审核页只展示和操作指定标签页的网页内容，不提供原生浏览器地址栏或切换标签。网页自己的脚本、登录时效、倒计时和自动保存仍会继续。需要查看固定时刻的画面时，可另外要求截图。

## 模型如何使用

打开、后退及刷新都会返回快照，模型可直接使用快照中的 ref。指定 `tabId` 时，工具在一次调用内选中该标签并操作。例如在 A 填表、到 B 查资料时，先对 B 调用读取，再对 A 传 `tabId` 和 A 的输入框 ref 继续填写。省略 `tabId` 会沿用当前标签。同一对话的页面操作按顺序执行，独立窗口可以并行。对正在等待审批的页面，可直接查询请求和下载。

正文读取支持选择器、长度预算和 `nextCursor`，适合长页面。范围快照和 `includeSelectors: false` 可减少模型收到的内容。输入有 `human` 和 `fast` 两种模式，都会在光标处输入或替换选区。导航或重新快照会使旧 ref 失效。输入取消后应先检查实际内容，再决定是否继续。

打开页面超过 15 秒，刷新或后退超过 10 秒时，工具会先报告超时。若新文档已出现，可以检查状态、截图、获取快照和读取正文。内容可能不完整。点击、输入、脚本和后续导航会继续排队，其他标签可正常使用。

从导航开始算起，满 30 秒仍未加载完成时，插件会取消该标签排队中的操作，清除旧 ref，并在能确认仍由自动化控制时尝试停止加载。此时可能仍停留在原网页，或只加载了新网页的一部分。收到 `NAVIGATION_TIMEOUT` 后，先用 `browser_use_state` 或 `browser_use_snapshot` 核对页面，再决定是否继续。

`browser_use_eval` 和 `browser_use_assert` 的脚本从实际执行开始最多等待 30 秒。`TOOL_TIMEOUT` 表示包含启动和排队的总预算已用完，提示会说明脚本是否已经发出。`SCRIPT_TIMEOUT` 表示脚本自身到达执行上限。已发出的脚本仍可能修改页面，不要自动重试。被取消的排队操作不会在恢复后补执行。

取消后 2 秒脚本仍未结束时，原标签只允许通过 `browser_use_state` 限时查看页面状态。`scriptPending: true` 表示这只是临时预览。脚本结束后要重新查询状态或获取快照，才能继续填写或提交。如果预览也无响应，工具会报告 `TAB_UNRESPONSIVE`。可切换或新建标签继续工作。插件不会自动刷新或关闭原标签。

首次调用为启动浏览器额外预留 30 秒，Chrome 启动本身限时 25 秒。例如打开页面的工具总预算首次为 90 秒，后续为 60 秒。宿主或用户可提前取消，页面加载和脚本执行各自的时限保持不变。

快照和正文读取以顶层文档为范围。截图输出 JPEG 文件，PDF 导出当前页面。截图目录可在核心组件指定 `screenshotDir`，窗口尺寸可通过 `width` 和 `height` 设置，默认 1400 × 900。

## 工具与组件

| 组件 | 配置行 ID / 模块入口 | 内容 |
| --- | --- | --- |
| 后台浏览器核心 | `dsh-browser-use-automation` / 包根入口 | 提供浏览器实例、对话窗口、操作队列与请求处理，不直接注册工具 |
| 基础网页操作 | `browser-use-basic` / `dsh-browser-use-automation/basic` | tabs、review、open、snapshot、click、hover、type、insert_text、scroll、key、screenshot、wait、assert、state、back、reload、close、reset |
| 正文读取 | `browser-use-read` / `dsh-browser-use-automation/read` | read，包括区域读取、预算和游标续读 |
| 文件与 PDF 导出 | `browser-use-files` / `dsh-browser-use-automation/files` | downloads、upload、pdf；上传还需网页请求处理组件 |
| 网页请求处理 | `browser-use-requests` / `dsh-browser-use-automation/requests` | requests、respond；通过 DSH 主对话逐次审核 |
| 高级 JavaScript | `browser-use-eval` / `dsh-browser-use-automation/eval` | 仅向模型直接暴露 eval |

每个组件可在 DSH 插件页独立启停。工具组关闭时会撤销该组工具和提示，并取消待处理的调用。关闭核心会释放浏览器。通过 bundle 安装能加载表中的全部六个组件。[组件清单](cordis.patch.yml)

DSH 0.3 的 Native 模式直接列出浏览器工具，PTC 模式通过 `run_code` 调用同一组工具。插件按当前智能体可用的工具提供使用说明。当前智能体无法使用任何浏览器工具时，浏览器提示词会自动隐藏。

| 工具 | 用途 |
| --- | --- |
| `browser_use_tabs` | 用 `list` 查看标签 ID、标题、地址和当前页，用 `new` 新建空白页，用 `select` 或 `close` 操作指定标签 |
| `browser_use_review` | 按需交出一个已有的无界面网页，默认 `start` 可指定 `tabId`，`cancel` 经 DSH 确认后撤销审核 |
| `browser_use_open` | 打开 HTTP、HTTPS 或 `data:` 地址并返回快照。人工审核只支持 HTTP 和 HTTPS 页面 |
| `browser_use_snapshot` | 返回编号的可交互元素，可限定区域、数量及 selector 展示 |
| `browser_use_click` | 按快照 ref 执行真实鼠标点击 |
| `browser_use_hover` | 按 ref 悬停，只移动页面指针、不点击 |
| `browser_use_scroll` | 默认向下滚动 600 个 CSS 像素。`deltaX` 和 `deltaY` 不能同时为 0。只想横向滚动时，设置非零的 `deltaX` 并将 `deltaY` 设为 0 |
| `browser_use_key` | 发送受限功能键与修饰键组合，并尝试释放按下的键 |
| `browser_use_type` | 聚焦 ref 元素，在光标处输入或替换选中文字，支持 human / fast 模式 |
| `browser_use_insert_text` | 向当前聚焦的可编辑区域派发文本；缺少可编辑焦点时报错，无需快照 ref |
| `browser_use_screenshot` | 保存 JPEG 并返回路径 |
| `browser_use_downloads` | 查询本对话后台下载的保存路径、进度和最终状态 |
| `browser_use_requests` | 查看本对话待处理的网页弹框、文件选择和打印请求 |
| `browser_use_respond` | 拒绝请求，或经 DSH 主对话反问后接受网页弹框与离页确认 |
| `browser_use_upload` | 经主对话明确授权后，向待处理的 HTML 文件选择器提供指定文件 |
| `browser_use_pdf` | 后台导出当前页面为 PDF，不调用实体打印机或系统打印框 |
| `browser_use_eval` | 执行页面 JavaScript |
| `browser_use_wait` | 省略所有条件时只等待页面加载。提供的 URL 前缀、选择器和正文条件必须全部满足。空字符串、纯空白和无效选择器会报错，有效条件超时返回 `ready: false` |
| `browser_use_assert` | 校验选择器、文本、URL 或 JS 真值。异步表达式按 Promise 的完成值判断，拒绝时断言失败 |
| `browser_use_state` | URL、标题、readyState、首段可见文本 |
| `browser_use_read` | 读取顶层页面或 CSS 区域的渲染文本，支持长度预算、截断提示和 nextCursor 续读，不刷新 ref |
| `browser_use_back` / `browser_use_reload` | 后退 / 刷新 |
| `browser_use_close` | 关闭当前对话窗口，不影响其他对话 |
| `browser_use_reset` | 经用户确认后，关闭当前对话的全部页面；共享登录数据保留 |

`browser_use_hover` 接收最新快照的 `ref`，复用目标可见性、遮挡和真实 DOM 节点校验，必要时滚动到目标，再发送一次 CDP `mouseMoved`。不发送按下/释放事件，不激活原生窗口、不刷新 refs、不固定等待或自动点击。返回 `dispatched`、`ref` 和视口坐标，只证明移动事件已派发，不证明菜单或 tooltip 已出现。建议流程：snapshot → hover → wait（等待选择器/文本）→ 新 snapshot → 点击展开的控件。悬停可能触发网站请求或页面变化，取消不撤销已派发事件；过期或跨对话 ref 明确报错，不猜测替代节点。本版与点击一样仅支持现有快照能识别的目标，不提供任意坐标、iframe 或 Shadow DOM 定位。

## 网页请求与文件

网页弹框和离页确认由发起请求的对话处理。使用 `browser_use_requests` 查看来源和内容，`browser_use_respond` 在接受前请求 DSH 主对话审批。上传需要同时启用文件和网页请求组件，用户须批准实际接收文件的页面和具体路径。动态创建、尚未插入页面的文件输入框也可以上传。插件在审批前和派发前核对原始输入框，已失效的目标会从待处理列表移除。浏览器权限默认拒绝，包括定位、通知和剪贴板。网页打印可导出 PDF，File System Access 选择器报告为不支持。

下载按来源对话归属，默认保存在 `$DSH_HOME/browser-use/downloads`。用 `browser_use_downloads` 查询，完成后使用返回的路径。超长文件名按 180 个 UTF-8 字节截短，优先保留最后一个扩展名。可用 `BROWSER_USE_DOWNLOAD_DIR` 指定绝对目录。单文件默认上限 256 MiB，最多同时 4 个，目录预算 2 GiB。对应配置为 `BROWSER_USE_DOWNLOAD_MAX_FILE_BYTES`、`BROWSER_USE_DOWNLOAD_MAX_CONCURRENT`、`BROWSER_USE_DOWNLOAD_MAX_DIRECTORY_BYTES`。

## 开发验证与发布

```sh
npm install --ignore-scripts --no-package-lock
npm test
npm run check:syntax
npm run check:release
npm run smoke:playwright
```

本地冒烟测试使用临时资料和本机 HTTP 页面。运行 `npm run smoke:native` 可验证原生模式的标签切换、输入、审核、5 秒热重开和三次空闲退出后的冷启动。Windows 可用 `.\scripts\check-native-focus.ps1 .` 运行同一测试并监测前台进程。macOS 可运行 `swift scripts/check-playwright-focus.swift` 同时监测前台激活。两个脚本都支持传入已安装插件的目录，验证实际交付的包。脚本需要宿主的 DSH peer 依赖。

修改发布文件后执行 `npm run prepare:release`，将完整性清单随代码提交。CI 只打包一次，随后在 macOS 和 Windows 安装同一个 tarball，使用 Chrome 验证全部 25 个工具。Windows 实机验收时请用此包检查共享登录、双窗口并行输入、下载归属和后台焦点。

发布正式版时，先将代码、版本号和完整性清单合并至 `main`，再打与版本号对应的 `vX.Y.Z` 标签。下载通过标签 CI 的 `tested-npm-tarball`。用同一个 `.tgz` 创建 GitHub Release 附件并执行 `npm publish <文件.tgz> --tag latest`。发布后检查 npm 的 `latest`、比较两份公开安装包的 SHA-256，再从原 dshmarket 条目验证升级。可用 `gh attestation verify <文件.tgz> --repo laoyingfuhuole/dsh-browser-use-automation` 核验标签构建来源。

在安装目录执行 `npm run check:install -- --self --json` 可检查声明的包文件。从源码 checkout 执行 `npm run check:install -- <已安装插件目录> --json` 可比较两份内容。插件在加载和浏览器冷启动时核对运行文件的 SHA-256，市场更新时如遇混装会提示完整重装和重载。

## 许可证

[MIT](LICENSE)
