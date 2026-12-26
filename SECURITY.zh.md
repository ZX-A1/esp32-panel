[English](SECURITY.md) | [中文](SECURITY.zh.md)

# 安全策略

## 支持的版本

本项目处于预发布/调试阶段。安全修复仅应用于
当前的 `main`；目前尚无长期支持的发布分支。

## 报告漏洞

请**不要**为漏洞创建公开 issue。请使用 GitHub 针对本仓库的私下
漏洞报告/安全公告流程，或通过仓库个人资料
私下联系维护者。

请包含以下内容：

- 受影响的版本/提交，
- 复现步骤，
- 预期影响，
- 数据端口、账号密钥或 tailnet 是否已暴露。

## 威胁模型与部署规则

`esp32-panel` 是单 PC/小团队工具。它**并非**为公共
多租户服务而设计。

- 不要将数据端口（`9334`）或浏览器/CDP 端口直接暴露到
  公共互联网。
- 对于远程设备，请使用私有 LAN 或 Tailscale/WireGuard tailnet。
- 默认 gateway 模式禁用应用层 AES-GCM，并依赖
  WireGuard/Tailscale 进行链路加密。旧版 AES-256-GCM 数据路径可
  通过 `gateway --app-crypto on` 使用；ESP 必须使用相同的
  `dataSecret`（`data_secret_hex` / `CONFIG_PROBE_DATA_SECRET`）。该机制仅
  加密 PNL1 帧和 INT1 载荷；JSON 控制消息和 `/session`
  仍为明文，因此如果没有隧道或 TLS，请不要直接暴露端口。
  请对 `dataSecret` 和 `auth-token` 保密。
- 可选的 PANEL2 传输会使用账户 `dataSecret` 做 HMAC-SHA256 密钥持有证明握手，
  然后用 AES-256-GCM 记录层保护 control/data 的全部 TCP 字节。ESP 开启
  `secure_transport` 时，gateway 应保持逐帧 `--app-crypto off` 以避免双重加密。
  为兼容性仍接受旧明文端点；详见 [docs/SECURE-TRANSPORT.md](docs/SECURE-TRANSPORT.md)。
- 请对这些文件保密，并使其不被纳入 git：

  ```text
  config/secret.json
  data/control.db
  firmware/probe/sdkconfig
  firmware/probe/tailscale.authkey
  firmware/probe/data.secret
  instances/
  ```

- 账号 bearer key 是凭据。请像对待密码一样对待它们；如果密钥泄露，
  请立即禁用对应账号。
- 本地管理 CLI 可以创建/禁用账号；请不要将其暴露到远程。

## 范围

范围内问题的示例：

- 认证/会话绕过，
- 设备令牌吊销绕过，
- gateway/panel 控制路径中的路径遍历或命令注入，
- 非预期的原始 CDP 暴露，
- 日志或公共仓库中的机密泄露。

本次调试阶段发布版本中不在范围内的问题包括：缺少
速率限制、缺少审计留存，以及本项目明确不以之为目标的
生产环境 HA 问题。
