---
"quotern-core": patch
"quotern-desktop": patch
---

桌面会话分析按来源和时间汇总用量后再传给分析进程，减少长历史下的进程间传输和内存占用。大批量汇总时仍能处理其他请求和退出操作。
