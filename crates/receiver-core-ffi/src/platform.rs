//! Platform-specific TLS initialization hooks.
//!
//! Desktop hosts (macOS, Windows, Linux) verify certificates through the OS trust
//! store automatically via `rustls-platform-verifier`. Android hosts require
//! JNI context initialization through
//! `rustls_platform_verifier::android::init_with_env` before opening HTTPS/WSS
//! connections; the `#[cfg(target_os = "android")]` boundary below reserves that
//! hook without adding Android dependencies to desktop targets.

#[cfg(target_os = "android")]
pub mod android {
    use std::ffi::c_void;

    use crate::errors::CoreError;

    /// Reserved Android TLS verifier initialization entrypoint for future
    /// `rustls_platform_verifier::android::init_with_env` wiring.
    ///
    /// # Safety
    ///
    /// Callers on Android must supply valid `JNIEnv*` and Android `Context`
    /// `jobject` pointers once Android JNI wiring is enabled.
    pub unsafe fn init_tls_verifier(
        _env: *mut c_void,
        _context: *mut c_void,
    ) -> Result<(), CoreError> {
        Err(CoreError::Io {
            message:
                "Android rustls_platform_verifier::android::init_with_env hook is not yet wired"
                    .to_owned(),
        })
    }
}
