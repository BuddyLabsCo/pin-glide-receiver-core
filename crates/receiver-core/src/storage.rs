use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
};

use serde::Serialize;
use zeroize::Zeroizing;

pub trait SecretProtector: Send + Sync {
    fn protect(&self, plaintext: &[u8]) -> io::Result<Vec<u8>>;
    fn unprotect(&self, ciphertext: &[u8]) -> io::Result<Zeroizing<Vec<u8>>>;
}

struct FnSecretProtector {
    protect: fn(&[u8]) -> io::Result<Vec<u8>>,
    unprotect: fn(&[u8]) -> io::Result<Zeroizing<Vec<u8>>>,
}

impl SecretProtector for FnSecretProtector {
    fn protect(&self, plaintext: &[u8]) -> io::Result<Vec<u8>> {
        (self.protect)(plaintext)
    }

    fn unprotect(&self, ciphertext: &[u8]) -> io::Result<Zeroizing<Vec<u8>>> {
        (self.unprotect)(ciphertext)
    }
}

#[derive(Clone)]
pub struct Storage {
    pub directory: PathBuf,
    pub protector: Arc<dyn SecretProtector>,
}

impl Storage {
    pub fn new(directory: PathBuf, protector: Arc<dyn SecretProtector>) -> Self {
        Self {
            directory,
            protector,
        }
    }

    pub fn from_fns(
        directory: PathBuf,
        protect: fn(&[u8]) -> io::Result<Vec<u8>>,
        unprotect: fn(&[u8]) -> io::Result<Zeroizing<Vec<u8>>>,
    ) -> Self {
        Self::new(
            directory,
            Arc::new(FnSecretProtector { protect, unprotect }),
        )
    }

    pub fn protect(&self, plaintext: &[u8]) -> io::Result<Vec<u8>> {
        self.protector.protect(plaintext)
    }

    pub fn unprotect(&self, ciphertext: &[u8]) -> io::Result<Zeroizing<Vec<u8>>> {
        self.protector.unprotect(ciphertext)
    }
}

pub fn replace_json(path: &Path, value: &impl Serialize) -> io::Result<()> {
    stage_json(path, value)?
        .persist(path)
        .map_err(|error| error.error)?;
    Ok(())
}

pub fn stage_json(path: &Path, value: &impl Serialize) -> io::Result<tempfile::NamedTempFile> {
    let directory = path
        .parent()
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
    fs::create_dir_all(directory)?;
    let mut stage = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(stage.as_file_mut(), value).map_err(io::Error::from)?;
    stage.as_file().sync_all()?;
    Ok(stage)
}
