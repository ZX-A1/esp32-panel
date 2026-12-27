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
- 控制/数据端口、账号密钥或 dataSecret 是否已暴露。

## 威胁模型与部署规则

`esp32-panel` 是单 PC/小团队工具。它**并非**为公共
多租户服务而设计。

- 不要将数据端口（`9334`）或浏览器/CDP 端口直接暴露到
  公共互联网。
- 对于远程设备，请使用私有 LAN 或可信网络。PANEL2 保护传输内容，但不能
  替代网络隔离。
- 控制连接和数据连接都强制使用 PANEL2：先用账户 `dataSecret` 做
  HMAC-SHA256 密钥持有证明握手，再用 AES-256-GCM 记录层保护 control/data
  的全部 TCP 字节。控制口 selector 是账号 token，数据口 selector 是
  `session_token`。请对 `dataSecret` 和账号 token 保密。
- 旧的逐帧 AES（`--app-crypto`）、Tailscale/MicroLink、明文 `/session`
  和 `/panel?token=` 入口都已删除。`dataSecret` 是账号级共享密钥，泄露后
  需要轮换并关闭活动会话。详见 [docs/SECURE-TRANSPORT.md](docs/SECURE-TRANSPORT.md)。
- 请对这些文件保密，并使其不被纳入 git：

  ```text
  data/control.db
  firmware/probe/sdkconfig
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
