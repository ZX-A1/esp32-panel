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

仓库只保留运行时源码；维护者的测试和构建工具放在仓库外。基础语法检查：

```powershell
Get-ChildItem src,tools -File -Filter *.mjs -Recurse | ForEach-Object { node --check $_.FullName }
```

## 拉取请求

- 除非 PR 明确提议进行版本变更，否则保持 PC 侧 gateway/panel 协议与固件
  API 兼容。
- 行为变更请用仓库外的维护者测试套件验证。
- 不要提交机密信息、账号密钥、`data/` 或临时构建产物。
- 对于协议/API 变更，请更新 `README.md`，并说明迁移影响。
- 不得向 ESP 客户端暴露原始 CDP；请改为添加带版本的 API 入口。

## 代码布局

```text
src/panel.mjs / gateway.mjs / control.mjs   PC 运行时
src/frame-output.mjs                         帧 worker 与 fixed/ACK 输出管线
src/browser.mjs                              浏览器生命周期、CDP 连接与 API 表
src/secure-channel.mjs                        PANEL2 传输
src/resources.mjs / app.mjs                  API、浏览器、传输、限制和角色
worker/                                  C worker
firmware/components/panel_client/        ESP-IDF 客户端库
config/                                  panel/gateway 默认值、浏览器启动和 CDP API 表
tools/control.mjs / job.ps1              账号 CLI 和资源限制辅助脚本
docs/                                    当前项目文档
release/                                 可直接运行的 Windows 成品包
```

## 许可证

提交贡献即表示您同意，您的贡献将按本仓库的
MIT 许可证授权。
