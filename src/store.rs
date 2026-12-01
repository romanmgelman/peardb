//! Saved connections (a JSON file in the app's data folder) and their passwords (the
//! operating system's keychain, never the file).
use crate::model::ConnectionConfig;
use std::path::PathBuf;

const SERVICE: &str = "Pear DB";

/// Where the connection list lives. `PEARDB_DATA_DIR` moves it (used for development,
/// so trying things out doesn't touch your real connections).
pub fn data_dir() -> PathBuf {
    let dir = match std::env::var_os("PEARDB_DATA_DIR").filter(|d| !d.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => dirs::data_dir().unwrap_or_else(|| PathBuf::from(".")).join("PearDB"),
    };
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn file() -> PathBuf {
    data_dir().join("connections.json")
}

pub fn load() -> Vec<ConnectionConfig> {
    std::fs::read_to_string(file()).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

pub fn save(list: &[ConnectionConfig]) -> Result<(), String> {
    let json = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    // Write beside the file, then swap: a crash mid-write can't leave half a list.
    let tmp = file().with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| format!("Couldn't save connections: {e}"))?;
    std::fs::rename(&tmp, file()).map_err(|e| format!("Couldn't save connections: {e}"))
}

pub fn find(id: &str) -> Option<ConnectionConfig> {
    load().into_iter().find(|c| c.id == id)
}

pub fn new_id() -> String {
    let mut b = [0u8; 8];
    let _ = getrandom::getrandom(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn entry(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, id).map_err(|e| format!("Couldn't reach the system keychain: {e}"))
}

pub fn get_password(id: &str) -> String {
    entry(id).ok().and_then(|e| e.get_password().ok()).unwrap_or_default()
}

pub fn set_password(id: &str, password: &str) -> Result<(), String> {
    let e = entry(id)?;
    if password.is_empty() {
        let _ = e.delete_credential();
        return Ok(());
    }
    e.set_password(password).map_err(|e| format!("Couldn't save the password in the system keychain: {e}"))
}

pub fn delete_password(id: &str) {
    if let Ok(e) = entry(id) {
        let _ = e.delete_credential();
    }
}
