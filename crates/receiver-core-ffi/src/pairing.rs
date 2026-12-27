use crate::delivery::DeliveryStatus;

#[derive(Clone, Copy, Debug, Eq, PartialEq, uniffi::Enum)]
pub enum SessionState {
    AwaitingAuthorization,
    AwaitingConfirmation,
    CredentialReady,
    CredentialIssued,
    Completed,
    Canceled,
    Expired,
    Superseded,
}

impl From<receiver_core::SessionState> for SessionState {
    fn from(value: receiver_core::SessionState) -> Self {
        match value {
            receiver_core::SessionState::AwaitingAuthorization => Self::AwaitingAuthorization,
            receiver_core::SessionState::AwaitingConfirmation => Self::AwaitingConfirmation,
            receiver_core::SessionState::CredentialReady => Self::CredentialReady,
            receiver_core::SessionState::CredentialIssued => Self::CredentialIssued,
            receiver_core::SessionState::Completed => Self::Completed,
            receiver_core::SessionState::Canceled => Self::Canceled,
            receiver_core::SessionState::Expired => Self::Expired,
            receiver_core::SessionState::Superseded => Self::Superseded,
        }
    }
}

impl From<SessionState> for receiver_core::SessionState {
    fn from(value: SessionState) -> Self {
        match value {
            SessionState::AwaitingAuthorization => Self::AwaitingAuthorization,
            SessionState::AwaitingConfirmation => Self::AwaitingConfirmation,
            SessionState::CredentialReady => Self::CredentialReady,
            SessionState::CredentialIssued => Self::CredentialIssued,
            SessionState::Completed => Self::Completed,
            SessionState::Canceled => Self::Canceled,
            SessionState::Expired => Self::Expired,
            SessionState::Superseded => Self::Superseded,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, uniffi::Enum)]
pub enum PairingOutcome {
    CreateFailed,
    EnrollmentUnavailable,
    RecoveryUnavailable,
    Failed,
    Expired,
    Canceled,
    Superseded,
    KeyConfirmed { state: SessionState },
}

impl From<receiver_core::PairingOutcome> for PairingOutcome {
    fn from(value: receiver_core::PairingOutcome) -> Self {
        match value {
            receiver_core::PairingOutcome::CreateFailed => Self::CreateFailed,
            receiver_core::PairingOutcome::EnrollmentUnavailable => Self::EnrollmentUnavailable,
            receiver_core::PairingOutcome::RecoveryUnavailable => Self::RecoveryUnavailable,
            receiver_core::PairingOutcome::Failed => Self::Failed,
            receiver_core::PairingOutcome::Expired => Self::Expired,
            receiver_core::PairingOutcome::Canceled => Self::Canceled,
            receiver_core::PairingOutcome::Superseded => Self::Superseded,
            receiver_core::PairingOutcome::KeyConfirmed(state) => Self::KeyConfirmed {
                state: SessionState::from(state),
            },
        }
    }
}

impl From<PairingOutcome> for receiver_core::PairingOutcome {
    fn from(value: PairingOutcome) -> Self {
        match value {
            PairingOutcome::CreateFailed => Self::CreateFailed,
            PairingOutcome::EnrollmentUnavailable => Self::EnrollmentUnavailable,
            PairingOutcome::RecoveryUnavailable => Self::RecoveryUnavailable,
            PairingOutcome::Failed => Self::Failed,
            PairingOutcome::Expired => Self::Expired,
            PairingOutcome::Canceled => Self::Canceled,
            PairingOutcome::Superseded => Self::Superseded,
            PairingOutcome::KeyConfirmed { state } => Self::KeyConfirmed(state.into()),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, uniffi::Enum)]
pub enum PairingStatus {
    Preparing,
    Waiting { seconds: u64 },
    Confirming,
    Registering,
    Finished { outcome: PairingOutcome },
}

impl From<receiver_core::PairingStatus> for PairingStatus {
    fn from(value: receiver_core::PairingStatus) -> Self {
        match value {
            receiver_core::PairingStatus::Preparing => Self::Preparing,
            receiver_core::PairingStatus::Waiting { seconds } => Self::Waiting { seconds },
            receiver_core::PairingStatus::Confirming => Self::Confirming,
            receiver_core::PairingStatus::Registering => Self::Registering,
            receiver_core::PairingStatus::Finished(outcome) => Self::Finished {
                outcome: PairingOutcome::from(outcome),
            },
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, uniffi::Enum)]
pub enum PairingProgress {
    Preparing,
    Waiting { seconds: u64 },
    Confirming,
    CredentialReady,
    Checking,
    Connecting,
    Completed { pairing_id: String },
    RecoveryConnected,
    Finished { outcome: PairingOutcome },
}

impl From<receiver_core::PairingProgress> for PairingProgress {
    fn from(value: receiver_core::PairingProgress) -> Self {
        match value {
            receiver_core::PairingProgress::Preparing => Self::Preparing,
            receiver_core::PairingProgress::Waiting { seconds } => Self::Waiting { seconds },
            receiver_core::PairingProgress::Confirming => Self::Confirming,
            receiver_core::PairingProgress::CredentialReady => Self::CredentialReady,
            receiver_core::PairingProgress::Checking => Self::Checking,
            receiver_core::PairingProgress::Connecting => Self::Connecting,
            receiver_core::PairingProgress::Completed { pairing_id } => {
                Self::Completed { pairing_id }
            }
            receiver_core::PairingProgress::RecoveryConnected => Self::RecoveryConnected,
            receiver_core::PairingProgress::Finished(outcome) => Self::Finished {
                outcome: PairingOutcome::from(outcome),
            },
        }
    }
}

impl From<PairingProgress> for receiver_core::PairingProgress {
    fn from(value: PairingProgress) -> Self {
        match value {
            PairingProgress::Preparing => Self::Preparing,
            PairingProgress::Waiting { seconds } => Self::Waiting { seconds },
            PairingProgress::Confirming => Self::Confirming,
            PairingProgress::CredentialReady => Self::CredentialReady,
            PairingProgress::Checking => Self::Checking,
            PairingProgress::Connecting => Self::Connecting,
            PairingProgress::Completed { pairing_id } => Self::Completed { pairing_id },
            PairingProgress::RecoveryConnected => Self::RecoveryConnected,
            PairingProgress::Finished { outcome } => Self::Finished(outcome.into()),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, uniffi::Enum)]
pub enum PairingStart {
    PairOrResume,
    ResumePending,
    StartupUnavailable,
    Fresh,
    RecoverReceiver,
    AddSender,
}

impl From<receiver_core::PairingStart> for PairingStart {
    fn from(value: receiver_core::PairingStart) -> Self {
        match value {
            receiver_core::PairingStart::PairOrResume => Self::PairOrResume,
            receiver_core::PairingStart::ResumePending => Self::ResumePending,
            receiver_core::PairingStart::StartupUnavailable => Self::StartupUnavailable,
            receiver_core::PairingStart::Fresh => Self::Fresh,
            receiver_core::PairingStart::RecoverReceiver => Self::RecoverReceiver,
            receiver_core::PairingStart::AddSender => Self::AddSender,
        }
    }
}

impl From<PairingStart> for receiver_core::PairingStart {
    fn from(value: PairingStart) -> Self {
        match value {
            PairingStart::PairOrResume => Self::PairOrResume,
            PairingStart::ResumePending => Self::ResumePending,
            PairingStart::StartupUnavailable => Self::StartupUnavailable,
            PairingStart::Fresh => Self::Fresh,
            PairingStart::RecoverReceiver => Self::RecoverReceiver,
            PairingStart::AddSender => Self::AddSender,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, uniffi::Enum)]
pub enum ReceptionStartup {
    Unregistered,
    Registered,
    PendingEnrollment { recovering_receiver: bool },
    Unavailable,
}

impl From<receiver_core::ReceptionStartup> for ReceptionStartup {
    fn from(value: receiver_core::ReceptionStartup) -> Self {
        match value {
            receiver_core::ReceptionStartup::Unregistered => Self::Unregistered,
            receiver_core::ReceptionStartup::Registered => Self::Registered,
            receiver_core::ReceptionStartup::PendingEnrollment {
                recovering_receiver,
            } => Self::PendingEnrollment {
                recovering_receiver,
            },
            receiver_core::ReceptionStartup::Unavailable => Self::Unavailable,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, uniffi::Record)]
pub struct QrMatrix {
    pub width: u32,
    pub modules: Vec<u8>,
}

impl QrMatrix {
    pub(crate) fn from_qr_code(code: &qrcode::QrCode) -> Self {
        let width = u32::try_from(code.width()).unwrap_or(0);
        let modules = code
            .to_colors()
            .into_iter()
            .map(|color| match color {
                qrcode::Color::Dark => 1,
                qrcode::Color::Light => 0,
            })
            .collect();
        Self { width, modules }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, uniffi::Record)]
pub struct PairingQr {
    pub matrix: QrMatrix,
    pub remaining_seconds: u64,
}

#[derive(uniffi::Object)]
pub struct PairingOperation {
    inner: receiver_core::PairingOperation,
}

impl PairingOperation {
    pub(crate) fn from_core(inner: receiver_core::PairingOperation) -> Self {
        Self { inner }
    }

    pub(crate) fn inner(&self) -> &receiver_core::PairingOperation {
        &self.inner
    }
}

#[uniffi::export]
impl PairingOperation {
    pub fn progress(&self) -> PairingProgress {
        PairingProgress::from(self.inner.progress())
    }

    pub fn qr(&self) -> Option<PairingQr> {
        let (code, remaining_seconds) = self.inner.qr()?;
        Some(PairingQr {
            matrix: QrMatrix::from_qr_code(&code),
            remaining_seconds,
        })
    }

    pub fn enrollment_active(&self) -> bool {
        self.inner.enrollment_active()
    }

    pub fn adding_sender(&self) -> bool {
        self.inner.adding_sender()
    }

    pub fn recovering_receiver(&self) -> bool {
        self.inner.recovering_receiver
    }

    pub fn cancel(&self) {
        self.inner.cancel();
    }

    pub fn delivery_status(&self) -> DeliveryStatus {
        DeliveryStatus::from(self.inner.delivery_status())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qr_matrix_preserves_row_major_layout_and_finder_patterns() {
        let payload = r#"{"version":1,"cryptoVersion":1,"sessionId":"s1","receiverId":"r1"}"#;
        let code = qrcode::QrCode::new(payload.as_bytes()).expect("valid QR payload");
        let matrix = QrMatrix::from_qr_code(&code);
        let width = code.width();

        assert_eq!(matrix.width as usize, width);
        assert_eq!(matrix.modules.len(), width * width);
        for y in 0..width {
            for x in 0..width {
                let expected = match code[(x, y)] {
                    qrcode::Color::Dark => 1,
                    qrcode::Color::Light => 0,
                };
                assert_eq!(matrix.modules[y * width + x], expected);
            }
        }
        // Top-left 7x7 finder pattern outer border is dark.
        for index in 0..7 {
            assert_eq!(matrix.modules[index], 1);
            assert_eq!(matrix.modules[6 * width + index], 1);
            assert_eq!(matrix.modules[index * width], 1);
            assert_eq!(matrix.modules[index * width + 6], 1);
        }
    }
}
