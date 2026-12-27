#![allow(dead_code)]

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use receiver_core_ffi::{
    ConnectivitySource, CoreError, EventWaker, PairingSettings, SecretProtector,
    SessionStateProvider,
};

pub struct XorProtector {
    pub fail_protect: AtomicBool,
    pub fail_unprotect: AtomicBool,
    pub protect_calls: AtomicUsize,
    pub unprotect_calls: AtomicUsize,
}

impl XorProtector {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            fail_protect: AtomicBool::new(false),
            fail_unprotect: AtomicBool::new(false),
            protect_calls: AtomicUsize::new(0),
            unprotect_calls: AtomicUsize::new(0),
        })
    }

    pub fn cipher(bytes: &[u8]) -> Vec<u8> {
        bytes.iter().map(|byte| !byte).collect()
    }
}

impl SecretProtector for XorProtector {
    fn protect(&self, plaintext: Vec<u8>) -> Result<Vec<u8>, CoreError> {
        self.protect_calls.fetch_add(1, Ordering::SeqCst);
        if self.fail_protect.load(Ordering::SeqCst) {
            return Err(CoreError::Io {
                message: "simulated keychain protect failure".to_owned(),
            });
        }
        Ok(Self::cipher(&plaintext))
    }

    fn unprotect(&self, ciphertext: Vec<u8>) -> Result<Vec<u8>, CoreError> {
        self.unprotect_calls.fetch_add(1, Ordering::SeqCst);
        if self.fail_unprotect.load(Ordering::SeqCst) {
            return Err(CoreError::InvalidData {
                message: "simulated keychain unprotect failure".to_owned(),
            });
        }
        Ok(Self::cipher(&ciphertext))
    }
}

pub struct CountingWaker {
    wakes: AtomicUsize,
}

impl CountingWaker {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            wakes: AtomicUsize::new(0),
        })
    }

    pub fn count(&self) -> usize {
        self.wakes.load(Ordering::SeqCst)
    }
}

impl EventWaker for CountingWaker {
    fn wake(&self) {
        self.wakes.fetch_add(1, Ordering::SeqCst);
    }
}

pub struct AtomicSessionState {
    epoch: AtomicU64,
}

impl AtomicSessionState {
    pub fn unlocked(epoch: u64) -> Arc<Self> {
        assert!(epoch > 0, "unlocked epoch must be non-zero");
        Arc::new(Self {
            epoch: AtomicU64::new(epoch),
        })
    }

    pub fn set_locked(&self) {
        self.epoch.store(0, Ordering::SeqCst);
    }

    pub fn set_unlocked(&self, epoch: u64) {
        assert!(epoch > 0, "unlocked epoch must be non-zero");
        self.epoch.store(epoch, Ordering::SeqCst);
    }
}

impl SessionStateProvider for AtomicSessionState {
    fn unlocked_epoch(&self) -> Option<u64> {
        let current = self.epoch.load(Ordering::SeqCst);
        (current != 0).then_some(current)
    }
}

pub fn settings(session: Arc<AtomicSessionState>) -> Arc<PairingSettings> {
    PairingSettings::new(ConnectivitySource::new(), session)
}

#[track_caller]
pub fn wait_for(mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !condition() {
        assert!(Instant::now() < deadline, "timed out waiting for FFI state");
        std::thread::sleep(Duration::from_millis(10));
    }
}
