use crate::error::{Error, Result};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub trait SecretStore: Send + Sync {
    fn get(&self, account: &str) -> Result<Option<String>>;
    fn set(&self, account: &str, secret: &str) -> Result<()>;
    fn delete(&self, account: &str) -> Result<()>;
}

#[derive(Default)]
pub struct MemorySecretStore(Mutex<HashMap<String, String>>);

impl SecretStore for MemorySecretStore {
    fn get(&self, account: &str) -> Result<Option<String>> {
        Ok(self.0.lock().unwrap().get(account).cloned())
    }

    fn set(&self, account: &str, secret: &str) -> Result<()> {
        self.0.lock().unwrap().insert(account.to_string(), secret.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<()> {
        self.0.lock().unwrap().remove(account);
        Ok(())
    }
}

#[cfg(target_os = "macos")]
pub struct KeychainStore {
    service: String,
    store: Arc<keyring_core::api::CredentialStore>,
}

#[cfg(target_os = "macos")]
impl KeychainStore {
    pub fn new(service: &str) -> Result<Self> {
        let store: Arc<keyring_core::api::CredentialStore> =
            apple_native_keyring_store::keychain::Store::new().map_err(keychain_error)?;
        Ok(KeychainStore { service: service.to_string(), store })
    }

    fn entry(&self, account: &str) -> Result<keyring_core::Entry> {
        keyring_core::Entry::new_in_store(&self.store, &self.service, account).map_err(keychain_error)
    }
}

#[cfg(target_os = "macos")]
fn keychain_error(e: keyring_core::Error) -> Error {
    Error::Internal(format!("Keychain: {e}"))
}

#[cfg(target_os = "macos")]
impl SecretStore for KeychainStore {
    fn get(&self, account: &str) -> Result<Option<String>> {
        match self.entry(account)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(e) => Err(keychain_error(e)),
        }
    }

    fn set(&self, account: &str, secret: &str) -> Result<()> {
        self.entry(account)?.set_password(secret).map_err(keychain_error)
    }

    fn delete(&self, account: &str) -> Result<()> {
        match self.entry(account)?.delete_credential() {
            Ok(()) | Err(keyring_core::Error::NoEntry) => Ok(()),
            Err(e) => Err(keychain_error(e)),
        }
    }
}

pub fn default_secret_store(service: &str) -> Result<Arc<dyn SecretStore>> {
    #[cfg(target_os = "macos")]
    {
        Ok(Arc::new(KeychainStore::new(service)?))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = service;
        Err(Error::Internal("storing passwords is only supported on macOS so far".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_store_roundtrip() {
        let s = MemorySecretStore::default();
        assert_eq!(s.get("a").unwrap(), None);
        s.set("a", "secret").unwrap();
        assert_eq!(s.get("a").unwrap().as_deref(), Some("secret"));
        s.set("a", "changed").unwrap();
        assert_eq!(s.get("a").unwrap().as_deref(), Some("changed"));
        s.delete("a").unwrap();
        s.delete("a").unwrap();
        assert_eq!(s.get("a").unwrap(), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "touches the real macOS Keychain"]
    fn keychain_roundtrip() {
        let service = format!("dev.pgkrama.test.{}", uuid::Uuid::new_v4());
        let store = KeychainStore::new(&service).unwrap();
        let account = "connection-1";
        assert_eq!(store.get(account).unwrap(), None);
        store.set(account, "p@ss wörd 😀").unwrap();
        assert_eq!(store.get(account).unwrap().as_deref(), Some("p@ss wörd 😀"));
        store.set(account, "second").unwrap();
        assert_eq!(store.get(account).unwrap().as_deref(), Some("second"));
        store.delete(account).unwrap();
        assert_eq!(store.get(account).unwrap(), None);
        store.delete(account).unwrap();
    }
}
