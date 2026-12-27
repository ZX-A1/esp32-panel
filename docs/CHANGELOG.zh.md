[English](CHANGELOG.md) | [中文](CHANGELOG.zh.md)

# 更新日志

## 0.17.8 — 2026-12-27

- 修复输出状态泄漏：关闭输出现在会清理 in-flight ACK 定时器和 lookahead；worker 处理中的旧帧在关闭输出、客户端断开或 screencast 重启后会被丢弃
- 加固帧 worker 错误处理（启动/stdin 错误会拒绝当前帧而不是让 panel 崩溃）
- `panel.set_viewport` 在 CDP 失败时返回错误而不是成功，保留 viewport 元数据，并使用配置的 CDP 超时；API 执行超时现在会传递 `api_timeout_ms`
- gateway：畸形的百分号编码 token 路由不再抛异常，非法数字配置安全回退，旧子进程退出不会删除新会话，resolution 代理在已发 header 后出错也安全处理
- 安全通道：分片的 HTTP body 会等完整后再返回；PANEL2 前缀检测会缓冲被拆分的 TCP 握手
- 修复通过 `src/app.mjs` 运行账号 CLI 时的根目录判断；ESP 输入辅助函数改用 cJSON 构造 JSON，正确转义引号和反斜杠
- 测试 37 个全部通过（新增 frame-output、viewport 失败、gateway 配置/路由、API 超时和分片 body 回归）；ESP probe 编译通过

## 0.17.7 — 2026-12-27

- 将可调默认参数补入 JSON：`panel.json` 增加 ACK 窗口、令牌桶上限、fixed FPS 绝对上限、ACK 超时下限、CDP 调用超时、API 超时和浏览器启动超时；新增 `gateway.json` 保存 `max_users`、`auth_token_ttl_sec` 和 `idle_timeout_sec`
- 代码默认值和 CLI 参数继续作为兜底/覆盖保留

## 0.17.6 — 2026-12-27

- 删除过时的命名视口预设（`presets.mjs`、`--preset`、gateway 的 `preset` 字段和 `/presets` 端点）
- 视口现在只通过版本化 `panel.set_viewport` API 控制；ESP 设置前浏览器使用自身默认视口

## 0.17.5 — 2026-12-27

- 浏览器层职责改为“浏览器生命周期管理与通信”
- 将 CDP API 表和执行器（`api.mjs`）以及浏览器启动/控制表加载器（`launch-profiles.mjs`）合并进 `browser.mjs`；两张配置表仍保持独立（`config/cdp-api.json` 与 `config/launch.json`）
- 更新 panel、gateway、测试和文档引用；34 个测试通过

## 0.17.4 — 2026-12-27

- PC 运行时代码拆出更清楚的三个部分：`frame-output.mjs` 管理帧 worker 和 fixed/ACK 输出管线；`browser.mjs` 管理浏览器启动与 CDP 连接；`panel.mjs` 保留 panel HTTP/WS、API/输入路由和生命周期，`gateway.mjs` 保留多账号转发
- 不改变协议或输出行为；34 个测试（含脏帧 ACK 超时回归）全部通过

## 0.17.3 — 2026-12-27

- 新增 `ack_timeout_fail_count`（默认 2）：连续脏矩形帧 ACK 超时后关闭图像输出并发送 `output_error` project 中断；任意收到的 `frame_ack` 会清零连续计数
- 单次脏矩形帧 ACK 超时仍然只移除该帧；heartbeat/full frame 的超时行为保持不变

## 0.17.2 — 2026-12-27

- 删除 Python 帧处理后备实现（`worker/panel_worker.py`、`worker/requirements.txt`）以及 `--compute`/`--python` 分支
- 帧处理现在固定使用原生 C worker；项目外集成测试直接运行默认路径，不再传 `--compute`

## 0.17.1 — 2026-12-27

- 用当前 C 源码重新编译 `worker/panel_worker.exe`；项目外集成测试改用 `--compute c`，33 个测试全部通过
- 更新 Windows 成品包，确保包内携带重编后的原生 worker

## 0.17.0 — 2026-12-27

- 重整仓库根目录，只保留 `README.md`、隐藏仓库元数据和文件夹
- PC 核心模块和 `package.json` 移入 `src/`；开发命令改为 `node src/panel.mjs`、`node src/gateway.mjs`
- 当前文档移入 `docs/`（`CHANGELOG*`、`CONTRIBUTING*`、`SECURITY*`、`THIRD_PARTY_NOTICES*`、`LICENSE`）
- 同步更新源码根路径判断、CDP API 配置查找、control CLI 导入、测试和构建脚本

## 0.16.1 — 2026-12-27

- 删除过期的 `docs/` 文档集，更新 README、CONTRIBUTING、SECURITY 和第三方声明，使其与当前实现一致
- 修正 README 的浏览器启动配置说明：改为 `config/launch.json` 的 `browser.launch` 完整 argv，不再写已删除的 `suffix_args`
- 删除遗留的本地忽略文件 `config/secret.json` 和过时的 `.gitignore` 规则
- 删除 PC 运行时和控制 CLI 中旧的 SEA 单文件打包兼容分支
- 将 probe + ST7701S LCD 示例及其构建/配置/烧录脚本移出项目；仓库现在只保留 `panel_client` ESP-IDF 组件

## 0.16.0 — 2026-12-27

- 版本化 API 改为数据表驱动：`config/cdp-api.json` 按 API 名称 → mode → 有序 CDP 消息组织，支持 `{{参数}}` 占位符、`save`/`extract`、`optional`、`send` 和最终 `result` 模板；`api.mjs` 变成通用执行器
- 浏览器控制改为完整命令表：`config/launch.json` 中 `browser.launch` → profile → 完整 argv 数组，支持 `{{browser}}`、`{{profile}}`、`{{url}}` 占位符；删除 `BASE_BROWSER_ARGS`、`suffix_args` 旧格式和 `profiles.<id>.args`
- `page.back`/`page.forward` 简化为 `Runtime.evaluate history.back()/forward()`；`page.stop` 保持 send 模式
- probe 增加 ST7701S LCD 驱动、本地 JPEG 解码/绘制、居中 240×427 半屏布局和 NVS session token 恢复；新增 `lcd`、`lcd-half` 视口预设
- 从仓库移除开发用构建脚本、测试、`package-lock.json`、devDependencies 和 `.github`；开发工具移到项目外
- 新增可直接运行的 Windows 成品压缩包和 README 中英文下载链接；仓库保留项目源码和运行时文件

## 0.15.0 — 2026-12-26

- `data_token` 和 `device_badge` 合并为一个 `session_token`
- `session_token`（32 字节随机）同时用于 PANEL2 数据连接和重连
- 删除 `--data-token-ttl`、`dataTokens` map、`issueDataToken` 和单独 badge hash
- ESP `panel_client` 只保存/发送 `session_token`，close/open 后保留用于重连
- `POST /t/<token>/session` 返回 `session_token`，不再返回 `data_token`/`device_badge`

## 0.14.0 — 2026-12-26

- 删除旧的逐帧 AES、`--app-crypto`、`appCrypto`、`seal/unseal` 和 panel/gateway 的 secret 处理
- `panel_client` 强制使用 PANEL2；删除逐帧解密路径和 secure 开关
- 删除 probe 的 Tailscale/MicroLink 传输、microlink 依赖和旧 demo 端点
- 删除 `tools/virtual-esp.*`（旧协议工具）
- probe 精简为 LAN + PANEL2；补充 ESP-IDF 组件显式依赖

## 0.13.1 — 2026-12-26

- 删除旧的明文 `/session` 和 `/panel?token=` 入口
- `/session`、`/session/close`、`/resolution` 和 `/panel` 现在必须走 PANEL2 和 `/t/<token>/...`
- `configure-probe.ps1` 增加 `-AuthToken`
- ESP32-S3 上板验证 PANEL2 安全握手和 PNL1 ACK

## 0.13.0 — 2026-12-26

- 新增可选的 PANEL2 PSK 安全传输，在 control/data 端口使用 AES-256-GCM 记录层
- 新增 `/t/<token>/session`、`/t/<token>/panel` 路由；URL token 只做 selector，创建会话前必须验证持有密钥
- 新增控制者维护的启动 profile（`GET /launch-profiles`、`POST /session.launch_profile`、`--launch-profile`）
- ESP `panel_client` 支持 `secure_transport`、`launch_profile` 和 PANEL2 记录层
- CDP 继续保持按 `id` 匹配请求/响应，不做 batch/按序匹配

## 0.12.1 — 2026-12-25

- 整理仓库文档，所有 Markdown 文件补充中英双语版本
- 新增文档索引和明确的语言切换导航
- 删除独立 `esp32-panel-client` 仓库；可复用组件继续留在本仓库

## 0.12.0 — 2026-12-20

- 恢复 `panel_client` 中可选的 AES-256-GCM 解密
- 使用 PSA HKDF-SHA256 + esp_aes_gcm；可解密 PNL1 和 INT1 载荷
- probe 可使用账号的 dataSecret 进行配置（`CONFIG_PROBE_DATA_SECRET`）
- `virtual-esp` 可通过 `--data-secret` / `--data-secret-file` 解密
- JSON 控制消息和 `/session` 仍为明文
## 0.11.0 — 2026-12-12

- 新增 `tools/virtual-esp.mjs`：本地虚拟 ESP，支持会话/badge、PNL1、ACK、JPEG 解码和重连
- 新增 `tools/virtual-esp.html`：本地 canvas 查看器，支持鼠标/键盘转发
- 移除了常规页面流程测试对硬件的依赖
- 补充了虚拟 ESP 命令与标志的文档
## 0.10.2 — 2026-12-12

- 将默认 `ack_timeout_ms` 从 1000 提高到 30000
- 全帧 ACK 超时仍然只关闭图像输出
## 0.10.1 — 2026-12-12

- 重新附加会使该账号先前的 data token 失效
- Badge 重连会保留同一个 panel/会话，但强制要求使用新的 data token
## 0.10.0 — 2026-12-12

- 新增会话作用域的 `device_badge`，用于网络中断后重连
- gateway 仅存储 badge 哈希；key + badge 可重新附加到同一个 panel
- 会话处于活动状态时，badge 缺失或错误仍会返回 409
- `panel_client` 会存储 badge，并在下一次 `open` 时发送它
- badge 随会话关闭或空闲超时而过期；无需设备注册
## 0.9.0 — 2026-12-12

- 全帧 ACK 超时现在只会禁用图像输出
- panel/浏览器/会话保持存活；可通过 API 重新启用输出
- gateway 在 `idle-timeout-sec` 之后关闭没有数据套接字的会话
## 0.8.0 — 2026-12-12

- 将打包运行时精简为 `panel.exe`（Node）+ `panel_worker.exe` + `app.bundle.cjs`
- `app.bundle.cjs --role panel|gateway|control` 分派全部三种角色
- `panel.exe` 是共享的 Node 运行时；不再有各角色的启动器
- `gateway` 角色会启动子进程 `panel.exe app.bundle.cjs --role panel`
- 移除了临时的原生启动器构建
## 0.7.0 — 2026-12-12

- 共享 Node 运行时：一个 `node.exe` + 小巧的 `panel.exe` / `gateway.exe` / `control.exe` 启动器
- 新增原生 `tools/launcher.c`；各角色 exe 每个约 90 KB
- `panel_worker.exe` 仍为原生 C 实现
- 打包目录现在包含五个 exe；无需安装 Node/Python/编译器
- 修复了非 SEA 共享布局下的 worker 查找问题
## 0.6.0 — 2026-12-12

- 新增 `gateway.exe`：打包的多用户 gateway（Node SEA）
- `gateway.exe` 通过 IPC 通道启动同目录下的 `panel.exe`
- 新增 `control.exe`：打包的账号管理 CLI
- 打包运行时现在不需要 Node/Python/编译器，只需要 Edge/Chromium
- `build-exe.ps1` 可构建全部四个可执行文件
## 0.5.3 — 2026-12-12

- CI：在测试前安装 Python worker 的依赖项
- CI：显式列出 Node 24 测试文件清单
## 0.5.2 — 2026-12-12

- 修复 Node 24 上的 `npm test`：显式列出测试文件
- SHA-256 仓库的 CI checkout 问题已在 0.5.1 中修复
## 0.5.1 — 2026-12-12

- CI：针对 SHA-256 仓库，使用 `actions/checkout@v6` 并执行完整拉取
- 修复了 GitHub Actions 在测试前 checkout 失败的问题
## 0.5.0 — 2026-12-12

- 账号 bearer key 取代设备注册/设备锁定
- 每个 key 只允许一个活动会话；重复的 `/session` 请求会被拒绝
- 每个会话使用临时 Chromium profile，关闭时删除
- 浏览器启动后缀参数已移至控制者自有的 `config/launch.json`
- 输出默认关闭；先选择 ACK/fixed，再显式启用
- 固定 FPS 直接接受 `fixed_fps_min`..`fixed_fps_max` 范围内的值
- 固定模式每隔 `big_frame_every` 个小帧插入一个全帧；全帧使用 ACK
- 新增 `panel.request_keyframe`
- 新增 ACK RTT 字段（`pc_ts`、`proc_us`、`ack_us`）以及 PC 侧统计信息
- 重写了 README，新增 `docs/PROJECT.md` 和 `docs/COMMANDS.md`
- 移除了历史 ADR/参考 profile 文档、旧视口别名以及特定环境的快捷方式
## 0.4.0 — 2026-12-12

- 输出在会话开始时处于禁用状态；请选择模式，再通过 `panel.set_output_enabled` 启用
- `panel.set_output_mode` 接受 `ack` 或 `fixed`；fixed 直接接受 `fps`
- 固定 FPS 会根据 `fixed_fps_min` / `fixed_fps_max` 进行校验
- 固定模式每隔 `big_frame_every` 个小帧请求一个全帧；全帧使用 ACK
- 新增 `panel.request_keyframe`，以及用于输出/固定 FPS/关键帧的 ESP 辅助函数

## 0.3.2 — 2026-12-12

- 移除了启动时的固定帧率选择；固定输出只能通过 API 开启
- 默认情况下，会话/输出始终为 ACK
- `panel.set_output_mode("off")` 仍是持久化的总开关

## 0.3.1 — 2026-12-12

- `panel.set_output_mode("off")` 现在是持久化的总开关；它会同时禁用 ACK 和 fixed 输出，直到显式请求 `ack` 或 `fixed`
- 健康检查会暴露 `image_enabled` 和 `image_mode`

## 0.3.0 — 2026-12-12

- 将浏览器启动参数预设与视口分离
- 新增 `panel.set_viewport` 和 `panel.set_output_mode` API
- 新增 ESP 辅助函数 `panel_client_set_viewport` 和 `panel_client_set_output_mode`
- 输出以 ACK 模式启动；fixed 模式仍需之后显式切换

## 0.2.2 — 2026-12-12

- 将打包方式改回分离的可执行文件：`panel.exe` + `panel_worker.exe`
- 移除了内嵌的 base64 C worker 以及纯 JS worker 回退实现
- `build-exe.ps1` 现在会将 `panel_worker.exe` 复制到 `panel.exe` 旁边
- 恢复了原先仅使用 C 的计算路径

## 0.2.1 — 2026-12-12

- 修复 `tools/build-exe.ps1` 在嵌入 C worker 后退出而未
  构建 `panel.exe` 的问题

## 0.2.0 — 2026-12-12

- C worker 会被嵌入 JS 模块并在运行时提取，因此
  `panel.exe` 不再需要单独的 `panel_worker.exe`
- 新增纯 JS worker 回退实现，它实现相同的
  PNG → 脏矩形 → JPEG 协议（`--compute js`）；C 仍是默认选项，
  因为 JS 回退实现明显更慢
- SEA 打包不再嵌入单独的 worker 资源

## 0.1.0 — 2026-12-12

首个公开预发布版本。

- 单 PC gateway、每账号的 Chromium 会话/浏览器 profile，以及 C/Python 帧 worker
- 固定的 `panel` / `desktop` / `wide` 预设
- PNL1/INT1 帧、ACK 流量控制、输入事件以及版本化 ESP API
- 小脏帧固定推送，大帧/关键帧采用 ACK 门控
- 运行时的全 ACK / 固定推送切换
- ESP 本地 60 帧计时 API 与 `send_rate` 上传 API
- LAN 与 MicroLink/Tailscale 传输 probe
- 本地 SQLite 账号、设备注册/吊销以及管理 CLI
- 文档与解码参考 profile

已知限制：

- 主 probe 未集成物理显示屏/JPEG 解码
- C3 目标尚未移植/测试
- S31 硬件 JPEG/RGB888 属于未来工作，尚未测试
- 调试阶段的 API 与传输格式细节可能发生变化
