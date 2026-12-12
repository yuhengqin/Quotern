---
"quotern-core": patch
"quotern": patch
"quotern-desktop": patch
---

修复升级后 Claude 流式请求可能计入其他模型、漏记缓存写入或套用错误缓存时长的问题。已升级的历史也会复核，只有原日志、请求记录和用量分项可以相互印证时才会校正。
