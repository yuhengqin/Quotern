---
"quotern-core": patch
"quotern": patch
---

额度快照被其他进程短暂占用时会重试原子替换，减少 Windows 关闭全部渠道后仍读到旧额度的情况。
