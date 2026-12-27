use std::{io, sync::Arc};

use zeroize::Zeroizing;

use crate::errors::CoreError;

#[uniffi::export(foreign)]
pub trait SecretProtector: Send + Sync {
    fn protect(&self, plaintext: Vec<u8>) -> Result<Vec<u8>, CoreError>;
    fn unprotect(&self, ciphertext: Vec<u8>) -> Result<Vec<u8>, CoreError>;
}

#[uniffi::export(foreign)]
pub trait EventWaker: Send + Sync {
    fn wake(&self);
}

#[uniffi::export(foreign)]
pub trait SessionStateProvider: Send + Sync {
    fn unlocked_epoch(&self) -> Option<u64>;
}

pub(crate) struct ForeignSecretProtector {
    inner: Arc<dyn SecretProtector>,
}

impl ForeignSecretProtector {
    pub(crate) fn new(inner: Arc<dyn SecretProtector>) -> Self {
        Self { inner }
    }
}

impl receiver_core::SecretProtector for ForeignSecretProtector {
    fn protect(&self, plaintext: &[u8]) -> io::Result<Vec<u8>> {
        self.inner
            .protect(plaintext.to_vec())
            .map_err(io::Error::from)
    }

    fn unprotect(&self, ciphertext: &[u8]) -> io::Result<Zeroizing<Vec<u8>>> {
        self.inner
            .unprotect(ciphertext.to_vec())
            .map(Zeroizing::new)
            .map_err(io::Error::from)
    }
}

pub(crate) struct ForeignSessionStateProvider {
    inner: Arc<dyn SessionStateProvider>,
}

impl ForeignSessionStateProvider {
    pub(crate) fn new(inner: Arc<dyn SessionStateProvider>) -> Self {
        Self { inner }
    }
}

impl receiver_core::SessionStateProvider for ForeignSessionStateProvider {
    fn unlocked_epoch(&self) -> Option<u64> {
        self.inner.unlocked_epoch()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;
    use receiver_core::{
        SecretProtector as CoreSecretProtector, SessionStateProvider as CoreSessionStateProvider,
    };

    struct StubProtector {
        fail_with: Option<CoreError>,
    }

    impl SecretProtector for StubProtector {
        fn protect(&self, plaintext: Vec<u8>) -> Result<Vec<u8>, CoreError> {
            if let Some(error) = &self.fail_with {
                return Err(error.clone());
            }
            Ok(plaintext.into_iter().map(|byte| byte ^ 0x5A).collect())
        }

        fn unprotect(&self, ciphertext: Vec<u8>) -> Result<Vec<u8>, CoreError> {
            if let Some(error) = &self.fail_with {
                return Err(error.clone());
            }
            Ok(ciphertext.into_iter().map(|byte| byte ^ 0x5A).collect())
        }
    }

    struct StubSessionState {
        epoch: AtomicU64,
    }

    impl SessionStateProvider for StubSessionState {
        fn unlocked_epoch(&self) -> Option<u64> {
            let current = self.epoch.load(Ordering::SeqCst);
            (current != 0).then_some(current)
        }
    }

    #[test]
    fn foreign_secret_protector_wraps_unprotect_in_zeroizing_and_maps_errors() {
        let bridge = ForeignSecretProtector::new(Arc::new(StubProtector { fail_with: None }));
        let sealed = bridge.protect(b"top-secret").unwrap();
        assert_ne!(sealed.as_slice(), b"top-secret");
        let opened: Zeroizing<Vec<u8>> = bridge.unprotect(&sealed).unwrap();
        assert_eq!(opened.as_slice(), b"top-secret");

        let failing = ForeignSecretProtector::new(Arc::new(StubProtector {
            fail_with: Some(CoreError::InvalidData {
                message: "corrupt keychain item".to_owned(),
            }),
        }));
        let protect_err = failing.protect(b"a").unwrap_err();
        assert_eq!(protect_err.kind(), io::ErrorKind::InvalidData);
        let unprotect_err = failing.unprotect(b"a").unwrap_err();
        assert_eq!(unprotect_err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn foreign_session_state_provider_forwards_unlocked_epoch_transitions() {
        let state = Arc::new(StubSessionState {
            epoch: AtomicU64::new(1),
        });
        let bridge = ForeignSessionStateProvider::new(Arc::clone(&state) as Arc<_>);
        assert_eq!(bridge.unlocked_epoch(), Some(1));

        state.epoch.store(0, Ordering::SeqCst);
        assert_eq!(bridge.unlocked_epoch(), None);

        state.epoch.store(42, Ordering::SeqCst);
        assert_eq!(bridge.unlocked_epoch(), Some(42));
    }
}
