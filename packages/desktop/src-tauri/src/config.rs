//! Where the app keeps its data, and the choices the user makes in it.
//!
//! Everything lives in %LOCALAPPDATA%\dofus-breeding: the database, its backups, the logs and this
//! config. Never a temp folder, never the install folder (an update or uninstall replaces that).

use std::io;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};

pub fn data_dir() -> PathBuf {
    let base = std::env::var_os("DD_DATA_DIR").map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(std::env::var_os("LOCALAPPDATA").expect("LOCALAPPDATA is set")).join("dofus-breeding")
    });
    let _ = std::fs::create_dir_all(base.join("logs"));
    base
}

/// What the companion does in the game.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    /// The species being raised.
    pub species: String,
    /// Carry out the engine's actions in the game (off: read only).
    pub automate: bool,
    /// Refill the enclos bars with the extracts carried.
    pub refuel: bool,
    /// Spend Optimakinas on the highest target generations.
    pub optimakina: bool,
    /// Load the bridge into the game by itself whenever it is missing.
    pub auto_inject: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options { species: "dragodinde".into(), automate: false, refuel: false, optimakina: false, auto_inject: true }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// The key every call to the local engine must carry.
    pub token: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub options: Options,
}

fn default_port() -> u16 {
    38471
}

fn random_token() -> String {
    let mut bytes = [0u8; 32];
    let status = unsafe {
        BCryptGenRandom(std::ptr::null_mut(), bytes.as_mut_ptr(), bytes.len() as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG)
    };
    assert_eq!(status, 0, "the system random generator failed");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn path() -> PathBuf {
    data_dir().join("config.json")
}

/// The saved config, or a new one on first run. A file that does not parse is kept aside.
pub fn load() -> Config {
    if let Ok(text) = std::fs::read_to_string(path()) {
        match serde_json::from_str::<Config>(&text) {
            Ok(c) if c.token.len() >= 32 => return c,
            _ => {
                let _ = std::fs::rename(path(), data_dir().join("config.unreadable.json"));
            }
        }
    }
    let c = Config { token: random_token(), port: default_port(), options: Options::default() };
    let _ = save(&c);
    c
}

/// Written beside, then renamed: a crash mid-write never leaves half a config.
pub fn save(c: &Config) -> io::Result<()> {
    let tmp = data_dir().join("config.json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(c)?)?;
    std::fs::rename(tmp, path())
}
