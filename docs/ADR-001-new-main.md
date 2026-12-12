# ADR-001：esp32-panel 转正为新主线

- 状态：已接受
- 日期：2026-12-11
- 决策人：用户
- 影响范围：esp32-panel、cdp32、ESP 固件、后续仓库

## 背景

`cdp32` 是单机单账号工具，强在 PANEL 协议、参数塔、组件库和测试，但真实 ESP 链路尚未完成。
`<repo>` 是独立副项目，已经跑通单机多设备 gateway、分 JS、浏览器/CDP、C worker、Tailscale、ESP `panel_client`、固定预设和版本化 API。

项目定位不是平台或大型服务器：**浏览器运算留在 PC，ESP 只做显示/输入；多用户只是让一台 PC 接更多设备，典型 2–4 台，小团队使用。**

用户决定：**副项目顶掉正项目**，采用单机多设备/小团队多会话，控制面全部重新做。

## 决策

1. **esp32-panel 成为新主线**，后续产品功能以它为准。
2. **用户模型为单机多设备/小团队多会话**：每个账号一个分 JS、一个浏览器 profile、一个 C worker；一台 PC 通常 2–4 台 ESP，不做跨机调度或大规模多租户。
3. **cdp32 冻结为参考项目**，不再作为产品主线，不继续扩功能；保留仓库和测试资产。
4. **不迁移 cdp32 控制面**：旧账号、设备、权限、审计、参数塔、迁移工具都不进入新主线。
5. **控制面重新做**：重新设计登录、账号、token 签发、最小管理能力；不复用 cdp32 的 `server/src` 业务模型。
6. **协议统一**：只保留 PNL1/INT1 + 版本化 API；不再维护 cdp32 PANEL 0x07 旧协议。
7. **ESP 只走 API**：禁止 ESP 直发 CDP；CDP 方法、参数、版本差异全部留在 PC 侧。
8. **安全边界沿用方案 A**：Tailscale/WireGuard 提供链路加密，应用层默认不做 AES-GCM；数据端口不得明文暴露公网。
9. **浏览器启动固定**：预设是完整固定启动参数包；不接受自定义 Chromium 参数；实际视口由 `Emulation.setDeviceMetricsOverride` 设置。
10. **账号创建方式**：管理员通过 CLI 创建，不开放注册。
11. **设备管理**：第一版即做设备注册/吊销；设备 token 绑定 `device_id`，吊销后 gateway 拒绝新会话并在 15 秒内关闭现有会话。
12. **仓库策略**：开发历史保留在私有工作区；公开版从当前代码树生成单提交快照，不携带旧 cdp32 历史或本机调试记录。
13. **扩展方式**：预设和 API 保持代码级可扩展（改 `presets.mjs` / `api.mjs` 表 + 测试），不做运行时插件、动态加载或系统级扩展注册中心。

## 仓库与封存

- 公开版：单提交快照，仓库名 `<owner>/esp32-panel`。
- 旧 cdp32 单独本地归档，不进入公开仓库：
  - 工作区：本地归档
  - 历史 bundle：本地归档
  - 清单：归档目录内的 `SEALED.txt`
- 公开快照不包含旧开发历史；`cdp32` 仅作为历史参考。

## 新主线目标结构

```text
esp32-panel
  control plane（control.mjs + tools/control.mjs）
    admin CLI / account / password / token 签发 / 设备注册吊销
  gateway（gateway.mjs）
    auth login / token 验证 / account→分 JS / 原始 WS 代理
  sub JS（panel.mjs）
    PNL1/INT1 / API / ACK / 浏览器/CDP / C worker
  ESP panel_client
    /session + WS + PNL1/INT1 + API
```

## 非目标

- 不做 cdp32 数据/账号/设备迁移；
- 不做双协议并存；
- 不做 ESP 直发 CDP；
- 不把 9334 明文暴露公网；
- 不在新主线恢复参数塔/组件池/调度器；
- 暂不做复杂并行 CDP/异步事件等待；
- 不做平台化：公网多租户、开放注册/计费、跨机调度、HA、Kubernetes、大规模并发都不在范围；
- 不做运行时插件系统/动态 API 加载；扩展只通过代码表和测试完成。

## 迁移顺序

1. cdp32 已冻结并单独归档，不再维护。
2. 公开版：从当前清洗后的代码树生成单提交快照，不携带旧 cdp32 历史。
3. 最小控制面：已完成账号、密码登录、HMAC token、设备注册/吊销、CLI。
4. gateway 消费新控制面：已完成 `/auth/login`、`/auth/me`、设备 token 校验、吊销清理。
5. 用新账号跑通 `/session` → WS → PNL1/ACK → API：控制面级已跑通；完整 ESP 显示链路待补。
6. 补 ESP 显示：JPEG 解码、屏幕绘制、配网/启动参数由使用方实现。
7. 再做管理面、限流、回收、部署和跨 NAT/DERP 验证。

## 当前状态（2026-12-12）

已完成：

- `control.mjs`：SQLite 账号/设备、scrypt 密码、HMAC token、吊销检查；
- `tools/control.mjs`：管理员建账号/改密/禁用、建设备/列设备/吊销、验 token；
- gateway：`POST /auth/login`、`GET /auth/me`、设备 token `/session`、吊销后 15 秒清理；
- Node 测试 28 项（包含 fixed-rate 分类与模式切换）；
- 设备 token 吊销后 `/auth/me`、`/session` 均拒绝，活动会话被清理；
- 旧 cdp32 已单独归档，不进入公开仓库；
- 当前开发树包含小帧固定推、运行时模式开关、本地测量 API。

未完成：

- 没有网页管理台；账号/设备管理目前只有 CLI；
- 登录失败限流、审计、密码重置邮件等未做；
- ESP 未接 JPEG 解码/显示；
- 跨 NAT/DERP 未验证；
- GitHub 上的 archive repository 未做（本地封存已完成）。

## 待定

- 是否要把控制面合并进 gateway 进程（当前已同进程）还是拆成独立服务；
- 管理台形态；
- GitHub 上是否再建 archive repository（本地封存已完成）。
