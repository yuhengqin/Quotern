---
"quotern-core": patch
"quotern": patch
"quotern-desktop": patch
---

修正 Pi 和 OMP 推理 Token 的拆分，避免重复计算。区分 OMP 的账号额度与模型额度，防止跨组织或跨批次混用。修正 Grok 刷新登录后丢失额度和旧版用量显示为零的问题，CLI 可读取新版 OpenCode Go 登录信息。
