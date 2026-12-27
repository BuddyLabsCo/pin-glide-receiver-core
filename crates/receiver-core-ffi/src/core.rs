use std::{path::PathBuf, sync::Arc};

use crate::{
    callbacks::{EventWaker, ForeignSecretProtector, SecretProtector},
    delivery::{DeliveryStatus, LatestOtp, PopupClose, PopupUpdate, ReceivedSms},
    errors::CoreError,
    pairing::{PairingOperation, PairingStart, PairingStatus, ReceptionStartup},
    registration::ReceiverRegistration,
    service::{PairingSettings, Service},
    settings::{ModelSource, SettingsSnapshot},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq, uniffi::Record)]
pub struct Snapshot {
    pub delivery: DeliveryStatus,
    pub pairing: Option<PairingStatus>,
}

impl From<receiver_core::Snapshot> for Snapshot {
    fn from(value: receiver_core::Snapshot) -> Self {
        let receiver_core::Snapshot { delivery, pairing } = value;
        Self {
            delivery: DeliveryStatus::from(delivery),
            pairing: pairing.map(PairingStatus::from),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, uniffi::Enum)]
pub enum Command {
    CancelPairing,
    SessionLocked,
    SessionUnlocked { epoch: u64 },
    PopupClosed { order: u64, reason: PopupClose },
    Refresh,
}

impl From<Command> for receiver_core::Command {
    fn from(value: Command) -> Self {
        match value {
            Command::CancelPairing => Self::CancelPairing,
            Command::SessionLocked => Self::SessionLocked,
            Command::SessionUnlocked { epoch } => Self::SessionUnlocked { epoch },
            Command::PopupClosed { order, reason } => Self::PopupClosed {
                order,
                reason: reason.into(),
            },
            Command::Refresh => Self::Refresh,
        }
    }
}

#[derive(Clone, uniffi::Enum)]
pub enum Event {
    Refresh,
    State { snapshot: Snapshot },
    Original { message: ReceivedSms },
    PopupUpdate { update: Arc<PopupUpdate> },
}

impl From<receiver_core::Event> for Event {
    fn from(value: receiver_core::Event) -> Self {
        match value {
            receiver_core::Event::Refresh => Self::Refresh,
            receiver_core::Event::State(snapshot) => Self::State {
                snapshot: Snapshot::from(snapshot),
            },
            receiver_core::Event::Original(message) => Self::Original {
                message: ReceivedSms::from(message),
            },
            receiver_core::Event::PopupUpdate(update) => Self::PopupUpdate {
                update: Arc::new(PopupUpdate::from_core(update)),
            },
        }
    }
}

#[derive(Clone, uniffi::Record)]
pub struct ReceptionStart {
    pub startup: ReceptionStartup,
    pub operation: Option<Arc<PairingOperation>>,
}

#[derive(uniffi::Object)]
pub struct Core {
    inner: receiver_core::Core,
}

#[uniffi::export]
impl Core {
    #[uniffi::constructor]
    pub fn start(
        storage_dir: String,
        protector: Arc<dyn SecretProtector>,
        configured: bool,
        waker: Arc<dyn EventWaker>,
    ) -> Result<Arc<Self>, CoreError> {
        let storage = receiver_core::Storage::new(
            PathBuf::from(storage_dir),
            Arc::new(ForeignSecretProtector::new(protector)),
        );
        let inner = receiver_core::Core::start(storage, configured, move || waker.wake())
            .map_err(CoreError::from)?;
        Ok(Arc::new(Self { inner }))
    }

    pub fn start_receiver(
        &self,
        service: Option<Arc<Service>>,
        settings: Arc<PairingSettings>,
    ) -> Result<ReceptionStart, CoreError> {
        let (startup, operation) = self
            .inner
            .start_receiver(service.map(|svc| svc.inner()), settings.to_core())
            .map_err(CoreError::from)?;
        Ok(ReceptionStart {
            startup: ReceptionStartup::from(startup),
            operation: operation.map(|op| Arc::new(PairingOperation::from_core(op))),
        })
    }

    pub fn start_pairing(
        &self,
        service: Option<Arc<Service>>,
        start: PairingStart,
        settings: Arc<PairingSettings>,
    ) -> Result<Arc<PairingOperation>, CoreError> {
        let operation = self
            .inner
            .start_pairing(
                service.map(|svc| svc.inner()),
                start.into(),
                settings.to_core(),
            )
            .map_err(CoreError::from)?;
        Ok(Arc::new(PairingOperation::from_core(operation)))
    }

    pub fn refresh_pairing(
        &self,
        previous: Arc<PairingOperation>,
        service: Option<Arc<Service>>,
        settings: Arc<PairingSettings>,
    ) -> Result<Option<Arc<PairingOperation>>, CoreError> {
        let operation = self
            .inner
            .refresh_pairing(
                previous.inner(),
                service.map(|svc| svc.inner()),
                settings.to_core(),
            )
            .map_err(CoreError::from)?;
        Ok(operation.map(|op| Arc::new(PairingOperation::from_core(op))))
    }

    pub fn pairing_operation(&self) -> Option<Arc<PairingOperation>> {
        self.inner
            .pairing_operation()
            .map(|op| Arc::new(PairingOperation::from_core(op)))
    }

    pub fn receiver_registration(&self) -> Arc<ReceiverRegistration> {
        Arc::new(ReceiverRegistration::from_core(
            self.inner.receiver_registration(),
        ))
    }

    pub fn settings(&self) -> SettingsSnapshot {
        SettingsSnapshot::from(self.inner.settings())
    }

    pub fn set_extraction_enabled(&self, enabled: bool) -> Result<(), CoreError> {
        self.inner
            .set_extraction_enabled(enabled)
            .map_err(CoreError::from)
    }

    pub fn set_model_source(&self, source: ModelSource) -> Result<(), CoreError> {
        self.inner
            .set_model_source(source.into())
            .map_err(CoreError::from)
    }

    pub fn save_custom_model(
        &self,
        base_url: String,
        model_name: String,
        effort: String,
        new_key: Option<String>,
    ) -> Result<(), CoreError> {
        self.inner
            .save_custom_model(&base_url, &model_name, &effort, new_key.as_deref())
            .map_err(CoreError::from)
    }

    pub fn reveal_custom_key(&self, base_url: String) -> Result<String, CoreError> {
        let secret = self
            .inner
            .reveal_custom_key(&base_url)
            .map_err(CoreError::from)?;
        Ok((*secret).clone())
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot::from(self.inner.snapshot())
    }

    pub fn next_event(&self) -> Option<Event> {
        self.inner.next_event().map(Event::from)
    }

    pub fn latest_otp(&self) -> Option<Arc<LatestOtp>> {
        self.inner
            .latest_otp()
            .map(|otp| Arc::new(LatestOtp::from_core(otp)))
    }

    pub fn submit(&self, command: Command) -> Result<(), CoreError> {
        self.inner
            .commands
            .submit(command.into())
            .map_err(CoreError::from)
    }

    pub fn popup_undisplayable(&self, order: u64) -> Result<(), CoreError> {
        self.inner
            .commands
            .popup_undisplayable(order)
            .map_err(CoreError::from)
    }

    /// Explicitly stop settings, pairing, reception, and cleanup workers.
    ///
    /// Hosts must invoke `stop()` on shutdown and must never call `stop()` from
    /// inside any foreign callback (`SecretProtector`, `EventWaker`, or
    /// `SessionStateProvider`).
    pub fn stop(&self) {
        self.inner.stop();
    }
}
