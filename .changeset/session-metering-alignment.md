---
"quotern-core": patch
"quotern": patch
"quotern-desktop": patch
---

修正会话明细与用量统计的差异。Codex 会话保留首条累计用量，分别跟踪不同模型的累计值。Claude 流式请求保留首次计量时间，迟到的旧片段不会降低用量。下次同步会重新读取仍存在的相关日志，已有用量记录保持不变。
