//! Production-only UniFFI facade crate for `receiver-core`.

uniffi::setup_scaffolding!();

mod callbacks;
mod core;
mod delivery;
mod errors;
mod pairing;
pub mod platform;
mod registration;
mod service;
mod settings;

pub use callbacks::{EventWaker, SecretProtector, SessionStateProvider};
pub use core::{Command, Core, Event, ReceptionStart, Snapshot};
pub use delivery::{
    Arrival, DeliveryStatus, ExtractionState, LatestOtp, Original, PopupClose, PopupSource,
    PopupUpdate, ReceivedSms, Sms,
};
pub use errors::{CoreError, CreateError, SenderNameError, ValidationError};
pub use pairing::{
    PairingOperation, PairingOutcome, PairingProgress, PairingQr, PairingStart, PairingStatus,
    QrMatrix, ReceptionStartup, SessionState,
};
pub use registration::{
    ReceiverRegistration, RegistrationSnapshot, RegistrationStatus, SenderDevice,
};
pub use service::{Connectivity, ConnectivitySource, PairingSettings, Service};
pub use settings::{
    CustomModel, ModelSource, SettingsSnapshot, custom_model_can_reuse_key,
    custom_model_is_configured, custom_model_same_origin, custom_model_valid_base_url,
};
