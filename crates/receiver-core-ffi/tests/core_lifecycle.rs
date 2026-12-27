mod support;

use std::{fs, sync::Arc};

use receiver_core_ffi::{
    Command, Core, CoreError, DeliveryStatus, Event, LatestOtp, ModelSource, PairingOutcome,
    PairingProgress, PairingStart, PopupClose, PopupSource, PopupUpdate, ReceivedSms,
    ReceptionStartup, SenderNameError, SessionStateProvider, Snapshot,
};
use support::{AtomicSessionState, CountingWaker, XorProtector, settings, wait_for};

#[test]
fn event_waker_fires_on_empty_to_non_empty_and_drains_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let waker = CountingWaker::new();
    let core = Core::start(
        dir.path().to_string_lossy().into_owned(),
        XorProtector::new(),
        true,
        Arc::clone(&waker) as Arc<_>,
    )
    .unwrap();

    // Core::start enqueues the initial snapshot and triggers one wake.
    assert_eq!(waker.count(), 1);
    assert_eq!(
        core.snapshot(),
        Snapshot {
            delivery: DeliveryStatus::Unregistered,
            pairing: None,
        }
    );
    match core.next_event() {
        Some(Event::State { snapshot }) => {
            assert_eq!(snapshot.delivery, DeliveryStatus::Unregistered);
            assert_eq!(snapshot.pairing, None);
        }
        other => panic!("expected initial State event, got {}", event_kind(&other)),
    }
    assert!(core.next_event().is_none());

    // Queue empty -> non-empty wakes once; a second queued event does not double-wake.
    core.submit(Command::Refresh).unwrap();
    assert_eq!(waker.count(), 2);
    core.submit(Command::Refresh).unwrap();
    assert_eq!(waker.count(), 2);

    assert!(matches!(core.next_event(), Some(Event::Refresh)));
    assert!(matches!(core.next_event(), Some(Event::Refresh)));
    assert!(core.next_event().is_none());

    // After draining completely, the next event wakes again.
    core.submit(Command::Refresh).unwrap();
    assert_eq!(waker.count(), 3);
    assert!(matches!(core.next_event(), Some(Event::Refresh)));
    core.stop();
}

#[test]
fn unconfigured_core_starts_with_unconfigured_delivery_and_stops_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let session = AtomicSessionState::unlocked(1);
    let core = Core::start(
        dir.path().to_string_lossy().into_owned(),
        XorProtector::new(),
        false,
        CountingWaker::new(),
    )
    .unwrap();

    assert_eq!(core.snapshot().delivery, DeliveryStatus::Unconfigured);
    let started = core
        .start_receiver(None, settings(Arc::clone(&session)))
        .unwrap();
    assert_eq!(started.startup, ReceptionStartup::Unregistered);
    assert!(started.operation.is_none());
    assert_eq!(core.snapshot().delivery, DeliveryStatus::Unconfigured);
    assert!(core.latest_otp().is_none());

    // Lock-free session state transitions and popup close commands succeed while active.
    assert_eq!(session.unlocked_epoch(), Some(1));
    session.set_locked();
    assert_eq!(session.unlocked_epoch(), None);
    core.submit(Command::SessionLocked).unwrap();
    session.set_unlocked(2);
    assert_eq!(session.unlocked_epoch(), Some(2));
    core.submit(Command::SessionUnlocked { epoch: 2 }).unwrap();

    for (order, reason) in [
        (1, PopupClose::Dismissed),
        (2, PopupClose::Expired),
        (3, PopupClose::Evicted),
        (4, PopupClose::Locked),
    ] {
        core.submit(Command::PopupClosed { order, reason }).unwrap();
    }
    core.popup_undisplayable(5).unwrap();

    let registration = core.receiver_registration();
    core.stop();
    // Repeated stop is a safe idempotent no-op.
    core.stop();

    assert_stopped_mutations_fail(&core, &registration, &session);
}

fn assert_stopped_mutations_fail(
    core: &Core,
    registration: &receiver_core_ffi::ReceiverRegistration,
    session: &Arc<AtomicSessionState>,
) {
    assert!(core.next_event().is_none());
    assert!(core.latest_otp().is_none());
    assert!(matches!(
        core.submit(Command::Refresh),
        Err(CoreError::Stopped { .. })
    ));
    assert!(matches!(
        core.submit(Command::SessionLocked),
        Err(CoreError::Stopped { .. })
    ));
    assert!(matches!(
        core.popup_undisplayable(1),
        Err(CoreError::Stopped { .. })
    ));
    assert!(matches!(
        core.set_extraction_enabled(true),
        Err(CoreError::Stopped { .. })
    ));
    assert!(matches!(
        core.set_model_source(ModelSource::Custom),
        Err(CoreError::Stopped { .. })
    ));
    assert!(matches!(
        core.save_custom_model(
            "https://models.example.com/v1".to_owned(),
            "model-a".to_owned(),
            String::new(),
            Some("secret".to_owned()),
        ),
        Err(CoreError::Stopped { .. })
    ));
    assert!(matches!(
        core.start_receiver(None, settings(Arc::clone(session))),
        Err(CoreError::Stopped { .. })
    ));
    assert!(matches!(
        core.start_pairing(
            None,
            PairingStart::PairOrResume,
            settings(Arc::clone(session))
        ),
        Err(CoreError::Stopped { .. })
    ));
    assert_eq!(
        registration.rename_sender("pair-1".to_owned(), "Desk".to_owned()),
        Err(SenderNameError::Storage)
    );
    assert!(matches!(
        registration.delete_unreadable_pairing("pair-1".to_owned()),
        Err(CoreError::Stopped { .. })
    ));
}

#[test]
fn start_receiver_reports_unavailable_storage_and_refresh_recovers_after_fix() {
    let dir = tempfile::tempdir().unwrap();
    let reg_path = dir.path().join("registration.json");
    fs::write(&reg_path, br#"{"version":99}"#).unwrap();

    let session = AtomicSessionState::unlocked(1);
    let core = Core::start(
        dir.path().to_string_lossy().into_owned(),
        XorProtector::new(),
        true,
        CountingWaker::new(),
    )
    .unwrap();

    let started = core
        .start_receiver(None, settings(Arc::clone(&session)))
        .unwrap();
    assert_eq!(started.startup, ReceptionStartup::Unavailable);
    let unavailable = started
        .operation
        .expect("unavailable startup returns retry handle");
    let expected_failure = PairingProgress::Finished {
        outcome: PairingOutcome::EnrollmentUnavailable,
    };
    wait_for(|| unavailable.progress() == expected_failure);
    assert_eq!(
        core.snapshot().delivery,
        DeliveryStatus::RegistrationUnavailable
    );

    // Retry while storage is still unavailable produces a fresh operation superseding the first.
    let retry = core
        .refresh_pairing(
            Arc::clone(&unavailable),
            None,
            settings(Arc::clone(&session)),
        )
        .unwrap()
        .expect("retrying still-unavailable storage returns a new operation");
    wait_for(|| retry.progress() == expected_failure);

    // Replace with a valid v6 registration missing its credential.
    fs::write(
        &reg_path,
        br#"{"version":6,"receiver_id":"receiver-1","active_pairings":{}}"#,
    )
    .unwrap();
    // Reusing the superseded handle fails with CoreError::Stopped.
    assert!(matches!(
        core.refresh_pairing(unavailable, None, settings(Arc::clone(&session))),
        Err(CoreError::Stopped { .. })
    ));
    // Refreshing the current handle resumes MissingCredential reception with no pairing operation.
    let refreshed = core
        .refresh_pairing(retry, None, settings(session))
        .unwrap();
    assert!(refreshed.is_none());
    assert_eq!(core.snapshot().delivery, DeliveryStatus::MissingCredential);
    core.stop();
}

#[test]
fn popup_source_and_latest_otp_ffi_surface_contracts_compile() {
    // Compile-time verification of exported PopupSource, LatestOtp, ReceivedSms, and PopupUpdate
    // surfaces across the external FFI boundary without touching receiver-core internals.
    fn inspect_popup_source(source: &PopupSource) -> (u64, bool, bool, Option<PopupClose>) {
        (
            source.order(),
            source.is_active(),
            source.is_paired(),
            source.closed(),
        )
    }

    fn inspect_latest_otp(otp: &LatestOtp) -> (String, u64, bool) {
        (otp.code(), otp.order(), otp.is_current())
    }

    fn inspect_event(event: Event) {
        match event {
            Event::Refresh => {}
            Event::State { snapshot } => {
                let _ = (snapshot.delivery, snapshot.pairing);
            }
            Event::Original {
                message:
                    ReceivedSms {
                        original,
                        sender_name,
                        source,
                        display_epoch,
                        otp,
                    },
            } => {
                let _ = (
                    original.arrival.time,
                    original.arrival.order,
                    original.arrival.unlocked_epoch,
                    original.source_time,
                    original.pairing_id,
                    original.body,
                    sender_name,
                    inspect_popup_source(&source),
                    display_epoch,
                    otp,
                );
            }
            Event::PopupUpdate {
                update:
                    PopupUpdate {
                        source,
                        state,
                        is_current,
                    },
            } => {
                let _ = (inspect_popup_source(&source), state, is_current);
            }
        }
    }

    let _ = (inspect_popup_source, inspect_latest_otp, inspect_event);
}

fn event_kind(event: &Option<Event>) -> &'static str {
    match event {
        None => "None",
        Some(Event::Refresh) => "Refresh",
        Some(Event::State { .. }) => "State",
        Some(Event::Original { .. }) => "Original",
        Some(Event::PopupUpdate { .. }) => "PopupUpdate",
    }
}
