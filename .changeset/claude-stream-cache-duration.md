---
"quotern-core": patch
"quotern": patch
"quotern-desktop": patch
---

修复 Claude 迟到的流式片段可能清空已知缓存写入时长，导致用量统计与会话费用偏低的问题。不同写入时长的分项合计不会超过实际写入总量。
升级后自动复核仍可读取的旧日志，对可以核实的请求校正模型和缓存写入时长，不重复计量。
