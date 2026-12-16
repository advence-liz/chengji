---
name: ai-notes-e2e-ios
description: 澄记 Chengji Expo iOS 模拟器或 iPhone 测试机原生端到端；说验 iOS、iPhone、XCTest、相册或录音时使用。
---

# iOS 端到端验收

1. 用 `xcrun simctl list devices booted` 核对专用模拟器；设置 `AI_NOTES_IOS_DEVICE`、`AI_NOTES_NATIVE_TOOLS`、`AI_NOTES_NATIVE_JAVA_HOME`、`AI_NOTES_IOS_INPUT_PORT`。运行 `pnpm native:doctor --platform ios`，确认 XCTest 端口确属该 UUID 后才发送 UI 指令。
2. 用本轮源码的 Expo 服务及独立合成 API/数据库；模拟器走宿主回环，物理测试机需授权、对应包和可达 HTTPS 测试服务。不要切换用户日常账号或默认设备。
3. 用 `pnpm verify --list` 中的 `ios` 条目选择工作台、媒体或另行授权的模型路径。工作台 smoke 从专用模拟器的已退出账号、重新打开后的空表单开始；连接前核对 UI 填入的是本次合成 API，完成注册、保存和同账号 API 回读。媒体流程走 `apps/mobile/acceptance/media-server.mts` 与 `apps/mobile/acceptance/media.ios.mjs`；先读 `AI_NOTES_IOS_SIMULATOR_UUID` 和 XCTest、数据库、分阶段操作约束。保持同一个合成草稿，不能把历史 resume 当完整通过。未接入移动端的能力标不适用。
4. 分开报告预检、模拟器验收、iPhone 真机、签名包，提供截图和 API 证据。
