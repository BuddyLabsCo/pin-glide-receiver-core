use receiver_core::Storage;
use zeroize::Zeroizing;

pub fn storage(directory: &tempfile::TempDir) -> Storage {
    Storage::from_fns(
        directory.path().to_owned(),
        |bytes| Ok(bytes.iter().map(|byte| !byte).collect()),
        |bytes| Ok(Zeroizing::new(bytes.iter().map(|byte| !byte).collect())),
    )
}
