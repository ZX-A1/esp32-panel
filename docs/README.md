# Documentation / 文档

[中文](#中文) | [English](#english)

## English

All documentation has a Chinese version and an English version where practical.
The upstream language is kept in the original file; the companion uses the
`.en.md` or `.zh.md` suffix.

### Start here

- [Project README](../README.md#english)
- [Command reference](COMMANDS.en.md)
- [Project memory and contracts](PROJECT.en.md)
- [Security policy](../SECURITY.md)
- [Contributing](../CONTRIBUTING.md)
- [Changelog](../CHANGELOG.md)
- [Third-party notices](../THIRD_PARTY_NOTICES.md)
- [ESP panel_client component](../firmware/components/panel_client/README.en.md)
- [Secure transport (PANEL2)](SECURE-TRANSPORT.md#english)

### Repository layout

```text
api.mjs / panel.mjs / gateway.mjs / control.mjs   PC runtime
browser.mjs / presets.mjs / resources.mjs         PC process helpers
worker/                                            PNG -> dirty rect -> JPEG
firmware/components/panel_client/                  reusable ESP-IDF client
firmware/probe/                                    ESP32-S3 test firmware
tools/                                             admin, build, flash, virtual ESP
config/                                            controller-owned runtime config
test/                                              Node tests
```

The reusable ESP component is maintained inside this repository under
`firmware/components/panel_client/`. There is no separate component repository.

## 中文

所有文档都提供中文版本；能提供英文版的，同时保留对应的英文版本。
原文件名保留原有语言，另一个语言使用 `.en.md` 或 `.zh.md` 后缀。

### 从这里开始

- [项目主 README](../README.md#中文)
- [命令速查](COMMANDS.md)
- [项目记忆与契约](PROJECT.md)
- [安全说明](../SECURITY.zh.md)
- [贡献说明](../CONTRIBUTING.zh.md)
- [更新日志](../CHANGELOG.zh.md)
- [第三方声明](../THIRD_PARTY_NOTICES.zh.md)
- [ESP panel_client 组件](../firmware/components/panel_client/README.md)
- [安全传输（PANEL2）](SECURE-TRANSPORT.md#中文)

### 仓库结构

```text
api.mjs / panel.mjs / gateway.mjs / control.mjs   PC 运行时
browser.mjs / presets.mjs / resources.mjs         PC 进程辅助
worker/                                           PNG -> 脏矩形 -> JPEG
firmware/components/panel_client/                 可复用 ESP-IDF 组件
firmware/probe/                                   ESP32-S3 测试固件
tools/                                            管理、构建、烧录、虚拟 ESP
config/                                           控制者维护的运行时配置
test/                                             Node 测试
```

ESP 可复用组件统一维护在本仓库的 `firmware/components/panel_client/`，
不再单独建立组件仓库。
