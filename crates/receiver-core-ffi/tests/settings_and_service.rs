mod support;

use std::{
    fs,
    net::TcpListener,
    sync::{Arc, atomic::Ordering},
};

use receiver_core_ffi::{
    Connectivity, ConnectivitySource, Core, CoreError, CreateError, CustomModel, DeliveryStatus,
    ModelSource, PairingSettings, ReceptionStartup, Service, SettingsSnapshot,
    custom_model_can_reuse_key, custom_model_is_configured, custom_model_same_origin,
    custom_model_valid_base_url,
};
use support::{AtomicSessionState, CountingWaker, XorProtector, wait_for};

#[test]
fn settings_persist_across_restart_and_propagate_protector_errors() {
    let dir = tempfile::tempdir().unwrap();
    let storage_dir = dir.path().to_string_lossy().into_owned();
    let protector = XorProtector::new();
    let core = Core::start(
        storage_dir.clone(),
        Arc::clone(&protector) as Arc<_>,
        true,
        CountingWaker::new(),
    )
    .unwrap();

    assert_eq!(
        core.settings(),
        SettingsSnapshot {
            enabled: false,
            source: ModelSource::BuiltIn,
            custom: None,
        }
    );

    // Saving custom model while disabled or on BuiltIn fails with InvalidInput.
    assert!(matches!(
        core.save_custom_model(
            "https://models.example.com/v1".to_owned(),
            "model-a".to_owned(),
            String::new(),
            Some("sk-live-secret".to_owned()),
        ),
        Err(CoreError::InvalidInput { .. })
    ));

    core.set_model_source(ModelSource::Custom).unwrap();
    core.set_extraction_enabled(true).unwrap();

    // Foreign protect error propagates deterministically as CoreError::Io without mutating settings.
    protector.fail_protect.store(true, Ordering::SeqCst);
    assert!(matches!(
        core.save_custom_model(
            "https://models.example.com/v1".to_owned(),
            "model-a".to_owned(),
            "medium".to_owned(),
            Some("sk-live-secret".to_owned()),
        ),
        Err(CoreError::Io { .. })
    ));
    assert!(core.settings().custom.is_none());
    protector.fail_protect.store(false, Ordering::SeqCst);

    // Save custom model with new key; verify snapshot excludes key material.
    core.save_custom_model(
        "https://models.example.com/v1".to_owned(),
        "model-a".to_owned(),
        "medium".to_owned(),
        Some("sk-live-secret".to_owned()),
    )
    .unwrap();
    assert_eq!(protector.protect_calls.load(Ordering::SeqCst), 2);
    let snapshot = core.settings();
    assert_eq!(
        snapshot,
        SettingsSnapshot {
            enabled: true,
            source: ModelSource::Custom,
            custom: Some(CustomModel {
                base_url: "https://models.example.com/v1".to_owned(),
                model_name: "model-a".to_owned(),
                reasoning_effort: Some("medium".to_owned()),
                has_saved_key: true,
            }),
        }
    );
    assert!(!format!("{snapshot:?}").contains("sk-live-secret"));

    // Foreign unprotect failure propagates deterministically as CoreError::InvalidData.
    protector.fail_unprotect.store(true, Ordering::SeqCst);
    assert!(matches!(
        core.reveal_custom_key("https://models.example.com/v1".to_owned()),
        Err(CoreError::InvalidData { .. })
    ));
    protector.fail_unprotect.store(false, Ordering::SeqCst);

    // Same-origin key reveal succeeds; cross-origin reveal fails with InvalidInput.
    assert_eq!(
        core.reveal_custom_key("https://models.example.com/v2".to_owned())
            .unwrap(),
        "sk-live-secret"
    );
    assert!(matches!(
        core.reveal_custom_key("https://other.example.com/v1".to_owned()),
        Err(CoreError::InvalidInput { .. })
    ));

    // Origin-bound key reuse updates model details without re-sending the key.
    core.save_custom_model(
        "https://models.example.com/v2".to_owned(),
        "model-b".to_owned(),
        String::new(),
        None,
    )
    .unwrap();
    assert!(matches!(
        core.save_custom_model(
            "https://other.example.com/v1".to_owned(),
            "model-b".to_owned(),
            String::new(),
            None,
        ),
        Err(CoreError::InvalidInput { .. })
    ));
    core.stop();
    drop(core);

    // Restarting Core reloads core-settings.json and preserves the protected key.
    let reopened = Core::start(
        storage_dir,
        Arc::clone(&protector) as Arc<_>,
        true,
        CountingWaker::new(),
    )
    .unwrap();
    assert_eq!(
        reopened.settings(),
        SettingsSnapshot {
            enabled: true,
            source: ModelSource::Custom,
            custom: Some(CustomModel {
                base_url: "https://models.example.com/v2".to_owned(),
                model_name: "model-b".to_owned(),
                reasoning_effort: None,
                has_saved_key: true,
            }),
        }
    );
    assert_eq!(
        reopened
            .reveal_custom_key("https://models.example.com/v2".to_owned())
            .unwrap(),
        "sk-live-secret"
    );
    reopened.stop();
}

#[test]
fn custom_model_helpers_match_core_origin_and_reuse_rules() {
    let model = CustomModel {
        base_url: "https://models.example.com/v1".to_owned(),
        model_name: "gpt-mini".to_owned(),
        reasoning_effort: None,
        has_saved_key: true,
    };
    assert!(custom_model_is_configured(model.clone()));
    assert!(custom_model_can_reuse_key(
        model.clone(),
        "https://models.example.com/v2/chat".to_owned()
    ));
    assert!(!custom_model_can_reuse_key(
        model.clone(),
        "https://models.example.com:8443/v1".to_owned()
    ));

    let without_key = CustomModel {
        has_saved_key: false,
        ..model
    };
    assert!(!custom_model_is_configured(without_key.clone()));
    assert!(!custom_model_can_reuse_key(
        without_key,
        "https://models.example.com/v1".to_owned()
    ));

    assert!(custom_model_valid_base_url(
        "https://models.example.com/v1".to_owned()
    ));
    assert!(custom_model_valid_base_url(
        "http://127.0.0.1:8080/v1".to_owned()
    ));
    assert!(custom_model_valid_base_url(
        "http://localhost:11434/v1".to_owned()
    ));
    assert!(!custom_model_valid_base_url(
        "http://models.example.com/v1".to_owned()
    ));
    assert!(!custom_model_valid_base_url(
        "https://user:pass@models.example.com/v1".to_owned()
    ));
    assert!(!custom_model_valid_base_url("not-a-url".to_owned()));

    assert!(custom_model_same_origin(
        "https://models.example.com/v1".to_owned(),
        "https://models.example.com:443/v2".to_owned()
    ));
    assert!(!custom_model_same_origin(
        "https://models.example.com/v1".to_owned(),
        "https://other.example.com/v1".to_owned()
    ));
    assert!(!custom_model_same_origin(
        "http://remote.example.com/v1".to_owned(),
        "http://remote.example.com/v1".to_owned()
    ));
}

#[test]
fn service_enforces_https_only_origins_and_connectivity_updates() {
    let service = Service::new("https://service.example.com/".to_owned()).unwrap();
    assert_eq!(service.origin(), "https://service.example.com");

    let with_port = Service::new("https://service.example.com:8443".to_owned()).unwrap();
    assert_eq!(with_port.origin(), "https://service.example.com:8443");

    for rejected in [
        "http://service.example.com",
        "http://127.0.0.1:8080",
        "http://localhost:8080",
        "https://service.example.com/v2",
        "https://service.example.com/?x=1",
        "https://service.example.com/#frag",
        "https://user:pass@service.example.com",
        "ftp://service.example.com",
        "",
        "not-a-url",
    ] {
        assert_eq!(
            Service::new(rejected.to_owned()).err(),
            Some(CreateError::InvalidOrigin),
            "origin {rejected:?} must be rejected"
        );
    }

    let connectivity = ConnectivitySource::with_initial(Connectivity {
        suspended: true,
        resumes: 0,
        improvements: 0,
    });
    let settings = PairingSettings::new(Arc::clone(&connectivity), AtomicSessionState::unlocked(1));
    assert!(Arc::ptr_eq(&connectivity, &settings.connectivity()));

    // Verify ConnectivitySource suspension and resume transitions are observed by Core reception.
    let dir = tempfile::tempdir().unwrap();
    let token = XorProtector::cipher(b"receiver-token-connectivity");
    fs::write(
        dir.path().join("registration.json"),
        format!(
            r#"{{
                "version": 6,
                "receiver_id": "receiver-1",
                "protected_receiver_token": {token:?},
                "active_pairings": {{}}
            }}"#
        ),
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let loopback_service = Service::new(format!(
        "https://127.0.0.1:{}",
        listener.local_addr().unwrap().port()
    ))
    .unwrap();
    let core = Core::start(
        dir.path().to_string_lossy().into_owned(),
        XorProtector::new(),
        true,
        CountingWaker::new(),
    )
    .unwrap();
    let started = core
        .start_receiver(Some(loopback_service), Arc::clone(&settings))
        .unwrap();
    assert_eq!(started.startup, ReceptionStartup::Registered);
    assert!(started.operation.is_none());
    wait_for(|| core.snapshot().delivery == DeliveryStatus::Suspended);

    settings.connectivity().improved();
    settings.connectivity().set_suspended(false);
    let _held_socket = listener.accept().unwrap();
    wait_for(|| core.snapshot().delivery == DeliveryStatus::Connecting);
    core.stop();
}
