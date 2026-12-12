---
"quotern-core": patch
"quotern": patch
"quotern-desktop": patch
---

修复 Claude 流式请求部分片段缺少模型时，整次读取和分批读取的费用与模型归属可能不同的问题。后续补充模型只调整相应请求，保留同一时间段的其他用量。
