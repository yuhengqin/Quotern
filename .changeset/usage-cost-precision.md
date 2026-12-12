---
"quotern-core": patch
"quotern": patch
"quotern-desktop": patch
---

修复带请求明细的小额费用或跨日费用在汇总前被舍入为零的问题。历史汇总也会保留来源已报告但没有对应 Token 的费用。升级后自动重算旧费用缓存，无需重新采集日志。
