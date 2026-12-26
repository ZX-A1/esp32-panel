[English](CONTRIBUTING.md) | [中文](CONTRIBUTING.zh.md)

# 贡献指南

本项目以 Windows 为先，目前处于预发布/调试阶段。
相比大型的推测性重构，更倾向于小而经过测试的改动。

## 要求

- Windows 10/11
- Node.js 22 或更高版本
- Chromium 或 Microsoft Edge
- 可选：用于修改固件的 ESP-IDF 6.x
- 可选：用于 `worker/panel_worker.c` 的 C 编译器

## 本地检查

```powershell
npm ci
npm test
```

测试套件使用真实的本地套接字和命名管道；请在 Windows 上运行。

固件构建（在仓库根目录下，且已导出 ESP-IDF）：

```powershell
powershell -ExecutionPolicy Bypass -File tools\build-probe.ps1
```

## 拉取请求

- 除非 PR 明确提议进行版本变更，否则保持 PC 侧 gateway/panel 协议与固件
  API 兼容。
- 为行为变更添加或更新测试。
- 不要提交机密信息、账号密钥、`config/secret.json`、`data/`、生成的固件
  `sdkconfig` 或已构建的二进制文件。
- 对于协议/API 变更，请更新 `README.md` / `docs/PROJECT.md`，并说明
  迁移影响。
- 不得向 ESP 客户端暴露原始 CDP；请改为添加带版本的 API 入口。

## 代码布局

```text
control.mjs / gateway.mjs / panel.mjs   PC 运行时
presets.mjs / api.mjs                   固定视口与版本化 API 表
worker/                                  C worker 与 Python 回退实现
firmware/components/panel_client/        ESP-IDF 客户端库
firmware/probe/                          板级启动验证 probe
docs/                                    项目记忆与命令参考
test/                                    Node 集成/单元测试
```

## 许可证

提交贡献即表示您同意，您的贡献将按本仓库的
MIT 许可证授权。
