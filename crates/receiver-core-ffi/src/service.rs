use std::sync::Arc;

use crate::{
    callbacks::{ForeignSessionStateProvider, SessionStateProvider},
    errors::CreateError,
};

#[derive(uniffi::Object)]
pub struct Service {
    inner: receiver_core::Service,
}

impl Service {
    pub(crate) fn inner(&self) -> receiver_core::Service {
        self.inner.clone()
    }
}

#[uniffi::export]
impl Service {
    #[uniffi::constructor]
    pub fn new(origin: String) -> Result<Arc<Self>, CreateError> {
        let inner = receiver_core::Service::new(&origin).map_err(CreateError::from)?;
        if !inner.origin().starts_with("https://") {
            return Err(CreateError::InvalidOrigin);
        }
        Ok(Arc::new(Self { inner }))
    }

    pub fn origin(&self) -> String {
        self.inner.origin().to_owned()
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, uniffi::Record)]
pub struct Connectivity {
    pub suspended: bool,
    pub resumes: u64,
    pub improvements: u64,
}

impl From<Connectivity> for receiver_core::Connectivity {
    fn from(value: Connectivity) -> Self {
        let Connectivity {
            suspended,
            resumes,
            improvements,
        } = value;
        Self {
            suspended,
            resumes,
            improvements,
        }
    }
}

impl From<receiver_core::Connectivity> for Connectivity {
    fn from(value: receiver_core::Connectivity) -> Self {
        let receiver_core::Connectivity {
            suspended,
            resumes,
            improvements,
        } = value;
        Self {
            suspended,
            resumes,
            improvements,
        }
    }
}

#[derive(uniffi::Object)]
pub struct ConnectivitySource {
    inner: receiver_core::ConnectivitySource,
}

impl ConnectivitySource {
    pub(crate) fn inner(&self) -> receiver_core::ConnectivitySource {
        self.inner.clone()
    }
}

#[uniffi::export]
impl ConnectivitySource {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: receiver_core::ConnectivitySource::default(),
        })
    }

    #[uniffi::constructor]
    pub fn with_initial(initial: Connectivity) -> Arc<Self> {
        Arc::new(Self {
            inner: receiver_core::ConnectivitySource::new(initial.into()),
        })
    }

    pub fn set_suspended(&self, suspended: bool) {
        self.inner.set_suspended(suspended);
    }

    pub fn improved(&self) {
        self.inner.improved();
    }
}

#[derive(uniffi::Object)]
pub struct PairingSettings {
    connectivity: Arc<ConnectivitySource>,
    session_state: Arc<dyn SessionStateProvider>,
}

impl PairingSettings {
    pub(crate) fn to_core(&self) -> receiver_core::PairingSettings {
        receiver_core::PairingSettings {
            connectivity: self.connectivity.inner(),
            unlocked_epoch: Arc::new(ForeignSessionStateProvider::new(Arc::clone(
                &self.session_state,
            ))),
            test_code: || None,
        }
    }
}

#[uniffi::export]
impl PairingSettings {
    #[uniffi::constructor]
    pub fn new(
        connectivity: Arc<ConnectivitySource>,
        session_state: Arc<dyn SessionStateProvider>,
    ) -> Arc<Self> {
        Arc::new(Self {
            connectivity,
            session_state,
        })
    }

    pub fn connectivity(&self) -> Arc<ConnectivitySource> {
        Arc::clone(&self.connectivity)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connectivity_round_trips_all_fields() {
        let original = Connectivity {
            suspended: true,
            resumes: 3,
            improvements: 7,
        };
        let core_value = receiver_core::Connectivity::from(original);
        assert!(core_value.suspended);
        assert_eq!(core_value.resumes, 3);
        assert_eq!(core_value.improvements, 7);
        assert_eq!(Connectivity::from(core_value), original);
    }
}
