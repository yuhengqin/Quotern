use crate::{host::HostState, sidecar::Sidecar};
use serde::Deserialize;
use serde_json::Value;
use std::{collections::HashMap, future::Future, sync::Mutex};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

#[derive(Default)]
struct Activation {
    key: Option<Shortcut>,
    stopping: bool,
}

#[derive(Default)]
pub struct QuotaShortcut {
    // Serialize preference reads, native registration and persistence, including startup.
    owned: tokio::sync::Mutex<HashMap<Shortcut, Registration>>,
    activation: Mutex<Activation>,
}

#[derive(PartialEq)]
enum Registration {
    Reserved,
    ReleaseUnconfirmed,
}

#[derive(Deserialize)]
struct Prepared {
    enabled: bool,
    accelerator: Option<String>,
}

impl QuotaShortcut {
    pub fn is_active(&self) -> bool {
        self.activation.lock().unwrap().key.is_some()
    }

    pub fn handles(&self, key: &Shortcut, event: ShortcutState) -> bool {
        event == ShortcutState::Pressed && self.activation.lock().unwrap().key.as_ref() == Some(key)
    }

    pub fn begin_shutdown(&self) {
        let mut active = self.activation.lock().unwrap();
        active.key = None;
        active.stopping = true;
    }

    fn release_unused(
        owned: &mut HashMap<Shortcut, Registration>,
        committed: Option<Shortcut>,
        unregister: impl Fn(Shortcut) -> Result<(), String>,
    ) -> bool {
        owned.retain(|key, registration| {
            // On macOS a failed unregister may already have discarded the native handle.
            // A second unregister can return success without reaching the operating system.
            if Some(*key) == committed || *registration == Registration::ReleaseUnconfirmed {
                return true;
            }
            if let Err(error) = unregister(*key) {
                eprintln!("Quotern shortcut release: {error}");
                *registration = Registration::ReleaseUnconfirmed;
                return true;
            }
            false
        });
        owned
            .values()
            .any(|state| *state == Registration::ReleaseUnconfirmed)
    }

    async fn update<T>(
        &self,
        prepare: impl Future<Output = Result<Prepared, String>>,
        persist: impl Future<Output = Result<T, String>>,
        register: impl Fn(Shortcut) -> Result<(), String>,
        unregister: impl Fn(Shortcut) -> Result<(), String>,
    ) -> Result<(T, bool), String> {
        let mut owned = self.owned.lock().await;
        if self.activation.lock().unwrap().stopping {
            return Err("QUOTA_SHORTCUT_UNAVAILABLE".into());
        }
        let request = prepare.await?;
        if self.activation.lock().unwrap().stopping {
            return Err("QUOTA_SHORTCUT_UNAVAILABLE".into());
        }
        let candidate = request
            .accelerator
            .as_deref()
            .map(str::parse::<Shortcut>)
            .transpose()
            .map_err(|_| "QUOTA_SHORTCUT_INVALID".to_string())?;
        if request.enabled && candidate.is_none() {
            return Err("QUOTA_SHORTCUT_INVALID".into());
        }
        if let Some(key) = candidate {
            if owned.get(&key) != Some(&Registration::Reserved) {
                register(key)?;
                owned.insert(key, Registration::Reserved);
            }
        }
        let result = persist.await;
        let committed = {
            let mut active = self.activation.lock().unwrap();
            if result.is_ok() && !active.stopping {
                active.key = candidate.filter(|_| request.enabled);
            }
            active.key
        };
        let release_pending = Self::release_unused(&mut owned, committed, unregister);
        result.map(|value| (value, release_pending))
    }

    async fn apply<T>(
        &self,
        app: &AppHandle,
        patch: Vec<Value>,
        persist: impl Future<Output = Result<T, String>>,
    ) -> Result<(T, bool), String> {
        let node = app.state::<Sidecar>();
        let prepare = async {
            let result = node
                .request(app, "host", "runtime:quota-shortcut-prepare", patch)
                .await?;
            serde_json::from_value(result)
                .map_err(|error| format!("Invalid shortcut response: {error}"))
        };
        self.update(
            prepare,
            persist,
            |key| {
                app.global_shortcut()
                    .register(key)
                    .map_err(|_| String::from("QUOTA_SHORTCUT_UNAVAILABLE"))
            },
            |key| {
                app.global_shortcut()
                    .unregister(key)
                    .map_err(|error| error.to_string())
            },
        )
        .await
    }

    pub async fn release_on_exit(&self, app: &AppHandle) {
        let mut owned = self.owned.lock().await;
        Self::release_unused(&mut owned, None, |key| {
            app.global_shortcut()
                .unregister(key)
                .map_err(|e| e.to_string())
        });
    }
}

pub async fn save(app: &AppHandle, label: &str, args: Vec<Value>) -> Result<Value, String> {
    let patch = args.first().cloned().ok_or("QUOTA_SHORTCUT_INVALID")?;
    let node = app.state::<Sidecar>();
    let (mut value, release_pending) = app
        .state::<HostState>()
        .shortcut
        .apply(
            app,
            vec![patch],
            node.request(app, label, "quota:set", args),
        )
        .await?;
    if release_pending {
        value["shortcutReleasePending"] = Value::Bool(true);
    }
    Ok(value)
}

pub async fn restore(app: &AppHandle) -> Result<(), String> {
    app.state::<HostState>()
        .shortcut
        .apply(app, vec![], std::future::ready(Ok(())))
        .await
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, collections::HashSet, future::ready};

    const OLD: &str = "Control+Shift+U";
    const NEW: &str = "Control+Alt+J";
    const OTHER: &str = "Alt+Enter";

    #[derive(Default)]
    struct Registry {
        keys: RefCell<HashSet<Shortcut>>,
        fail_release: RefCell<Option<Shortcut>>,
    }
    impl Registry {
        fn register(&self, key: Shortcut) -> Result<(), String> {
            if self.keys.borrow_mut().insert(key) {
                Ok(())
            } else {
                Err("conflict".into())
            }
        }
        fn unregister(&self, key: Shortcut) -> Result<(), String> {
            if *self.fail_release.borrow() == Some(key) {
                return Err("release failed".into());
            }
            assert!(self.keys.borrow_mut().remove(&key));
            Ok(())
        }
        async fn edit(
            &self,
            state: &QuotaShortcut,
            enabled: bool,
            key: Option<&str>,
            persist: impl Future<Output = Result<(), String>>,
        ) -> Result<((), bool), String> {
            let requested = Prepared {
                enabled,
                accelerator: key.map(str::to_owned),
            };
            state
                .update(
                    ready(Ok(requested)),
                    persist,
                    |key| self.register(key),
                    |key| self.unregister(key),
                )
                .await
        }
    }
    fn key(s: &str) -> Shortcut {
        s.parse().unwrap()
    }

    #[tokio::test]
    async fn reservations_stay_inactive_until_persisted() {
        let state = QuotaShortcut::default();
        let os = Registry::default();
        os.edit(&state, true, Some(OLD), ready(Ok(())))
            .await
            .unwrap();
        assert!(state.handles(&key(OLD), ShortcutState::Pressed));
        assert!(!state.handles(&key(OLD), ShortcutState::Released));
        let error = os
            .edit(&state, true, Some(NEW), async {
                assert!(os.keys.borrow().contains(&key(NEW)));
                assert!(state.handles(&key(OLD), ShortcutState::Pressed));
                assert!(!state.handles(&key(NEW), ShortcutState::Pressed));
                Err("disk full".into())
            })
            .await;
        assert_eq!(error, Err("disk full".into()));
        assert_eq!(*os.keys.borrow(), HashSet::from([key(OLD)]));
        os.edit(&state, true, Some(NEW), ready(Ok(())))
            .await
            .unwrap();
        assert_eq!(*os.keys.borrow(), HashSet::from([key(NEW)]));
        assert!(state.handles(&key(NEW), ShortcutState::Pressed));
        os.edit(&state, false, None, ready(Ok(()))).await.unwrap();
        assert!(!state.is_active());
        assert!(os.keys.borrow().is_empty());
    }

    #[tokio::test]
    async fn invalid_or_conflicting_preparations_do_not_persist() {
        let state = QuotaShortcut::default();
        let os = Registry::default();
        os.register(key(OTHER)).unwrap();
        for enabled in [false, true] {
            assert!(os
                .edit(&state, enabled, Some(OTHER), async {
                    panic!("conflict reached persistence")
                })
                .await
                .is_err());
        }
        assert_eq!(
            state
                .update::<()>(
                    ready(Err("QUOTA_SHORTCUT_INVALID".into())),
                    async { panic!("invalid key reached persistence") },
                    |_| panic!("invalid key reached OS"),
                    |_| panic!("nothing to release")
                )
                .await,
            Err("QUOTA_SHORTCUT_INVALID".into())
        );
        os.edit(&state, false, Some(NEW), async {
            assert!(os.keys.borrow().contains(&key(NEW)));
            assert!(!state.handles(&key(NEW), ShortcutState::Pressed));
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(*os.keys.borrow(), HashSet::from([key(OTHER)]));
    }

    #[tokio::test]
    async fn release_warning_preserves_committed_settings_and_original_save_errors() {
        let state = QuotaShortcut::default();
        let os = Registry::default();
        os.edit(&state, true, Some(OLD), ready(Ok(())))
            .await
            .unwrap();
        *os.fail_release.borrow_mut() = Some(key(OLD));
        assert_eq!(
            os.edit(&state, true, Some(NEW), ready(Ok(()))).await,
            Ok(((), true))
        );
        assert!(state.handles(&key(NEW), ShortcutState::Pressed));
        assert!(!state.handles(&key(OLD), ShortcutState::Pressed));
        assert_eq!(
            os.edit(&state, false, None, ready(Err("disk full".into())))
                .await,
            Err("disk full".into())
        );
        assert!(state.is_active());
        *os.fail_release.borrow_mut() = None;
        assert!(os
            .edit(&state, true, Some(OLD), async {
                panic!("unconfirmed key reused")
            })
            .await
            .is_err());
        assert_eq!(
            os.edit(&state, false, None, ready(Ok(()))).await,
            Ok(((), true))
        );
        assert!(!state.is_active());
        // Only a confirmed new registration makes an ambiguous key usable again.
        os.keys.borrow_mut().remove(&key(OLD));
        assert_eq!(
            os.edit(&state, true, Some(OLD), ready(Ok(()))).await,
            Ok(((), false))
        );
        os.edit(&state, false, None, ready(Ok(()))).await.unwrap();
        assert!(os.keys.borrow().is_empty());
    }

    #[tokio::test]
    async fn shutdown_during_save_cannot_reactivate_a_key() {
        let state = QuotaShortcut::default();
        let os = Registry::default();
        os.edit(&state, true, Some(OLD), ready(Ok(())))
            .await
            .unwrap();
        os.edit(&state, true, Some(NEW), async {
            state.begin_shutdown();
            assert!(!state.handles(&key(OLD), ShortcutState::Pressed));
            Ok(())
        })
        .await
        .unwrap();
        assert!(!state.is_active());
        assert!(os.keys.borrow().is_empty());
        assert!(os
            .edit(&state, true, Some(OLD), async {
                panic!("save after shutdown")
            })
            .await
            .is_err());
    }

    #[tokio::test]
    async fn startup_restore_reads_after_an_inflight_save() {
        let state = QuotaShortcut::default();
        let os = Registry::default();
        let prefs = RefCell::new(OLD);
        let (started, wait_started) = tokio::sync::oneshot::channel();
        let (finish, wait_finish) = tokio::sync::oneshot::channel();
        let save = os.edit(&state, true, Some(NEW), async {
            started.send(()).unwrap();
            wait_finish.await.unwrap();
            *prefs.borrow_mut() = NEW;
            Ok(())
        });
        let restore = async {
            wait_started.await.unwrap();
            let read = async {
                assert_eq!(*prefs.borrow(), NEW);
                Ok(Prepared {
                    enabled: true,
                    accelerator: Some((*prefs.borrow()).into()),
                })
            };
            let restoration = state.update(
                read,
                ready(Ok(())),
                |k| os.register(k),
                |k| os.unregister(k),
            );
            tokio::pin!(restoration);
            tokio::select! {
                biased;
                _ = &mut restoration => panic!("restore bypassed an in-flight save"),
                _ = std::future::ready(()) => {}
            }
            finish.send(()).unwrap();
            restoration.await
        };
        let (saved, restored) = tokio::join!(save, restore);
        saved.unwrap();
        restored.unwrap();
        assert_eq!(*os.keys.borrow(), HashSet::from([key(NEW)]));
    }
}
