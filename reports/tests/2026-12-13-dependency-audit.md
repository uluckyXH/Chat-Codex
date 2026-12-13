# 依赖安全检查与发布包验证

2026-12-13 · 起点 `fda7757` · Node 26.14.0 · npm 11.21.3

检查 `npm-shrinkwrap.json` 和本地构建的发布包。项目有 6 个直接运行依赖。npm 官方漏洞库在全量和仅生产依赖两次审计中均报告 3 个受影响的间接依赖（2 高危、1 中危），共涉及 6 份公告。严重度按 npm 对每个包的汇总计算。公告适用的版本与当前项目是否会触发漏洞是两个问题，本次未触发漏洞。

| 依赖 | 旧版本 | 新版本 | 来源及公告 |
| --- | --- | --- | --- |
| follow-redirects | 1.16.0 | 1.16.3 | 飞书 SDK → Axios。跨域重定向时的敏感请求头处理。[CVE-2026-111756](https://github.com/advisories/GHSA-q3jh-wrc6-jgq8)、[CVE-2026-111755](https://github.com/advisories/GHSA-8r9p-f939-6h3c)、[CVE-2026-116689](https://github.com/advisories/GHSA-mrwp-f3q8-3g9p) |
| protobufjs | 7.6.5 | 7.6.6 | 飞书 SDK。对象转换递归及解码边界。[CVE-2026-137194](https://github.com/advisories/GHSA-vr58-973w-rrxh)、[CVE-2026-137193](https://github.com/advisories/GHSA-85hq-9rm8-3w8q) |
| ws | 8.21.0 | 8.23.2 | 飞书 SDK 和 Ink 共用。WebSocket 内存耗尽风险。[CVE-2026-140009](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) |

## 验证结果

- 仅更新上述三个包的锁定版本及完整性信息，保留所有直接依赖和现有版本范围。
- `npm audit`、`npm audit --omit=dev` 均返回 0 项已知漏洞。结果仅覆盖当次注册表可识别的依赖公告。
- `npm test` 通过 801 项，无跳过。
- `npm run test:package` 通过 10 项检查。从独立安装目录的飞书 SDK 和 Axios 入口解析各自加载的模块，确认三项版本均与上表一致，模拟飞书消息与表单回调通过。

本次验证使用源码生成的临时安装包。已发布的 npm 包及既有全局安装不会随 Git 更新自动变化。
