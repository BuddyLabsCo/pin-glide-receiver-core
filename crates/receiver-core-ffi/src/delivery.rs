use std::{
    sync::Arc,
    time::{Duration, SystemTime},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq, uniffi::Enum)]
pub enum DeliveryStatus {
    Unregistered,
    Connecting,
    Ready,
    Disconnected,
    Occupied,
    Protocol,
    Heartbeat,
    Suspended,
    Credential,
    MissingCredential,
    RegistrationUnavailable,
    Revoked,
    Unconfigured,
}

impl From<receiver_core::DeliveryStatus> for DeliveryStatus {
    fn from(value: receiver_core::DeliveryStatus) -> Self {
        match value {
            receiver_core::DeliveryStatus::Unregistered => Self::Unregistered,
            receiver_core::DeliveryStatus::Connecting => Self::Connecting,
            receiver_core::DeliveryStatus::Ready => Self::Ready,
            receiver_core::DeliveryStatus::Disconnected => Self::Disconnected,
            receiver_core::DeliveryStatus::Occupied => Self::Occupied,
            receiver_core::DeliveryStatus::Protocol => Self::Protocol,
            receiver_core::DeliveryStatus::Heartbeat => Self::Heartbeat,
            receiver_core::DeliveryStatus::Suspended => Self::Suspended,
            receiver_core::DeliveryStatus::Credential => Self::Credential,
            receiver_core::DeliveryStatus::MissingCredential => Self::MissingCredential,
            receiver_core::DeliveryStatus::RegistrationUnavailable => Self::RegistrationUnavailable,
            receiver_core::DeliveryStatus::Revoked => Self::Revoked,
            receiver_core::DeliveryStatus::Unconfigured => Self::Unconfigured,
        }
    }
}

impl From<DeliveryStatus> for receiver_core::DeliveryStatus {
    fn from(value: DeliveryStatus) -> Self {
        match value {
            DeliveryStatus::Unregistered => Self::Unregistered,
            DeliveryStatus::Connecting => Self::Connecting,
            DeliveryStatus::Ready => Self::Ready,
            DeliveryStatus::Disconnected => Self::Disconnected,
            DeliveryStatus::Occupied => Self::Occupied,
            DeliveryStatus::Protocol => Self::Protocol,
            DeliveryStatus::Heartbeat => Self::Heartbeat,
            DeliveryStatus::Suspended => Self::Suspended,
            DeliveryStatus::Credential => Self::Credential,
            DeliveryStatus::MissingCredential => Self::MissingCredential,
            DeliveryStatus::RegistrationUnavailable => Self::RegistrationUnavailable,
            DeliveryStatus::Revoked => Self::Revoked,
            DeliveryStatus::Unconfigured => Self::Unconfigured,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, uniffi::Enum)]
pub enum PopupClose {
    Dismissed,
    Expired,
    Evicted,
    Locked,
}

impl From<receiver_core::PopupClose> for PopupClose {
    fn from(value: receiver_core::PopupClose) -> Self {
        match value {
            receiver_core::PopupClose::Dismissed => Self::Dismissed,
            receiver_core::PopupClose::Expired => Self::Expired,
            receiver_core::PopupClose::Evicted => Self::Evicted,
            receiver_core::PopupClose::Locked => Self::Locked,
        }
    }
}

impl From<PopupClose> for receiver_core::PopupClose {
    fn from(value: PopupClose) -> Self {
        match value {
            PopupClose::Dismissed => Self::Dismissed,
            PopupClose::Expired => Self::Expired,
            PopupClose::Evicted => Self::Evicted,
            PopupClose::Locked => Self::Locked,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, uniffi::Enum)]
pub enum ExtractionState {
    Pending,
    Finished { code: Option<String> },
}

impl From<&receiver_core::ExtractionState> for ExtractionState {
    fn from(value: &receiver_core::ExtractionState) -> Self {
        match value {
            receiver_core::ExtractionState::Pending => Self::Pending,
            receiver_core::ExtractionState::Finished(code) => Self::Finished { code: code.clone() },
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, uniffi::Record)]
pub struct Arrival {
    pub time: SystemTime,
    pub order: u64,
    pub unlocked_epoch: Option<u64>,
}

impl From<receiver_core::Arrival> for Arrival {
    fn from(value: receiver_core::Arrival) -> Self {
        let receiver_core::Arrival {
            time,
            order,
            unlocked_epoch,
        } = value;
        Self {
            time,
            order,
            unlocked_epoch,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, uniffi::Record)]
pub struct Original {
    pub arrival: Arrival,
    pub source_time: SystemTime,
    pub pairing_id: String,
    pub body: String,
}

impl From<receiver_core::Original> for Original {
    fn from(value: receiver_core::Original) -> Self {
        let receiver_core::Original {
            arrival,
            source_time,
            pairing_id,
            body,
        } = value;
        Self {
            arrival: Arrival::from(arrival),
            source_time: offset_date_time_to_system_time(source_time),
            pairing_id,
            body,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, uniffi::Record)]
pub struct Sms {
    pub body: String,
    pub otp: String,
}

impl From<receiver_core::Sms> for Sms {
    fn from(value: receiver_core::Sms) -> Self {
        let receiver_core::Sms { body, otp } = value;
        Self { body, otp }
    }
}

#[derive(uniffi::Object)]
pub struct PopupSource {
    inner: receiver_core::PopupSource,
}

impl PopupSource {
    pub(crate) fn from_core(inner: receiver_core::PopupSource) -> Self {
        Self { inner }
    }
}

#[uniffi::export]
impl PopupSource {
    pub fn order(&self) -> u64 {
        self.inner.order()
    }

    pub fn is_active(&self) -> bool {
        self.inner.is_active()
    }

    pub fn is_paired(&self) -> bool {
        self.inner.is_paired()
    }

    pub fn closed(&self) -> Option<PopupClose> {
        self.inner.closed().map(PopupClose::from)
    }
}

#[derive(Clone, uniffi::Record)]
pub struct ReceivedSms {
    pub original: Original,
    pub sender_name: String,
    pub source: Arc<PopupSource>,
    pub display_epoch: Option<u64>,
    pub otp: String,
}

impl From<receiver_core::ReceivedSms> for ReceivedSms {
    fn from(value: receiver_core::ReceivedSms) -> Self {
        let receiver_core::ReceivedSms {
            original,
            sender_name,
            source,
            display_epoch,
            otp,
        } = value;
        Self {
            original: Original::from(original),
            sender_name,
            source: Arc::new(PopupSource::from_core(source)),
            display_epoch,
            otp,
        }
    }
}

#[derive(uniffi::Object)]
pub struct PopupUpdate {
    inner: receiver_core::PopupUpdate,
}

impl PopupUpdate {
    pub(crate) fn from_core(inner: receiver_core::PopupUpdate) -> Self {
        Self { inner }
    }
}

#[uniffi::export]
impl PopupUpdate {
    pub fn source(&self) -> Arc<PopupSource> {
        Arc::new(PopupSource::from_core(self.inner.source.clone()))
    }

    pub fn state(&self) -> ExtractionState {
        ExtractionState::from(&self.inner.state)
    }

    pub fn is_current(&self) -> bool {
        self.inner.is_current()
    }
}

#[derive(uniffi::Object)]
pub struct LatestOtp {
    inner: receiver_core::LatestOtp,
}

impl LatestOtp {
    pub(crate) fn from_core(inner: receiver_core::LatestOtp) -> Self {
        Self { inner }
    }
}

#[uniffi::export]
impl LatestOtp {
    pub fn code(&self) -> String {
        self.inner.code().to_owned()
    }

    pub fn order(&self) -> u64 {
        self.inner.order()
    }

    pub fn is_current(&self) -> bool {
        self.inner.is_current()
    }
}

pub(crate) fn offset_date_time_to_system_time(value: time::OffsetDateTime) -> SystemTime {
    let seconds = value.unix_timestamp();
    let nanos = value.nanosecond();
    if seconds >= 0 {
        let duration = Duration::new(seconds.unsigned_abs(), nanos);
        SystemTime::UNIX_EPOCH
            .checked_add(duration)
            .unwrap_or(SystemTime::UNIX_EPOCH)
    } else {
        let abs_seconds = seconds.unsigned_abs();
        let (sub_secs, sub_nanos) = if nanos == 0 {
            (abs_seconds, 0)
        } else {
            (abs_seconds - 1, 1_000_000_000 - nanos)
        };
        let duration = Duration::new(sub_secs, sub_nanos);
        SystemTime::UNIX_EPOCH
            .checked_sub(duration)
            .unwrap_or(SystemTime::UNIX_EPOCH)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_post_and_pre_epoch_utc_timestamps() {
        let post = time::OffsetDateTime::from_unix_timestamp_nanos(1_700_000_000_123_456_789)
            .expect("valid post-epoch timestamp");
        let converted = offset_date_time_to_system_time(post);
        assert_eq!(
            converted
                .duration_since(SystemTime::UNIX_EPOCH)
                .expect("after epoch"),
            Duration::new(1_700_000_000, 123_456_789)
        );

        let pre = time::OffsetDateTime::from_unix_timestamp_nanos(-800_000_000)
            .expect("valid pre-epoch timestamp");
        let converted = offset_date_time_to_system_time(pre);
        assert_eq!(
            SystemTime::UNIX_EPOCH
                .duration_since(converted)
                .expect("before epoch"),
            Duration::new(0, 800_000_000)
        );

        let exact_pre = time::OffsetDateTime::from_unix_timestamp(-5).expect("valid timestamp");
        let converted = offset_date_time_to_system_time(exact_pre);
        assert_eq!(
            SystemTime::UNIX_EPOCH
                .duration_since(converted)
                .expect("before epoch"),
            Duration::new(5, 0)
        );
    }
}
