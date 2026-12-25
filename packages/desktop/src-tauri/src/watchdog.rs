//! Restarts Dofus when it freezes: its window stops answering and never comes back, and the breeding
//! stands still until someone closes the game (2026-12-25: frozen at 05:50, found at 11:53).
//!
//! The game is started through the link the Ankama Launcher puts in its own desktop shortcuts. It
//! logs in by itself, but not always: started seconds after the frozen one was closed, it stayed on
//! its JOUER screen (2026-12-25), so it is started again until the character is in. The injector then loads the bridge, and the companion opens the breeding window
//! again, told by the file written here (packages/live/src/reopen.ts).
//!
//! Only a freeze is handled. A game that is gone was perhaps closed on purpose: it stays closed.

use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dofus_inject::find_dofus_pid;
use windows_sys::core::BOOL;
use windows_sys::Win32::Foundation::{CloseHandle, HWND, LPARAM, WAIT_OBJECT_0};
use windows_sys::Win32::System::Threading::{
    OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetWindowTextW, GetWindowThreadProcessId, IsHungAppWindow, SW_SHOWMINNOACTIVE,
};

use crate::config::data_dir;
use crate::injector::GameStatus;

const GAME_WINDOW: &str = "UnityWndClass";
const LAUNCH_LINK: &str = "zaap://Krosmoz/game/dofus/dofus3/windows?launch&trigger=desktop_shortcut";

const EVERY: Duration = Duration::from_secs(10);
/// Looks in a row with a window that does not answer: 3 min. Counted, not timed, so that a PC coming
/// out of sleep does not look like a long freeze.
const FROZEN_LOOKS: u32 = 18;
/// Looks to wait for the game after asking the launcher for it, before asking again.
const START_LOOKS: u32 = 18;
const START_TRIES: u32 = 3;
/// Looks to wait for the character to be in before starting the game again: 2 min (it takes about 30 s).
const LOGIN_LOOKS: u32 = 12;
const LOGIN_TRIES: u32 = 3;
const MAX_RESTARTS: usize = 3;
const RESTARTS_IN_S: u64 = 6 * 3600;

pub fn reopen_file() -> PathBuf {
    data_dir().join("reopen-paddocks")
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Look {
    pub pid: Option<u32>,
    /// The game's window has not answered Windows for 5 s.
    pub hung: bool,
    /// The window's title names a character.
    pub logged_in: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Act {
    /// Close this frozen game.
    Close(u32),
    /// Close this restarted game, which stayed on its login screen.
    Relog(u32),
    LoggedIn,
    Launch,
    /// The restarted game is there.
    Back,
    GiveUp,
}

#[derive(Default)]
struct Watch {
    hung: u32,
    /// Waiting for the game to start: looks since the last request, and requests made.
    starting: Option<(u32, u32)>,
    /// Waiting for the character to be in, in a game restarted here: looks so far.
    login: Option<u32>,
    /// Times the game was started again because it had not logged in.
    relogs: u32,
    /// Unix seconds of the restarts made.
    restarts: Vec<u64>,
    /// The process that stays frozen although no restart is left, said once.
    given_up: Option<u32>,
}

impl Watch {
    fn step(&mut self, look: Look, now_s: u64) -> Option<Act> {
        if let Some((looks, tries)) = self.starting {
            if look.pid.is_some() {
                self.starting = None;
                self.hung = 0;
                self.login = Some(0);
                return Some(Act::Back);
            }
            if looks + 1 < START_LOOKS {
                self.starting = Some((looks + 1, tries));
                return None;
            }
            if tries < START_TRIES {
                self.starting = Some((0, tries + 1));
                return Some(Act::Launch);
            }
            self.starting = None;
            return Some(Act::GiveUp);
        }
        let Some(pid) = look.pid.filter(|_| look.hung) else {
            self.hung = 0;
            return self.check_login(look);
        };
        self.hung += 1;
        if self.hung < FROZEN_LOOKS || self.given_up == Some(pid) {
            return None;
        }
        self.restarts.retain(|at| now_s.saturating_sub(*at) < RESTARTS_IN_S);
        if self.restarts.len() >= MAX_RESTARTS {
            self.given_up = Some(pid);
            return Some(Act::GiveUp);
        }
        self.hung = 0;
        self.restarts.push(now_s);
        Some(Act::Close(pid))
    }

    /// Only for a game restarted here, until its character is in: one the player leaves on its login
    /// screen later stays there.
    fn check_login(&mut self, look: Look) -> Option<Act> {
        let looks = self.login?;
        let done = |w: &mut Self, act| {
            w.login = None;
            w.relogs = 0;
            act
        };
        let Some(pid) = look.pid else {
            return done(self, None);
        };
        if look.logged_in {
            return done(self, Some(Act::LoggedIn));
        }
        if looks + 1 < LOGIN_LOOKS {
            self.login = Some(looks + 1);
            return None;
        }
        if self.relogs >= LOGIN_TRIES {
            return done(self, Some(Act::GiveUp));
        }
        self.relogs += 1;
        self.login = Some(0);
        Some(Act::Relog(pid))
    }

    /// The game is gone, and the launcher was asked for a new one.
    fn closed(&mut self) {
        self.starting = Some((0, 1));
    }
}

struct Search {
    pid: u32,
    class: Vec<u16>,
    hung: bool,
    title: String,
}

unsafe extern "system" fn visit(window: HWND, search: LPARAM) -> BOOL {
    let search = &mut *(search as *mut Search);
    let mut pid = 0;
    GetWindowThreadProcessId(window, &mut pid);
    if pid == search.pid {
        let mut name = [0u16; 64];
        let len = GetClassNameW(window, name.as_mut_ptr(), name.len() as i32).max(0) as usize;
        if name[..len] == search.class[..] {
            search.hung |= IsHungAppWindow(window) != 0;
            // For another process's window this reads the title Windows keeps: it never waits.
            let mut title = [0u16; 128];
            let len = GetWindowTextW(window, title.as_mut_ptr(), title.len() as i32).max(0) as usize;
            search.title = String::from_utf16_lossy(&title[..len]);
        }
    }
    1
}

fn find_window(pid: u32, class: &str) -> Search {
    let class = class.encode_utf16().collect();
    let mut search = Search { pid, class, hung: false, title: String::new() };
    unsafe { EnumWindows(Some(visit), &mut search as *mut Search as LPARAM) };
    search
}

fn window_hung(pid: u32, class: &str) -> bool {
    find_window(pid, class).hung
}

/// "Name - Class - 3.8.4.9 - Release" once a character is in; "Dofus" or "Dofus 3.8.4.9 - Release"
/// before.
fn names_character(title: &str) -> bool {
    title.split(" - ").count() >= 4
}

fn look() -> Look {
    match find_dofus_pid() {
        None => Look { pid: None, hung: false, logged_in: false },
        Some(pid) => {
            let window = find_window(pid, GAME_WINDOW);
            Look { pid: Some(pid), hung: window.hung, logged_in: names_character(&window.title) }
        }
    }
}

/// The game's window does not answer: not the moment to load anything into it either.
pub fn game_hung(pid: u32) -> bool {
    window_hung(pid, GAME_WINDOW)
}

/// End the process and wait until it is gone.
fn close(pid: u32) -> Result<(), String> {
    unsafe {
        let process = OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, pid);
        if process.is_null() {
            return Err(format!("OpenProcess: {}", std::io::Error::last_os_error()));
        }
        let asked = TerminateProcess(process, 1) != 0;
        let error = std::io::Error::last_os_error();
        let gone = WaitForSingleObject(process, 15_000) == WAIT_OBJECT_0;
        CloseHandle(process);
        match (gone, asked) {
            (true, _) => Ok(()),
            (_, false) => Err(format!("TerminateProcess: {error}")),
            _ => Err("still there after 15 s".into()),
        }
    }
}

fn launch() -> Result<(), String> {
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let none = std::ptr::null();
    let code = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            wide("open").as_ptr(),
            wide(LAUNCH_LINK).as_ptr(),
            none,
            none,
            SW_SHOWMINNOACTIVE,
        )
    } as isize;
    // Documented: above 32 is success.
    if code > 32 { Ok(()) } else { Err(format!("ShellExecute: {code}")) }
}

fn since_1970() -> Duration {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default()
}

/// Written beside, then renamed: the companion never reads half of it.
fn ask_to_reopen() -> std::io::Result<()> {
    let tmp = data_dir().join("reopen-paddocks.tmp");
    std::fs::write(&tmp, since_1970().as_millis().to_string())?;
    std::fs::rename(tmp, reopen_file())
}

/// One line in logs\game.log, with the Unix time and the UTC clock.
fn log(line: &str) {
    let s = since_1970().as_secs();
    let (h, m, sec) = (s / 3600 % 24, s / 60 % 60, s % 60);
    let path = data_dir().join("logs").join("game.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[{s} {h:02}:{m:02}:{sec:02}Z] {line}");
    }
}

pub fn start(status: Arc<Mutex<GameStatus>>, allowed: impl Fn() -> bool + Send + 'static) {
    std::thread::spawn(move || {
        let mut watch = Watch::default();
        let say = |text: Option<&str>| status.lock().unwrap().restart = text.map(String::from);
        loop {
            std::thread::sleep(EVERY);
            if !allowed() {
                if watch.starting.is_some() || watch.login.is_some() || watch.hung > 0 {
                    watch = Watch { restarts: watch.restarts, ..Watch::default() };
                    say(None);
                }
                continue;
            }
            match watch.step(look(), since_1970().as_secs()) {
                None => {}
                Some(act @ (Act::Close(pid) | Act::Relog(pid))) => {
                    let why = match act {
                        Act::Close(_) => "has not answered for 3 min",
                        _ => "is still on its login screen",
                    };
                    log(&format!("the game (pid {pid}) {why}: closing it"));
                    say(Some("le jeu a gelé : redémarrage en cours"));
                    match close(pid) {
                        Ok(()) => {
                            watch.closed();
                            log(&format!("closed, asking the launcher for a new one: {:?}", launch()));
                        }
                        Err(e) => {
                            log(&format!("not closed: {e}"));
                            say(Some("le jeu a gelé et ne se ferme pas : ferme-le à la main"));
                        }
                    }
                }
                Some(Act::Launch) => {
                    log(&format!("the game did not start, asking again: {:?}", launch()));
                }
                Some(Act::Back) => {
                    log(&format!("the game is back: {:?}", ask_to_reopen()));
                }
                Some(Act::LoggedIn) => {
                    log("the character is in");
                    say(None);
                }
                Some(Act::GiveUp) => {
                    log("giving up: the game does not start or log in, or froze too many times");
                    say(Some("le jeu a gelé et n’a pas pu être relancé : relance-le à la main"));
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, RegisterClassW, MSG, WNDCLASSW,
        WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };

    const FROZEN: Look = Look { pid: Some(7), hung: true, logged_in: true };
    const FINE: Look = Look { pid: Some(7), hung: false, logged_in: true };
    const LOGIN: Look = Look { pid: Some(8), hung: false, logged_in: false };
    const GONE: Look = Look { pid: None, hung: false, logged_in: false };

    /// The first act among so many identical looks, and after how many.
    fn first(w: &mut Watch, look: Look, looks: u32, now: u64) -> Option<(u32, Act)> {
        (1..=looks).find_map(|n| w.step(look, now).map(|a| (n, a)))
    }

    #[test]
    fn a_game_that_answers_or_was_closed_is_left_alone() {
        let mut w = Watch::default();
        assert_eq!(first(&mut w, FINE, 1000, 0), None);
        assert_eq!(first(&mut w, GONE, 1000, 0), None);
    }

    #[test]
    fn a_pause_shorter_than_3_min_is_no_freeze() {
        let mut w = Watch::default();
        for _ in 0..5 {
            assert_eq!(first(&mut w, FROZEN, FROZEN_LOOKS - 1, 0), None);
            assert_eq!(w.step(FINE, 0), None);
        }
    }

    #[test]
    fn a_frozen_game_is_closed_then_awaited() {
        let mut w = Watch::default();
        assert_eq!(first(&mut w, FROZEN, 100, 0), Some((FROZEN_LOOKS, Act::Close(7))));
        w.closed();
        assert_eq!(first(&mut w, GONE, 3, 0), None);
        assert_eq!(w.step(LOGIN, 0), Some(Act::Back));
        assert_eq!(first(&mut w, LOGIN, 3, 0), None);
        assert_eq!(w.step(FINE, 0), Some(Act::LoggedIn));
        // Its player may log out afterwards.
        assert_eq!(first(&mut w, LOGIN, 1000, 0), None);
    }

    #[test]
    fn a_restarted_game_that_does_not_log_in_is_started_again_3_times() {
        let mut w = Watch::default();
        w.closed();
        assert_eq!(w.step(LOGIN, 0), Some(Act::Back));
        for _ in 0..LOGIN_TRIES {
            assert_eq!(first(&mut w, LOGIN, 100, 0), Some((LOGIN_LOOKS, Act::Relog(8))));
            w.closed();
            assert_eq!(w.step(LOGIN, 0), Some(Act::Back));
        }
        assert_eq!(first(&mut w, LOGIN, 100, 0), Some((LOGIN_LOOKS, Act::GiveUp)));
        assert_eq!(first(&mut w, LOGIN, 1000, 0), None);
    }

    #[test]
    fn a_restarted_game_closed_on_its_login_screen_stays_closed() {
        let mut w = Watch::default();
        w.closed();
        assert_eq!(w.step(LOGIN, 0), Some(Act::Back));
        assert_eq!(first(&mut w, GONE, 1000, 0), None);
        assert_eq!(first(&mut w, LOGIN, 1000, 0), None);
    }

    #[test]
    fn the_title_tells_whether_a_character_is_in() {
        assert!(names_character("Nom - Eliotrope - 3.8.4.9 - Release"));
        for title in ["", "Dofus", "Dofus 3.8.4.9 - Release"] {
            assert!(!names_character(title), "{title}");
        }
    }

    #[test]
    fn a_game_that_would_not_close_is_tried_again_3_min_later() {
        let mut w = Watch::default();
        assert_eq!(first(&mut w, FROZEN, 100, 0), Some((FROZEN_LOOKS, Act::Close(7))));
        assert_eq!(first(&mut w, FROZEN, 100, 0), Some((FROZEN_LOOKS, Act::Close(7))));
    }

    #[test]
    fn the_launcher_is_asked_3_times_then_left_alone() {
        let mut w = Watch::default();
        w.closed();
        assert_eq!(first(&mut w, GONE, 100, 0), Some((START_LOOKS, Act::Launch)));
        assert_eq!(first(&mut w, GONE, 100, 0), Some((START_LOOKS, Act::Launch)));
        assert_eq!(first(&mut w, GONE, 100, 0), Some((START_LOOKS, Act::GiveUp)));
        assert_eq!(first(&mut w, GONE, 1000, 0), None);
    }

    #[test]
    fn it_restarts_3_times_in_6_hours_at_most_and_says_so_once() {
        let mut w = Watch::default();
        for _ in 0..MAX_RESTARTS {
            assert_eq!(first(&mut w, FROZEN, 100, 100), Some((FROZEN_LOOKS, Act::Close(7))));
            w.closed();
            assert_eq!(w.step(FINE, 100), Some(Act::Back));
            assert_eq!(w.step(FINE, 100), Some(Act::LoggedIn));
        }
        assert_eq!(first(&mut w, FROZEN, 100, 200), Some((FROZEN_LOOKS, Act::GiveUp)));
        assert_eq!(first(&mut w, FROZEN, 1000, 200), None);
        // Another game, 6 hours later.
        let later = Look { pid: Some(9), hung: true, logged_in: true };
        assert_eq!(w.step(FINE, 200), None);
        assert_eq!(first(&mut w, later, 100, 100 + RESTARTS_IN_S), Some((FROZEN_LOOKS, Act::Close(9))));
    }

    unsafe extern "system" fn proc(w: HWND, m: u32, a: usize, b: isize) -> isize {
        DefWindowProcW(w, m, a, b)
    }

    /// Not a test by itself: the process the one below freezes. Opens a window, answers for 3 s, then
    /// never again.
    #[test]
    #[ignore]
    fn frozen_process() {
        let class: Vec<u16> = "DdFrozenWindow\0".encode_utf16().collect();
        unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            let mut c: WNDCLASSW = std::mem::zeroed();
            c.lpfnWndProc = Some(proc);
            c.hInstance = instance;
            c.lpszClassName = class.as_ptr();
            RegisterClassW(&c);
            let none = std::ptr::null_mut();
            let style = WS_OVERLAPPEDWINDOW | WS_VISIBLE;
            let w = CreateWindowExW(
                0, class.as_ptr(), class.as_ptr(), style, 0, 0, 80, 60, none, none, instance, std::ptr::null(),
            );
            assert!(!w.is_null());
            windows_sys::Win32::UI::WindowsAndMessaging::SetTimer(w, 1, 100, None);
            let end = std::time::Instant::now() + Duration::from_secs(3);
            let mut m: MSG = std::mem::zeroed();
            while std::time::Instant::now() < end && GetMessageW(&mut m, none, 0, 0) > 0 {
                DispatchMessageW(&m);
            }
        }
        std::thread::sleep(Duration::from_secs(120));
    }

    #[test]
    fn a_real_window_that_stops_answering_is_seen_and_its_process_closed() {
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "watchdog::tests::frozen_process"])
            .spawn()
            .unwrap();
        let hung = || window_hung(child.id(), "DdFrozenWindow");
        std::thread::sleep(Duration::from_secs(2));
        let early = hung();
        let seen = (0..30).any(|_| {
            std::thread::sleep(Duration::from_millis(500));
            hung()
        });
        let other_class = window_hung(child.id(), GAME_WINDOW);
        let closed = close(child.id());
        let ended = child.try_wait().unwrap().is_some();
        let _ = child.kill();
        assert!(!early, "it still answered");
        assert!(seen, "the freeze was not seen");
        assert!(!other_class, "only the game's own window counts");
        assert_eq!(closed, Ok(()));
        assert!(ended);
    }
}
