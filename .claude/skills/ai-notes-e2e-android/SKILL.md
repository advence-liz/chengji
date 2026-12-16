---
name: ai-notes-e2e-android
description: 澄记 Chengji Expo Android 模拟器或 Android 测试机原生端到端；说验 Android、权限、附件或录音时使用。
---

# Android 端到端验收

1. 显式选择验收设备，设置 `ANDROID_HOME` 和 `AI_NOTES_ANDROID_SERIAL`；核对 `adb devices -l`，运行 `pnpm native:doctor --platform android`。预检不算功能通过。不要清用户数据、停止旧服务或用默认设备。
2. 用本轮源码的 Expo 服务和独立合成 API／数据库。下述工作台 smoke 仅支持显式选择的 Android 模拟器，通过 `10.0.2.2` 访问宿主。签名包和物理测试机需另行验收，不能套用这条命令。
3. 用 `pnpm verify --list` 中的 `android` 条目选择工作台、媒体或另行授权的模型路径。工作台 smoke 要完成注册、保存和同账号 API 回读。媒体链路用 `apps/mobile/acceptance/media-server.mts` 与 `apps/mobile/acceptance/media.android.mjs`，先核对其专用模拟器约束、fixture、端口、数据库、输出参数。其它流程用 `pnpm verify --list` 找驱动。未接入 Android 的能力标为不适用。
4. 记录修订、客户端类型、设备、真机/模拟器、截图与 HTTP 证据。Expo Go 不能证明签名安装包通过。
