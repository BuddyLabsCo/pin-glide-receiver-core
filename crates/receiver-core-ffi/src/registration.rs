use crate::{
    delivery::DeliveryStatus,
    errors::{CoreError, SenderNameError},
    pairing::{PairingProgress, PairingStart},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq, uniffi::Enum)]
pub enum RegistrationStatus {
    Unregistered,
    Registered,
    MissingCredential,
    Malformed,
    Unavailable,
    Revoked,
}

impl From<receiver_core::RegistrationStatus> for RegistrationStatus {
    fn from(value: receiver_core::RegistrationStatus) -> Self {
        match value {
            receiver_core::RegistrationStatus::Unregistered => Self::Unregistered,
            receiver_core::RegistrationStatus::Registered => Self::Registered,
            receiver_core::RegistrationStatus::MissingCredential => Self::MissingCredential,
            receiver_core::RegistrationStatus::Malformed => Self::Malformed,
            receiver_core::RegistrationStatus::Unavailable => Self::Unavailable,
            receiver_core::RegistrationStatus::Revoked => Self::Revoked,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, uniffi::Record)]
pub struct SenderDevice {
    pub pairing_id: String,
    pub name: String,
    pub needs_repair: bool,
}

impl From<receiver_core::SenderDevice> for SenderDevice {
    fn from(value: receiver_core::SenderDevice) -> Self {
        let receiver_core::SenderDevice {
            pairing_id,
            name,
            needs_repair,
        } = value;
        Self {
            pairing_id,
            name,
            needs_repair,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, uniffi::Record)]
pub struct RegistrationSnapshot {
    pub status: RegistrationStatus,
    pub pairings: Vec<SenderDevice>,
}

impl From<receiver_core::RegistrationSnapshot> for RegistrationSnapshot {
    fn from(value: receiver_core::RegistrationSnapshot) -> Self {
        let receiver_core::RegistrationSnapshot { status, pairings } = value;
        Self {
            status: RegistrationStatus::from(status),
            pairings: pairings.into_iter().map(SenderDevice::from).collect(),
        }
    }
}

#[derive(uniffi::Object)]
pub struct ReceiverRegistration {
    inner: receiver_core::ReceiverRegistration,
}

impl ReceiverRegistration {
    pub(crate) fn from_core(inner: receiver_core::ReceiverRegistration) -> Self {
        Self { inner }
    }
}

#[uniffi::export]
impl ReceiverRegistration {
    pub fn snapshot(&self) -> RegistrationSnapshot {
        RegistrationSnapshot::from(self.inner.snapshot())
    }

    pub fn pairing_action(&self) -> Option<PairingStart> {
        self.inner.pairing_action().map(PairingStart::from)
    }

    pub fn reconciled(&self) -> bool {
        self.inner.reconciled()
    }

    pub fn pairing_unavailable(
        &self,
        delivery: DeliveryStatus,
        adding: bool,
        progress: PairingProgress,
    ) -> bool {
        let progress = receiver_core::PairingProgress::from(progress);
        self.inner
            .pairing_unavailable(delivery.into(), adding, &progress)
    }

    pub fn sender_label(&self, pairing_id: String) -> Result<Option<String>, CoreError> {
        self.inner
            .sender_label(&pairing_id)
            .map_err(CoreError::from)
    }

    pub fn rename_sender(
        &self,
        pairing_id: String,
        name: String,
    ) -> Result<String, SenderNameError> {
        let utf16: Vec<u16> = name.encode_utf16().collect();
        self.inner
            .rename_sender(&pairing_id, &utf16)
            .map_err(SenderNameError::from)
    }

    pub fn delete_unreadable_pairing(&self, pairing_id: String) -> Result<(), CoreError> {
        self.inner
            .delete_unreadable_pairing(&pairing_id)
            .map_err(CoreError::from)
    }
}
