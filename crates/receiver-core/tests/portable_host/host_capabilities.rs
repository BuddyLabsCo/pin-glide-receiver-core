use std::{
    io,
    net::TcpListener,
    sync::{
        Arc, OnceLock, Weak,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
};

use receiver_core::{
    Command, Core, DeliveryStatus, Event, ExtractionState, ModelSource, PairingSettings,
    ReceptionStartup, SecretProtector, SessionStateProvider, Storage,
};
use serde_json::json;
use tokio_tungstenite::tungstenite::Message;
use zeroize::Zeroizing;

use super::*;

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
    epoch: AtomicU64,
    snapshots_observed: AtomicUsize,
}

impl SessionStateProvider for ReentrantSessionProvider {
    fn unlocked_epoch(&self) -> Option<u64> {
        let core = self.core.get()?.upgrade()?;
        // Calling Core::snapshot() acquires Core's internal state mutex and would deadlock
        // if Core held that mutex across SessionStateProvider::unlocked_epoch().
        let snapshot = core.snapshot();
        assert_eq!(snapshot.delivery, DeliveryStatus::Ready);
        self.snapshots_observed.fetch_add(1, Ordering::SeqCst);
        if self.lock_on_next.swap(false, Ordering::SeqCst) {
            core.commands.submit(Command::SessionLocked).unwrap();
        }
        Some(self.epoch.load(Ordering::SeqCst))
    }
}

#[test]
fn stateful_protector_lock_free_session_provider_and_latest_otp_order() {
    let directory = tempfile::tempdir().unwrap();
    let protector = Arc::new(StatefulProtector {
        mask: 0x5A,
        protect_calls: AtomicUsize::new(0),
        unprotect_calls: AtomicUsize::new(0),
    });
    let storage = Storage::new(directory.path().to_owned(), protector.clone());
    let key = [7u8; 32];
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
                    "protected_key": storage.protect(&key).unwrap(),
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
        epoch: AtomicU64::new(1),
        snapshots_observed: AtomicUsize::new(0),
    });
    assert!(provider.core.set(Arc::downgrade(&core)).is_ok());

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
    let mut delivery = accept_delivery(respond_before_delivery(
        &peer.tls,
        &peer.listener,
        &pairings(false),
    ));
    peer.reconcile(RECEIVER_TOKEN, &pairings(false));
    wait_for(|| core.snapshot().delivery == DeliveryStatus::Ready);
    assert!(protector.unprotect_calls.load(Ordering::SeqCst) >= 1);

    // 1. Unlocked arrival: unlocked_epoch() queries Core::snapshot() without deadlocking.
    let first = deliver(&core, &mut delivery, "pairing-1", "sender-1", &key, 1);
    assert_eq!(first.original.arrival.unlocked_epoch, Some(1));
    assert_eq!(provider.snapshots_observed.load(Ordering::SeqCst), 1);

    // 2. Concurrent lock race: unlocked_epoch() submits SessionLocked and then returns Some(1).
    // Confirmed SessionLocked must override the concurrent unlocked read.
    provider.lock_on_next.store(true, Ordering::SeqCst);
    send_authenticated_delivery(
        &mut delivery,
        "pairing-1",
        "sender-1",
        &key,
        ("2", 2),
        json!({"type": "verification_message", "smsText": "Locked race 111111"}),
    );
    assert_receipt(&mut delivery, "sender-1", "2");
    delivery.send(Message::Ping(vec![9].into())).unwrap();
    assert_eq!(delivery.read().unwrap(), Message::Pong(vec![9].into()));
    assert_eq!(provider.snapshots_observed.load(Ordering::SeqCst), 2);
    assert!(!first.source.is_active());
    assert!(
        std::iter::from_fn(|| core.next_event()).all(|event| !matches!(event, Event::Original(_))),
        "SessionLocked must override concurrent unlocked_epoch() reads"
    );

    // 3. Unlock and verify LatestOtp::order() tracks arrival order across successive extractions.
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
    provider.epoch.store(2, Ordering::SeqCst);
    core.commands
        .submit(Command::SessionUnlocked { epoch: 2 })
        .unwrap();

    let third = deliver(&core, &mut delivery, "pairing-1", "sender-1", &key, 3);
    assert_eq!(third.original.arrival.unlocked_epoch, Some(2));
    respond_with_otp(&model);
    wait_for_otp(&core, third.original.arrival.order, OTP);
    let first_otp = core.latest_otp().expect("first OTP available");
    assert_eq!(first_otp.code(), OTP);
    assert_eq!(first_otp.order(), third.original.arrival.order);
    assert!(first_otp.is_current());
    assert_eq!(
        first_otp.with_current(|| first_otp.order()),
        Some(third.original.arrival.order)
    );

    let second_code = "739104";
    send_authenticated_delivery(
        &mut delivery,
        "pairing-1",
        "sender-1",
        &key,
        ("4", 4),
        json!({"type": "verification_message", "smsText": format!("Second code {second_code}")}),
    );
    assert_receipt(&mut delivery, "sender-1", "4");
    let mut fourth = None;
    wait_for(|| {
        fourth = std::iter::from_fn(|| core.next_event()).find_map(|event| match event {
            Event::Original(message) => Some(message),
            _ => None,
        });
        fourth.is_some()
    });
    let fourth = fourth.unwrap();
    respond_with_code(&model, second_code);
    wait_for_otp(&core, fourth.original.arrival.order, second_code);
    let second_otp = core.latest_otp().expect("second OTP available");
    assert_eq!(second_otp.code(), second_code);
    assert_eq!(second_otp.order(), fourth.original.arrival.order);
    assert!(second_otp.order() > first_otp.order());
    assert!(second_otp.is_current());
    assert!(!first_otp.is_current());
    assert_eq!(first_otp.order(), third.original.arrival.order);

    core.stop();
    assert_peer_left(&mut delivery);
}

fn wait_for_otp(core: &Core, order: u64, expected: &str) {
    wait_for(|| {
        std::iter::from_fn(|| core.next_event()).any(|event| {
            matches!(
                event,
                Event::PopupUpdate(update)
                    if update.source.order() == order
                        && matches!(update.state, ExtractionState::Finished(Some(ref code)) if code == expected)
            )
        })
    });
}

fn respond_with_code(model: &TcpListener, code: &str) {
    let mut stream = BufReader::new(tls::accept_loopback(model));
    let (request, headers, body) = read_request_parts(&mut stream);
    assert_eq!(request, "POST /v1/chat/completions HTTP/1.1\r\n");
    assert_bearer(&headers, CUSTOM_KEY);
    assert!(String::from_utf8(body).unwrap().contains(code));
    write_response(
        stream.get_mut(),
        "200 OK",
        &json!({
            "choices": [{
                "finish_reason": "stop",
                "message": {"content": json!({"otp": code}).to_string()}
            }]
        }),
    );
}
