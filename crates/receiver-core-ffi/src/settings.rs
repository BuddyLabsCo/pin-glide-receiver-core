#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, uniffi::Enum)]
pub enum ModelSource {
    #[default]
    BuiltIn,
    Custom,
}

impl From<receiver_core::ModelSource> for ModelSource {
    fn from(value: receiver_core::ModelSource) -> Self {
        match value {
            receiver_core::ModelSource::BuiltIn => Self::BuiltIn,
            receiver_core::ModelSource::Custom => Self::Custom,
        }
    }
}

impl From<ModelSource> for receiver_core::ModelSource {
    fn from(value: ModelSource) -> Self {
        match value {
            ModelSource::BuiltIn => Self::BuiltIn,
            ModelSource::Custom => Self::Custom,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, uniffi::Record)]
pub struct CustomModel {
    pub base_url: String,
    pub model_name: String,
    pub reasoning_effort: Option<String>,
    pub has_saved_key: bool,
}

impl From<receiver_core::CustomModel> for CustomModel {
    fn from(value: receiver_core::CustomModel) -> Self {
        let receiver_core::CustomModel {
            base_url,
            model_name,
            reasoning_effort,
            has_saved_key,
        } = value;
        Self {
            base_url,
            model_name,
            reasoning_effort,
            has_saved_key,
        }
    }
}

impl From<CustomModel> for receiver_core::CustomModel {
    fn from(value: CustomModel) -> Self {
        let CustomModel {
            base_url,
            model_name,
            reasoning_effort,
            has_saved_key,
        } = value;
        Self {
            base_url,
            model_name,
            reasoning_effort,
            has_saved_key,
        }
    }
}

impl CustomModel {
    pub fn is_configured(&self) -> bool {
        receiver_core::CustomModel::from(self.clone()).is_configured()
    }

    pub fn valid_base_url(value: &str) -> bool {
        receiver_core::CustomModel::valid_base_url(value)
    }

    pub fn can_reuse_key(&self, address: &str) -> bool {
        receiver_core::CustomModel::from(self.clone()).can_reuse_key(address)
    }

    pub fn same_origin(left: &str, right: &str) -> bool {
        receiver_core::CustomModel::same_origin(left, right)
    }
}

#[uniffi::export]
pub fn custom_model_is_configured(model: CustomModel) -> bool {
    receiver_core::CustomModel::from(model).is_configured()
}

#[uniffi::export]
pub fn custom_model_valid_base_url(value: String) -> bool {
    receiver_core::CustomModel::valid_base_url(&value)
}

#[uniffi::export]
pub fn custom_model_can_reuse_key(model: CustomModel, address: String) -> bool {
    receiver_core::CustomModel::from(model).can_reuse_key(&address)
}

#[uniffi::export]
pub fn custom_model_same_origin(left: String, right: String) -> bool {
    receiver_core::CustomModel::same_origin(&left, &right)
}

#[derive(Clone, Debug, Default, Eq, PartialEq, uniffi::Record)]
pub struct SettingsSnapshot {
    pub enabled: bool,
    pub source: ModelSource,
    pub custom: Option<CustomModel>,
}

impl From<receiver_core::SettingsSnapshot> for SettingsSnapshot {
    fn from(value: receiver_core::SettingsSnapshot) -> Self {
        let receiver_core::SettingsSnapshot {
            enabled,
            source,
            custom,
        } = value;
        Self {
            enabled,
            source: ModelSource::from(source),
            custom: custom.map(CustomModel::from),
        }
    }
}
