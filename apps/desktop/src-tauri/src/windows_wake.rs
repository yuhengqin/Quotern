use std::{ffi::c_void, io, ptr};
use tokio::sync::Notify;
use windows::Win32::{
    Foundation::{ERROR_SUCCESS, HANDLE},
    System::Power::{
        PowerRegisterSuspendResumeNotification, PowerUnregisterSuspendResumeNotification,
        DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, HPOWERNOTIFY,
    },
    UI::WindowsAndMessaging::{DEVICE_NOTIFY_CALLBACK, PBT_APMRESUMEAUTOMATIC},
};

// The OS callback may run on a system thread, including when no window exists.
// Keep application state and IPC on the async runtime, outside the callback.
static RESUMED: Notify = Notify::const_new();

extern "system" fn power_event(_: *const c_void, event: u32, _: *const c_void) -> u32 {
    // User interaction may generate a second PBT_APMRESUMESUSPEND for one wake.
    if event == PBT_APMRESUMEAUTOMATIC {
        RESUMED.notify_one();
    }
    ERROR_SUCCESS.0
}

fn register() -> io::Result<HPOWERNOTIFY> {
    let mut params = DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
        Callback: Some(power_event),
        Context: ptr::null_mut(),
    };
    let mut handle = ptr::null_mut();
    // DEVICE_NOTIFY_CALLBACK selects the subscription structure, not an HWND.
    // The callback uses only static storage and retains no pointer into params.
    let status = unsafe {
        PowerRegisterSuspendResumeNotification(
            DEVICE_NOTIFY_CALLBACK,
            HANDLE(ptr::from_mut(&mut params).cast()),
            &mut handle,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status.0 as i32));
    }
    Ok(HPOWERNOTIFY(handle as isize))
}

pub struct Observer {
    registration: HPOWERNOTIFY,
    listener: tauri::async_runtime::JoinHandle<()>,
}

pub fn observe(app: &tauri::AppHandle) -> io::Result<Observer> {
    let registration = register()?;
    let app = app.clone();
    let listener = tauri::async_runtime::spawn(async move {
        loop {
            RESUMED.notified().await;
            super::refresh_after_wake(&app);
        }
    });
    Ok(Observer {
        registration,
        listener,
    })
}

impl Drop for Observer {
    fn drop(&mut self) {
        self.listener.abort();
        // This guard owns the registration returned by the power manager.
        let status = unsafe { PowerUnregisterSuspendResumeNotification(self.registration) };
        if status != ERROR_SUCCESS {
            eprintln!("Could not unregister Windows power events: {}", status.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::time::timeout;
    use windows::Win32::UI::WindowsAndMessaging::{PBT_APMRESUMESUSPEND, PBT_APMSUSPEND};

    #[test]
    fn windows_accepts_and_releases_a_windowless_power_subscription() {
        let registration = register().unwrap();
        assert!(!registration.is_invalid());
        assert_eq!(
            unsafe { PowerUnregisterSuspendResumeNotification(registration) },
            ERROR_SUCCESS
        );
    }

    #[tokio::test]
    async fn one_refresh_per_wake_without_a_second_refresh_on_user_activity() {
        let deliver = |event| power_event(ptr::null(), event, ptr::null());
        for _ in 0..2 {
            assert_eq!(deliver(PBT_APMSUSPEND), 0);
            assert!(timeout(Duration::ZERO, RESUMED.notified()).await.is_err());
            assert_eq!(deliver(PBT_APMRESUMEAUTOMATIC), 0);
            timeout(Duration::from_secs(1), RESUMED.notified())
                .await
                .unwrap();
            assert_eq!(deliver(PBT_APMRESUMESUSPEND), 0);
            assert!(timeout(Duration::ZERO, RESUMED.notified()).await.is_err());
        }
    }
}
