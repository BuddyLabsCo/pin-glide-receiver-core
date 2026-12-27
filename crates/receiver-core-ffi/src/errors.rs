use std::io;

#[derive(Clone, Debug, Eq, PartialEq, uniffi::Record)]
pub struct ValidationError {
    pub location: Option<String>,
    pub message: String,
}

impl From<receiver_core::ValidationError> for ValidationError {
    fn from(value: receiver_core::ValidationError) -> Self {
        let receiver_core::ValidationError { location, message } = value;
        Self { location, message }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error, uniffi::Error)]
pub enum CreateError {
    #[error("expected a valid HTTPS Service origin")]
    InvalidOrigin,
    #[error("Service transport failed")]
    Transport { connect: bool },
    #[error("invalid response to pairing session creation")]
    InvalidResponse,
    #[error("Service returned HTTP {status}")]
    Http { status: u16 },
    #[error("Service returned HTTP {status} ({code}, request {request_id})")]
    Business {
        status: u16,
        code: String,
        request_id: String,
        detail: String,
        errors: Option<Vec<ValidationError>>,
    },
}

impl From<receiver_core::CreateError> for CreateError {
    fn from(value: receiver_core::CreateError) -> Self {
        match value {
            receiver_core::CreateError::InvalidOrigin => Self::InvalidOrigin,
            receiver_core::CreateError::Transport { connect } => Self::Transport { connect },
            receiver_core::CreateError::InvalidResponse => Self::InvalidResponse,
            receiver_core::CreateError::Http { status } => Self::Http { status },
            receiver_core::CreateError::Business {
                status,
                code,
                request_id,
                detail,
                errors,
            } => Self::Business {
                status,
                code,
                request_id,
                detail,
                errors: errors
                    .flatten()
                    .map(|items| items.into_iter().map(ValidationError::from).collect()),
            },
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error, uniffi::Error)]
pub enum SenderNameError {
    #[error("sender name cannot be empty")]
    Empty,
    #[error("sender name exceeds 40 characters")]
    TooLong,
    #[error("sender name contains an invalid character")]
    InvalidCharacter,
    #[error("sender name is already used by another Pairing")]
    Duplicate,
    #[error("sender name storage operation failed")]
    Storage,
}

impl From<receiver_core::SenderNameError> for SenderNameError {
    fn from(value: receiver_core::SenderNameError) -> Self {
        match value {
            receiver_core::SenderNameError::Empty => Self::Empty,
            receiver_core::SenderNameError::TooLong => Self::TooLong,
            receiver_core::SenderNameError::InvalidCharacter => Self::InvalidCharacter,
            receiver_core::SenderNameError::Duplicate => Self::Duplicate,
            receiver_core::SenderNameError::Storage => Self::Storage,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error, uniffi::Error)]
pub enum CoreError {
    #[error("core is stopped: {message}")]
    Stopped { message: String },
    #[error("invalid input: {message}")]
    InvalidInput { message: String },
    #[error("invalid data: {message}")]
    InvalidData { message: String },
    #[error("operation would block: {message}")]
    WouldBlock { message: String },
    #[error("not found: {message}")]
    NotFound { message: String },
    #[error("I/O error: {message}")]
    Io { message: String },
}

impl From<io::Error> for CoreError {
    fn from(error: io::Error) -> Self {
        let kind = error.kind();
        let message = error.to_string();
        if kind == io::ErrorKind::BrokenPipe {
            Self::Stopped { message }
        } else if kind == io::ErrorKind::InvalidInput {
            Self::InvalidInput { message }
        } else if kind == io::ErrorKind::InvalidData {
            Self::InvalidData { message }
        } else if kind == io::ErrorKind::WouldBlock {
            Self::WouldBlock { message }
        } else if kind == io::ErrorKind::NotFound {
            Self::NotFound { message }
        } else {
            Self::Io { message }
        }
    }
}

impl From<CoreError> for io::Error {
    fn from(error: CoreError) -> Self {
        match error {
            CoreError::Stopped { message } => Self::new(io::ErrorKind::BrokenPipe, message),
            CoreError::InvalidInput { message } => Self::new(io::ErrorKind::InvalidInput, message),
            CoreError::InvalidData { message } => Self::new(io::ErrorKind::InvalidData, message),
            CoreError::WouldBlock { message } => Self::new(io::ErrorKind::WouldBlock, message),
            CoreError::NotFound { message } => Self::new(io::ErrorKind::NotFound, message),
            CoreError::Io { message } => Self::other(message),
        }
    }
}

impl From<uniffi::UnexpectedUniFFICallbackError> for CoreError {
    fn from(error: uniffi::UnexpectedUniFFICallbackError) -> Self {
        let uniffi::UnexpectedUniFFICallbackError { reason } = error;
        Self::Io { message: reason }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_io_error_kinds_deterministically_and_round_trips() {
        let cases = [
            (
                io::ErrorKind::BrokenPipe,
                "stopped",
                CoreError::Stopped {
                    message: "stopped".to_owned(),
                },
                io::ErrorKind::BrokenPipe,
            ),
            (
                io::ErrorKind::InvalidInput,
                "bad input",
                CoreError::InvalidInput {
                    message: "bad input".to_owned(),
                },
                io::ErrorKind::InvalidInput,
            ),
            (
                io::ErrorKind::InvalidData,
                "bad data",
                CoreError::InvalidData {
                    message: "bad data".to_owned(),
                },
                io::ErrorKind::InvalidData,
            ),
            (
                io::ErrorKind::WouldBlock,
                "busy",
                CoreError::WouldBlock {
                    message: "busy".to_owned(),
                },
                io::ErrorKind::WouldBlock,
            ),
            (
                io::ErrorKind::NotFound,
                "missing",
                CoreError::NotFound {
                    message: "missing".to_owned(),
                },
                io::ErrorKind::NotFound,
            ),
            (
                io::ErrorKind::PermissionDenied,
                "denied",
                CoreError::Io {
                    message: "denied".to_owned(),
                },
                io::ErrorKind::Other,
            ),
        ];
        for (input_kind, msg, expected_error, expected_round_trip_kind) in cases {
            let core_err = CoreError::from(io::Error::new(input_kind, msg));
            assert_eq!(core_err, expected_error);
            let round_tripped = io::Error::from(core_err);
            assert_eq!(round_tripped.kind(), expected_round_trip_kind);
            assert_eq!(round_tripped.to_string(), msg);
        }

        let callback_err = CoreError::from(uniffi::UnexpectedUniFFICallbackError {
            reason: "swift callback threw".to_owned(),
        });
        assert_eq!(
            callback_err,
            CoreError::Io {
                message: "swift callback threw".to_owned(),
            }
        );
    }

    #[test]
    fn maps_create_error_business_validation_items_and_sender_name_errors() {
        let converted = CreateError::from(receiver_core::CreateError::Business {
            status: 422,
            code: "invalid_request".to_owned(),
            request_id: "req-1".to_owned(),
            detail: "bad field".to_owned(),
            errors: Some(Some(vec![receiver_core::ValidationError {
                location: Some("body.mode".to_owned()),
                message: "unsupported".to_owned(),
            }])),
        });
        assert_eq!(
            converted,
            CreateError::Business {
                status: 422,
                code: "invalid_request".to_owned(),
                request_id: "req-1".to_owned(),
                detail: "bad field".to_owned(),
                errors: Some(vec![ValidationError {
                    location: Some("body.mode".to_owned()),
                    message: "unsupported".to_owned(),
                }]),
            }
        );

        let nullable_errors = CreateError::from(receiver_core::CreateError::Business {
            status: 400,
            code: "bad".to_owned(),
            request_id: "req-2".to_owned(),
            detail: "null errors".to_owned(),
            errors: Some(None),
        });
        assert_eq!(
            nullable_errors,
            CreateError::Business {
                status: 400,
                code: "bad".to_owned(),
                request_id: "req-2".to_owned(),
                detail: "null errors".to_owned(),
                errors: None,
            }
        );

        assert_eq!(
            SenderNameError::from(receiver_core::SenderNameError::InvalidCharacter),
            SenderNameError::InvalidCharacter
        );
    }
}
