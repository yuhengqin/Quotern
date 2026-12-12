---
"quotern-core": patch
"quotern": patch
"quotern-desktop": patch
---

修复模型与项目名称含分隔符、历史记录末尾没有换行时可能的用量遗漏。采集中断后先校验待写记录及进度，防止错配。缩短较长历史下读取近期用量的时间。
