use std::{
    io,
    net::TcpListener,
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

use receiver_core::{
    Command, Core, DeliveryStatus, Event, ModelSource, PairingSettings, ReceptionStartup,
    SecretProtector, SessionStateProvider, Storage,
};
use serde_json::json;
use zeroize::Zeroizing;

use super::*;

const KEY: [u8; 32] = [7u8; 32];

struct StatefulProtector {
    mask: u8,
    protect_calls: AtomicUsize,
    unprotect_calls: AtomicUsize,
}

impl SecretProtector for StatefulProtector {
    fn protect(&self, plaintext: &[u8]) -> io::Result<Vec<u8>> {
        self.protect_calls.fetch_add(1, Ordering::SeqCst);
        Ok(plaintext.iter().map(|byte| byte ^ self.mask).collect())
    }

    fn unprotect(&self, ciphertext: &[u8]) -> io::Result<Zeroizing<Vec<u8>>> {
        self.unprotect_calls.fetch_add(1, Ordering::SeqCst);
        Ok(Zeroizing::new(
            ciphertext.iter().map(|byte| byte ^ self.mask).collect(),
        ))
    }
}

struct ReentrantSessionProvider {
    core: OnceLock<Weak<Core>>,
    lock_on_next: AtomicBool,
    relock_to_epoch: AtomicU64,
    epoch: AtomicU64,
    snapshots_observed: AtomicUsize,
}

impl SessionStateProvider for ReentrantSessionProvider {
    fn unlocked_epoch(&self) -> Option<u64> {
        // Sample the host epoch before calling Core::snapshot() so an eager call made while
        // Commands::update_session holds Core's state mutex observes the pre-unlock value.
        let epoch = self.epoch.load(Ordering::SeqCst);
        let core = self.core.get()?.upgrade()?;
        // Calling Core::snapshot() acquires Core's internal state mutex and would deadlock
        // if Core held that mutex across SessionStateProvider::unlocked_epoch().
        let snapshot = core.snapshot();
        assert_eq!(snapshot.delivery, DeliveryStatus::Ready);
        self.snapshots_observed.fetch_add(1, Ordering::SeqCst);
        let relock_epoch = self.relock_to_epoch.swap(0, Ordering::SeqCst);
        if relock_epoch != 0 {
            self.epoch.store(relock_epoch, Ordering::SeqCst);
            core.commands.submit(Command::SessionLocked).unwrap();
            core.commands
                .submit(Command::SessionUnlocked {
                    epoch: relock_epoch,
                })
                .unwrap();
            return None;
        }
        if self.lock_on_next.swap(false, Ordering::SeqCst) {
            core.commands.submit(Command::SessionLocked).unwrap();
        }
        (epoch != 0).then_some(epoch)
    }
}

struct CapabilityHarness {
    _directory: tempfile::TempDir,
    core: Arc<Core>,
    protector: Arc<StatefulProtector>,
    provider: Arc<ReentrantSessionProvider>,
    model: TcpListener,
    delivery: Socket,
}

impl CapabilityHarness {
    fn start() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let protector = Arc::new(StatefulProtector {
            mask: 0x5A,
            protect_calls: AtomicUsize::new(0),
            unprotect_calls: AtomicUsize::new(0),
        });
        let storage = Storage::new(directory.path().to_owned(), protector.clone());
        std::fs::write(
            directory.path().join("registration.json"),
            json!({
                "version": 6,
                "receiver_id": "receiver-1",
                "protected_receiver_token": storage.protect(RECEIVER_TOKEN.as_bytes()).unwrap(),
                "active_pairings": {
                    "pairing-1": {
                        "sender_id": "sender-1",
                        "name": "Phone",
                        "protected_key": storage.protect(&KEY).unwrap(),
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(protector.protect_calls.load(Ordering::SeqCst), 2);

        let core = Arc::new(Core::start(storage, true, || {}).unwrap());
        let provider = Arc::new(ReentrantSessionProvider {
            core: OnceLock::new(),
            lock_on_next: AtomicBool::new(false),
            relock_to_epoch: AtomicU64::new(0),
            epoch: AtomicU64::new(1),
            snapshots_observed: AtomicUsize::new(0),
        });
        assert!(provider.core.set(Arc::downgrade(&core)).is_ok());

        let model = TcpListener::bind("127.0.0.1:0").unwrap();
        core.set_model_source(ModelSource::Custom).unwrap();
        core.set_extraction_enabled(true).unwrap();
        core.save_custom_model(
            &custom_origin(&model),
            "synthetic-model",
            "",
            Some(CUSTOM_KEY),
        )
        .unwrap();
        assert_eq!(protector.protect_calls.load(Ordering::SeqCst), 3);

        let (listener, service) = listen();
        let peer = ServicePeer {
            listener,
            tls: acceptor(),
            service,
        };
        let settings = PairingSettings {
            connectivity: Default::default(),
            unlocked_epoch: provider.clone(),
            test_code: || None,
        };
        assert_eq!(peer.start(&core, &settings), ReceptionStartup::Registered);
        let delivery = accept_delivery(respond_before_delivery(
            &peer.tls,
            &peer.listener,
            &pairings(false),
        ));
        peer.reconcile(RECEIVER_TOKEN, &pairings(false));
        wait_for(|| core.snapshot().delivery == DeliveryStatus::Ready);
        assert!(protector.unprotect_calls.load(Ordering::SeqCst) >= 1);

        Self {
            _directory: directory,
            core,
            protector,
            provider,
            model,
            delivery,
        }
    }

    fn next_original(&self) -> receiver_core::ReceivedSms {
        next_original(&self.core)
    }

    fn finish(mut self) {
        self.core.stop();
        assert_peer_left(&mut self.delivery);
    }
}

#[test]
fn stateful_protector_lock_free_session_provider_and_latest_otp_order() {
    let mut harness = CapabilityHarness::start();

    // 1. Unlocked arrival: unlocked_epoch() queries Core::snapshot() without deadlocking.
    let first = deliver(
        &harness.core,
        &mut harness.delivery,
        "pairing-1",
        "sender-1",
        &KEY,
        1,
    );
    assert_eq!(first.original.arrival.unlocked_epoch, Some(1));
    assert_eq!(
        harness.provider.snapshots_observed.load(Ordering::SeqCst),
        1
    );
    respond_with_otp(&harness.model);
    wait_for_otp(&harness.core, first.original.arrival.order, OTP);
    let first_otp = harness.core.latest_otp().expect("first OTP available");
    assert_eq!(first_otp.code(), OTP);
    assert_eq!(first_otp.order(), first.original.arrival.order);
    assert!(first_otp.is_current());
    assert_eq!(
        first_otp.with_current(|| first_otp.order()),
        Some(first.original.arrival.order)
    );

    // 2. Concurrent lock race: unlocked_epoch() submits SessionLocked and then returns Some(1).
    // Confirmed SessionLocked must capture the arrival as locked and emit it only as an Unlock
    // Candidate after DeliveryWorker finishes extraction and the session unlocks.
    harness.provider.lock_on_next.store(true, Ordering::SeqCst);
    send_authenticated_delivery(
        &mut harness.delivery,
        "pairing-1",
        "sender-1",
        &KEY,
        ("2", 2),
        json!({"type": "verification_message", "smsText": "Locked race 111111"}),
    );
    assert_receipt(&mut harness.delivery, "sender-1", "2");
    respond_with_code(&harness.model, "111111");
    wait_for(|| {
        harness
            .core
            .latest_otp()
            .is_some_and(|otp| otp.code() == "111111")
    });
    assert_eq!(
        harness.provider.snapshots_observed.load(Ordering::SeqCst),
        2
    );
    assert!(!first.source.is_active());
    assert!(
        std::iter::from_fn(|| harness.core.next_event())
            .all(|event| !matches!(event, Event::Original(_))),
        "SessionLocked must override concurrent unlocked_epoch() reads"
    );

    harness.provider.epoch.store(2, Ordering::SeqCst);
    harness
        .core
        .commands
        .submit(Command::SessionUnlocked { epoch: 2 })
        .unwrap();
    let locked_candidate = harness.next_original();
    assert_eq!(locked_candidate.original.body, "Locked race 111111");
    assert_eq!(locked_candidate.original.arrival.unlocked_epoch, None);
    assert_eq!(locked_candidate.display_epoch, Some(2));
    assert_eq!(locked_candidate.otp, "111111");

    let locked_otp = harness
        .core
        .latest_otp()
        .expect("locked candidate OTP available");
    assert_eq!(locked_otp.code(), "111111");
    assert_eq!(locked_otp.order(), locked_candidate.original.arrival.order);
    assert!(locked_otp.order() > first_otp.order());
    assert!(locked_otp.is_current());
    assert!(!first_otp.is_current());
    assert_eq!(first_otp.order(), first.original.arrival.order);
    assert_eq!(harness.protector.protect_calls.load(Ordering::SeqCst), 3);

    harness.finish();
}

#[test]
fn session_unlock_transitions_do_not_drop_in_flight_deliveries() {
    let mut harness = CapabilityHarness::start();

    // 1. Lock -> unlock via Commands::update_session while SessionStateProvider returns None
    // while locked: a Delivery arriving during update_session must classify under the new epoch.
    harness.provider.epoch.store(0, Ordering::SeqCst);
    harness
        .core
        .commands
        .submit(Command::SessionLocked)
        .unwrap();
    let (entered_tx, entered_rx) = mpsc::channel();
    let (sent_tx, sent_rx) = mpsc::channel();
    let (receipt_tx, receipt_rx) = mpsc::channel();
    let after_update = thread::scope(|scope| {
        let commands = harness.core.commands.clone();
        let provider_ref = harness.provider.clone();
        let unlock_worker = scope.spawn(move || {
            commands.update_session(|| {
                entered_tx.send(()).unwrap();
                sent_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                assert_eq!(
                    receipt_rx.recv_timeout(Duration::from_millis(150)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                );
                provider_ref.epoch.store(3, Ordering::SeqCst);
                Some(3)
            });
        });
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        send_authenticated_delivery(
            &mut harness.delivery,
            "pairing-1",
            "sender-1",
            &KEY,
            ("3", 3),
            json!({"type": "verification_message", "smsText": "After update_session 739104"}),
        );
        sent_tx.send(()).unwrap();
        assert_receipt(&mut harness.delivery, "sender-1", "3");
        let _ = receipt_tx.send(());
        unlock_worker.join().unwrap();
        harness.next_original()
    });
    assert_eq!(after_update.original.body, "After update_session 739104");
    assert_eq!(after_update.original.arrival.unlocked_epoch, Some(3));
    assert_eq!(after_update.display_epoch, Some(3));
    respond_with_code(&harness.model, "739104");
    wait_for_otp(&harness.core, after_update.original.arrival.order, "739104");
    let third_otp = harness.core.latest_otp().expect("third OTP available");
    assert_eq!(third_otp.code(), "739104");
    assert_eq!(third_otp.order(), after_update.original.arrival.order);

    // 2. Concurrent unlocked -> locked -> unlocked transition while unlocked_epoch() returns a
    // stale None: capture_delivery retries instead of dropping the Delivery.
    harness.provider.relock_to_epoch.store(4, Ordering::SeqCst);
    let across_cycle = deliver_text(
        &harness.core,
        &mut harness.delivery,
        "pairing-1",
        "sender-1",
        &KEY,
        4,
        "Across lock cycle 849205",
    );
    assert_eq!(across_cycle.original.arrival.unlocked_epoch, Some(4));
    assert_eq!(across_cycle.display_epoch, Some(4));
    respond_with_code(&harness.model, "849205");
    wait_for_otp(&harness.core, across_cycle.original.arrival.order, "849205");
    let fourth_otp = harness.core.latest_otp().expect("fourth OTP available");
    assert_eq!(fourth_otp.code(), "849205");
    assert_eq!(fourth_otp.order(), across_cycle.original.arrival.order);
    assert!(fourth_otp.order() > third_otp.order());
    assert!(fourth_otp.is_current());
    assert!(!third_otp.is_current());

    harness.finish();
}
