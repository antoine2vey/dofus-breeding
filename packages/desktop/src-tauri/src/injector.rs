//! Keeps the bridge loaded in the game: when the game runs and nobody answers on the bridge's port,
//! load it. Same guards as before: the game must have been up a while (never into a client still
//! loading), attempts are spaced out, and only a refused connection counts as "not there".

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dofus_inject::{find_dofus_pid, inject_and_wait, probe, uptime, Bridge};
use serde::Serialize;

use crate::watchdog::game_hung;

static PLUGIN: &[u8] =
    include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../bridge/target/release/dofus_plugin.dll"));

const MIN_UPTIME_S: u64 = 90;
const RETRY: Duration = Duration::from_secs(120);
const EVERY: Duration = Duration::from_secs(10);

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameStatus {
    pub running: bool,
    pub bridge: bool,
    /// Why the bridge is not there, or how the last attempt went.
    pub note: Option<String>,
    /// What the watchdog is doing to bring the game back, after a freeze or a pause.
    pub restart: Option<String>,
}

pub fn start(status: Arc<Mutex<GameStatus>>, allowed: impl Fn() -> bool + Send + 'static) {
    std::thread::spawn(move || {
        let mut last: Option<Instant> = None;
        loop {
            let pid = find_dofus_pid();
            let bridge = if pid.is_some() { probe() } else { Bridge::Down };
            {
                let mut g = status.lock().unwrap();
                g.running = pid.is_some();
                match bridge {
                    Bridge::Up => {
                        g.bridge = true;
                        g.note = None;
                    }
                    Bridge::Down => g.bridge = false,
                    Bridge::Unknown => {} // busy: keep what was known
                }
            }
            if let (Some(pid), Bridge::Down) = (pid, bridge) {
                let up = uptime(pid).unwrap_or(0);
                let note = if game_hung(pid) {
                    Some("le jeu ne répond pas".to_string())
                } else if !allowed() {
                    Some("chargement automatique du pont coupé".to_string())
                } else if up < MIN_UPTIME_S {
                    Some(format!("le jeu démarre : pont chargé dans {} s", MIN_UPTIME_S - up))
                } else if last.map_or(false, |t| t.elapsed() < RETRY) {
                    None
                } else {
                    last = Some(Instant::now());
                    match inject_and_wait(PLUGIN, pid, 30) {
                        Ok(()) => None,
                        Err(e) => Some(format!("chargement du pont échoué : {e}")),
                    }
                };
                if note.is_some() {
                    status.lock().unwrap().note = note;
                }
            }
            std::thread::sleep(EVERY);
        }
    });
}
