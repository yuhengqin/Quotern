---
"quotern": patch
---

Polish end-to-end UX clarity and unify Apple-grade UI motion across the Dashboard and Desktop renderers:
- Standardize interaction motion tokens and CSS utilities (`pressable-control`, `disclosure-panel`, `chevron-indicator`, `icon-swap-slot`, `panel-arrival`, `chip-arrival`, `frame-push`/`frame-pop`, `badge-unlock-arrival`, `floating-tooltip-surface`, and full `prefers-reduced-motion: reduce` resets).
- Add shared UX primitives (`CopyFeedbackButton`, `InlineConfirmAction`, `AnimatedDisclosure`, `useTokenUnitMode`) and remove duplicate Desktop renderer components in favor of direct re-exports (`AgentShareCard`, `PrivacySettingsModal`, `UsageDistributionCard`, `TimeRangeControl`).
- Upgrade spatial continuity and state preservation across Dashboard Overview, Pricing & Manual Editor (currency persistence, unsaved draft retention, one-click revert undo), Performance & Sessions (debounced IME-safe search, cached data retention during refresh, bidirectional detail stack), Quota Layout (WAAPI FLIP reorder, edit snapshot freeze, save toast), Settings, Share Carousel, Achievements, and Desktop Tray.
