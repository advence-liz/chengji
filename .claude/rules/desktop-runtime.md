---
paths:
  - "apps/desktop/src/**"
  - "tests/api/desktop-local.test.ts"
  - "tests/api/runtime-parity.test.ts"
---
# 本地桌面运行时边界

修改独立桌面运行时或本地／云端一致性测试时，保留这些跨进程约束。

- `app://notes/` 使用随包界面和本机业务 API；云端认证客户端只在显式远程模式初始化，避免自定义协议触发认证 SDK 白屏。
- PGlite 先等待 ready，再建立单连接池；事务内复用同一 client，避免回到 pool 再借连接而死锁。
- 普通刷新只断开持久会话的界面等待；明确停用模型、超时或关闭运行时才取消服务端回合，提交阶段仍需检查取消。
- 模型密钥只留进程环境或按 profile 隔离的系统钥匙串；迁移笔记数据不迁移密钥或原文件目录授权。
