mod support;

use std::{fs, net::TcpListener, sync::Arc};

use receiver_core_ffi::{
    Core, CoreError, DeliveryStatus, PairingOutcome, PairingProgress, PairingStart,
    RegistrationSnapshot, RegistrationStatus, SenderDevice, SenderNameError, Service,
};
use support::{AtomicSessionState, CountingWaker, XorProtector, settings, wait_for};

#[test]
fn utf8_rename_sender_matches_rust_trimming_length_and_deduplication_rules() {
    let dir = tempfile::tempdir().unwrap();
    let reg_path = dir.path().join("registration.json");
    let valid_key = XorProtector::cipher(&[7u8; 32]);
    let token = XorProtector::cipher(b"receiver-token-1");
    fs::write(
        &reg_path,
        format!(
            r#"{{
                "version": 6,
                "receiver_id": "receiver-1",
                "protected_receiver_token": {token:?},
                "active_pairings": {{
                    "first": {{"sender_id": "sender-1", "protected_key": {valid_key:?}, "name": "Σender"}},
                    "second": {{"sender_id": "sender-2", "protected_key": {valid_key:?}, "name": "Phone B"}}
                }}
            }}"#
        ),
    )
    .unwrap();

    let core = Core::start(
        dir.path().to_string_lossy().into_owned(),
        XorProtector::new(),
        true,
        CountingWaker::new(),
    )
    .unwrap();
    let reg = core.receiver_registration();

    assert_eq!(
        reg.snapshot(),
        RegistrationSnapshot {
            status: RegistrationStatus::Registered,
            pairings: vec![
                SenderDevice {
                    pairing_id: "first".to_owned(),
                    name: "Σender".to_owned(),
                    needs_repair: false,
                },
                SenderDevice {
                    pairing_id: "second".to_owned(),
                    name: "Phone B".to_owned(),
                    needs_repair: false,
                },
            ],
        }
    );
    assert!(reg.reconciled());
    assert_eq!(reg.pairing_action(), Some(PairingStart::AddSender));
    assert_eq!(
        reg.sender_label("first".to_owned()).unwrap().as_deref(),
        Some("Σender")
    );
    assert_eq!(reg.sender_label("missing".to_owned()).unwrap(), None);

    // Invalid names fail without mutating the existing label.
    for (candidate, expected) in [
        ("", SenderNameError::Empty),
        (" \t\u{3000}\u{001c}\u{001f}", SenderNameError::Empty),
        ("ςENDER", SenderNameError::Duplicate),
        (&"🚀".repeat(41), SenderNameError::TooLong),
    ] {
        assert_eq!(
            reg.rename_sender("second".to_owned(), candidate.to_owned()),
            Err(expected),
            "candidate {candidate:?} must fail with {expected:?}"
        );
        assert_eq!(
            reg.sender_label("second".to_owned()).unwrap().as_deref(),
            Some("Phone B")
        );
    }

    // Missing pairing maps to Storage error.
    assert_eq!(
        reg.rename_sender("missing".to_owned(), "Valid".to_owned()),
        Err(SenderNameError::Storage)
    );

    // Trims whitespace and U+001C..=U+001F, keeps 40 Unicode scalars (4-byte emoji), and does not trim U+0085.
    let forty_emoji = "🚀".repeat(40);
    let renamed = reg
        .rename_sender(
            "second".to_owned(),
            format!("\u{3000}\u{001c}{forty_emoji}\u{001f}\t"),
        )
        .unwrap();
    assert_eq!(renamed, forty_emoji);
    assert_eq!(
        reg.sender_label("second".to_owned()).unwrap().as_deref(),
        Some(forty_emoji.as_str())
    );

    let nel_kept = reg
        .rename_sender("second".to_owned(), "\u{0085}Office\u{0085}".to_owned())
        .unwrap();
    assert_eq!(nel_kept, "\u{0085}Office\u{0085}");

    core.stop();
}

#[test]
fn delete_unreadable_pairing_removes_only_corrupted_pairings() {
    let dir = tempfile::tempdir().unwrap();
    let reg_path = dir.path().join("registration.json");
    let valid_key = XorProtector::cipher(&[9u8; 32]);
    let corrupted_key = XorProtector::cipher(&[1u8; 5]); // wrong length -> unreadable
    let token = XorProtector::cipher(b"receiver-token-2");
    fs::write(
        &reg_path,
        format!(
            r#"{{
                "version": 6,
                "receiver_id": "receiver-1",
                "protected_receiver_token": {token:?},
                "active_pairings": {{
                    "healthy": {{"sender_id": "sender-1", "protected_key": {valid_key:?}, "name": "Healthy"}},
                    "broken": {{"sender_id": "sender-2", "protected_key": {corrupted_key:?}, "name": "Broken"}}
                }}
            }}"#
        ),
    )
    .unwrap();

    let core = Core::start(
        dir.path().to_string_lossy().into_owned(),
        XorProtector::new(),
        true,
        CountingWaker::new(),
    )
    .unwrap();
    let reg = core.receiver_registration();

    let snapshot = reg.snapshot();
    assert_eq!(snapshot.status, RegistrationStatus::Registered);
    assert_eq!(snapshot.pairings.len(), 2);
    assert!(
        snapshot
            .pairings
            .iter()
            .any(|device| device.pairing_id == "broken" && device.needs_repair)
    );
    assert!(
        snapshot
            .pairings
            .iter()
            .any(|device| device.pairing_id == "healthy" && !device.needs_repair)
    );

    // Readable pairing cannot be deleted through delete_unreadable_pairing.
    assert!(matches!(
        reg.delete_unreadable_pairing("healthy".to_owned()),
        Err(CoreError::InvalidInput { .. })
    ));
    // Non-existent pairing returns NotFound.
    assert!(matches!(
        reg.delete_unreadable_pairing("missing".to_owned()),
        Err(CoreError::NotFound { .. })
    ));

    // Unreadable pairing is deleted cleanly.
    reg.delete_unreadable_pairing("broken".to_owned()).unwrap();
    let after = reg.snapshot();
    assert_eq!(after.pairings.len(), 1);
    assert_eq!(after.pairings[0].pairing_id, "healthy");

    // Pairing availability checks reflect revoked/credential states.
    assert!(reg.pairing_unavailable(DeliveryStatus::Revoked, false, PairingProgress::Preparing));
    assert!(!reg.pairing_unavailable(DeliveryStatus::Ready, false, PairingProgress::Preparing));

    core.stop();
}

#[test]
fn pairing_operation_cancels_in_flight_attempt_and_refreshes_terminal_failure() {
    let dir = tempfile::tempdir().unwrap();
    let session = AtomicSessionState::unlocked(1);
    let core = Core::start(
        dir.path().to_string_lossy().into_owned(),
        XorProtector::new(),
        true,
        CountingWaker::new(),
    )
    .unwrap();

    assert!(core.pairing_operation().is_none());

    // Start an active pairing attempt against a held loopback TCP listener so TLS handshake stays
    // in-flight until explicitly cancelled.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let service = Service::new(format!(
        "https://127.0.0.1:{}",
        listener.local_addr().unwrap().port()
    ))
    .unwrap();
    let active = core
        .start_pairing(
            Some(service),
            PairingStart::PairOrResume,
            settings(Arc::clone(&session)),
        )
        .unwrap();
    let _held_connection = listener.accept().unwrap();
    assert!(!active.adding_sender());
    assert!(!active.recovering_receiver());
    assert_eq!(active.progress(), PairingProgress::Preparing);
    assert!(active.enrollment_active());
    assert!(active.qr().is_none());
    assert!(core.pairing_operation().is_some());

    active.cancel();
    wait_for(|| {
        active.progress()
            == PairingProgress::Finished {
                outcome: PairingOutcome::Canceled,
            }
    });
    assert!(!active.enrollment_active());
    assert_eq!(active.delivery_status(), DeliveryStatus::Unregistered);

    // Refreshing the terminal attempt with no configured Service transitions to CreateFailed.
    let retry = core
        .refresh_pairing(active, None, settings(session))
        .unwrap()
        .expect("refreshing Canceled starts a new pairing operation");
    wait_for(|| {
        retry.progress()
            == PairingProgress::Finished {
                outcome: PairingOutcome::CreateFailed,
            }
    });
    assert!(!retry.enrollment_active());
    assert!(retry.qr().is_none());
    assert_eq!(retry.delivery_status(), DeliveryStatus::Unconfigured);
    assert!(core.pairing_operation().is_some());

    core.stop();
}
