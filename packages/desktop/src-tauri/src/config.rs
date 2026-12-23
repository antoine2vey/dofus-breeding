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

pub const VALID_FUEL_STEPS: std::ops::RangeInclusive<u8> = 1..=4;
const DEFAULT_FUEL_STEP: u8 = 3;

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
    pub fuel_step: u8,
    /// Leave the enclos to buy fuel when it runs out. Spends kamas, so only the user turns it on.
    pub restock: bool,
    /// Craft the fuel when that is cheaper than buying it.
    pub craft: bool,
    /// Kamas a restock may spend in 24 hours.
    pub daily_budget: u64,
    /// Kamas a restock always leaves in the purse.
    pub kamas_reserve: u64,
    /// Spend Optimakinas on the highest target generations.
    pub optimakina: bool,
    /// Load the bridge into the game by itself whenever it is missing.
    pub auto_inject: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            species: "dragodinde".into(),
            automate: false,
            refuel: false,
            fuel_step: DEFAULT_FUEL_STEP,
            restock: false,
            craft: true,
            daily_budget: 3_000_000,
            kamas_reserve: 5_000_000,
            optimakina: false,
            auto_inject: true,
        }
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

fn reset_invalid_fuel_step(config: &mut serde_json::Value) {
    if let Some(step) = config.pointer_mut("/options/fuelStep") {
        if !step.as_u64().and_then(|n| u8::try_from(n).ok()).is_some_and(|n| VALID_FUEL_STEPS.contains(&n)) {
            *step = DEFAULT_FUEL_STEP.into();
        }
    }
}

fn parse(text: &str) -> Option<Config> {
    let mut v: serde_json::Value = serde_json::from_str(text).ok()?;
    reset_invalid_fuel_step(&mut v);
    serde_json::from_value(v).ok().filter(|c: &Config| c.token.len() >= 32)
}

/// The saved config, or a new one on first run. A file that does not parse is kept aside.
pub fn load() -> Config {
    if let Ok(text) = std::fs::read_to_string(path()) {
        if let Some(c) = parse(&text) {
            return c;
        }
        let _ = std::fs::rename(path(), data_dir().join("config.unreadable.json"));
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

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    fn with(more: &str) -> Config {
        let text = format!(
            r#"{{"token":"{TOKEN}","port":4000,"options":{{"species":"muldo","automate":true,"refuel":true,"optimakina":true,"autoInject":false{more}}}}}"#
        );
        parse(&text).expect("the config is kept")
    }

    fn muldo_at(fuel_step: u8) -> Options {
        Options {
            species: "muldo".into(),
            automate: true,
            refuel: true,
            fuel_step,
            optimakina: true,
            auto_inject: false,
            ..Options::default()
        }
    }

    #[test]
    fn a_config_from_before_the_fuel_step_runs_at_3_and_keeps_the_rest() {
        let c = with("");
        assert_eq!((c.token.as_str(), c.port), (TOKEN, 4000));
        assert_eq!(c.options, muldo_at(3));
    }

    #[test]
    fn a_config_from_before_the_restock_never_spends() {
        assert!(!with("").options.restock);
    }

    #[test]
    fn the_saved_fuel_step_is_read_back() {
        assert_eq!(with(r#","fuelStep":1"#).options, muldo_at(1));
        let saved = serde_json::to_string(&with(r#","fuelStep":4"#)).unwrap();
        assert_eq!(parse(&saved).unwrap().options, muldo_at(4));
    }

    #[test]
    fn a_fuel_step_that_does_not_exist_becomes_3_and_keeps_the_rest() {
        for bad in ["0", "5", "300", "-1", "2.5", "\"2\"", "null"] {
            let c = with(&format!(r#","fuelStep":{bad}"#));
            assert_eq!(c.token, TOKEN, "{bad}");
            assert_eq!(c.options, muldo_at(3), "{bad}");
        }
    }
}
