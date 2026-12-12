---
"quotern-core": patch
"quotern": patch
---

修复旧 Codex 匿名日志压缩归档、旧 ZCode 数据库不完整后恢复时可能重复统计的问题。冲突部分采用新来源的用量，历史总量可能下降，旧值仍可在用量修订中核对。
