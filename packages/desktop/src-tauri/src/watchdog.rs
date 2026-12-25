//! Restarts Dofus when it freezes: its window stops answering and never comes back, and the breeding
//! stands still until someone closes the game (2026-12-25: frozen at 05:50, found at 11:53).
//!
//! The game is started through the link the Ankama Launcher puts in its own desktop shortcuts. It
//! logs in by itself, but not always: started seconds after the frozen one was closed, it stayed on
//! its JOUER screen (2026-12-25), so it is started again until the character is in. The injector then loads the bridge, and the companion opens the breeding window
//! again, told by the file written here (packages/live/src/reopen.ts).
//!
//! It also keeps the character out of the game during the long phases: the companion writes until when
//! nothing has to be done in game (`pause_file`), the game is closed, and started again at that time.
//!
//! A game that is gone without either was perhaps closed on purpose: it stays closed.

use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dofus_inject::{dofus_pids, find_dofus_pid};
use windows_sys::core::BOOL;
use windows_sys::Win32::Foundation::{CloseHandle, HWND, LPARAM, WAIT_OBJECT_0};
use windows_sys::Win32::System::Threading::{
    OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};
use windows_sys::Win32::System::SystemInformation::GetTickCount;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId, IsHungAppWindow,
    IsWindowVisible, SetWindowPos, ShowWindow, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SW_SHOWMINNOACTIVE, SW_SHOWNOACTIVATE,
};

use crate::config::data_dir;
use crate::injector::GameStatus;

const GAME_WINDOW: &str = "UnityWndClass";
const LAUNCH_LINK: &str = "zaap://Krosmoz/game/dofus/dofus3/windows?launch&trigger=desktop_shortcut";

const LAUNCHER_WINDOW: &str = "Chrome_WidgetWin_1";
const LAUNCHER_TITLE: &str = "Ankama Launcher";
/// For the launcher to start the game by itself (it takes 3 s), before its window is brought up.
const LAUNCHER_WAIT: Duration = Duration::from_secs(8);
const LAUNCHER_WAKES: u32 = 3;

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
/// After a return that failed (server maintenance, game update), before the next one.
const RETURN_AGAIN_S: u64 = 30 * 60;
/// The player is at the game when its window is in front and they touched the PC this recently.
const AT_GAME_MS: u32 = 5 * 60_000;

pub fn reopen_file() -> PathBuf {
    data_dir().join("reopen-paddocks")
}

/// Until when the game stays closed, in Unix ms. Written by the companion, which deletes it once it
/// reads the herd again.
pub fn pause_file() -> PathBuf {
    data_dir().join("paused-until")
}

/// What the user lets the watchdog do; nothing at all without `automate`.
#[derive(Clone, Copy)]
pub struct Allowed {
    pub automate: bool,
    /// Restart a frozen game.
    pub restart: bool,
    /// Close the game for the pauses the companion asks for.
    pub pause: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Look {
    pub pid: Option<u32>,
    /// The game's window has not answered Windows for 5 s.
    pub hung: bool,
    /// The window's title names a character.
    pub logged_in: bool,
    /// Not to be closed for a pause: the player is at it, or another client runs and either may be the
    /// one that raises the mounts.
    pub taken: bool,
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
    /// Close this game until the pause is over.
    Leave(u32),
    /// The pause is over: start the game.
    Return,
}

/// Where the game stands in the pause of the file.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Pause {
    #[default]
    None,
    Away,
    /// The player started the game during the pause: left alone until they close it.
    Theirs,
    /// Over, and the game was started again: never twice, a game closed after that stays closed.
    Over,
    /// The game did not come back: tried again at this time (Unix seconds).
    Retry(u64),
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
    pause: Pause,
}

impl Watch {
    /// `until`: Unix seconds of the end of the pause asked for. `freezes`: restart a frozen game.
    fn next(&mut self, look: Look, now_s: u64, until: Option<u64>, freezes: bool) -> Option<Act> {
        if self.starting.is_none() && self.login.is_none() {
            if let Some(act) = self.check_pause(look, now_s, until) {
                return Some(act);
            }
        }
        let coming = self.login.is_some();
        let act = self.step(Look { hung: look.hung && freezes, ..look }, now_s);
        let died = coming && look.pid.is_none();
        if self.pause == Pause::Over && (died || act == Some(Act::GiveUp)) {
            self.pause = Pause::Retry(now_s + RETURN_AGAIN_S);
        }
        act
    }

    fn check_pause(&mut self, look: Look, now_s: u64, until: Option<u64>) -> Option<Act> {
        let Some(until) = until else {
            self.pause = Pause::None;
            return None;
        };
        let (pause, act) = match (now_s < until, look.pid, self.pause) {
            (true, None, _) => (Pause::Away, None),
            (true, Some(_), Pause::Away | Pause::Theirs) => (Pause::Theirs, None),
            (true, Some(_), was) if look.taken => (was, None),
            (true, Some(pid), was) => (was, Some(Act::Leave(pid))),
            (false, _, Pause::Over) => (Pause::Over, None),
            (false, _, Pause::Retry(at)) if now_s < at => (Pause::Retry(at), None),
            (false, None, _) => (Pause::Over, Some(Act::Return)),
            (false, Some(_), Pause::Theirs) => (Pause::Theirs, None),
            (false, Some(pid), Pause::Retry(_)) => (Pause::Over, Some(Act::Relog(pid))),
            // The app itself was restarted while the game was coming back.
            (false, Some(_), _) => {
                self.login = Some(0);
                (Pause::Over, Some(Act::Back))
            }
        };
        self.pause = pause;
        act
    }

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
        None => Look { pid: None, hung: false, logged_in: false, taken: false },
        Some(pid) => {
            let window = find_window(pid, GAME_WINDOW);
            Look {
                pid: Some(pid),
                hung: window.hung,
                logged_in: names_character(&window.title),
                taken: dofus_pids().len() > 1 || player_at(pid),
            }
        }
    }
}

fn player_at(pid: u32) -> bool {
    unsafe {
        let mut front = 0;
        GetWindowThreadProcessId(GetForegroundWindow(), &mut front);
        let mut last = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        front == pid && GetLastInputInfo(&mut last) != 0 && GetTickCount().wrapping_sub(last.dwTime) < AT_GAME_MS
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
    if code <= 32 {
        return Err(format!("ShellExecute: {code}"));
    }
    std::thread::spawn(wake_launcher);
    Ok(())
}

unsafe extern "system" fn visit_launcher(window: HWND, found: LPARAM) -> BOOL {
    let read = |get: unsafe extern "system" fn(HWND, *mut u16, i32) -> i32| {
        let mut text = [0u16; 64];
        let length = get(window, text.as_mut_ptr(), text.len() as i32);
        String::from_utf16_lossy(&text[..length.max(0) as usize])
    };
    if IsWindowVisible(window) != 0 && read(GetClassNameW) == LAUNCHER_WINDOW && read(GetWindowTextW) == LAUNCHER_TITLE {
        *(found as *mut HWND) = window;
        return 0;
    }
    1
}

fn launcher_window() -> Option<HWND> {
    let mut found: HWND = std::ptr::null_mut();
    unsafe { EnumWindows(Some(visit_launcher), &mut found as *mut HWND as LPARAM) };
    (!found.is_null()).then_some(found)
}

/// Shows a window above the others without giving it the keyboard. Coming to the front is not enough:
/// Chromium only looks again at what is covered when a window is minimized or restored.
fn bring_up(window: HWND) {
    unsafe {
        ShowWindow(window, SW_SHOWMINNOACTIVE);
        ShowWindow(window, SW_SHOWNOACTIVATE);
        SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
    }
}

/// The launcher's page stands still while other windows cover it, and the link with it: the game
/// started only once the player clicked on the launcher (2026-12-25).
fn wake_launcher() {
    for _ in 0..LAUNCHER_WAKES {
        std::thread::sleep(LAUNCHER_WAIT);
        if find_dofus_pid().is_some() {
            return;
        }
        let Some(window) = launcher_window() else {
            log("the launcher has not started the game, and shows no window");
            continue;
        };
        bring_up(window);
        std::thread::sleep(LAUNCHER_WAIT);
        unsafe { SetWindowPos(window, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE) };
        log(&format!("the launcher was waiting, its window brought up: game started {}", find_dofus_pid().is_some()));
    }
}

fn since_1970() -> Duration {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default()
}

/// Written beside, then renamed: the companion never reads half of it.
fn write_ms(file: PathBuf, ms: u64) -> std::io::Result<()> {
    let tmp = file.with_extension("app.tmp");
    std::fs::write(&tmp, ms.to_string())?;
    std::fs::rename(tmp, file)
}

fn ask_to_reopen() -> std::io::Result<()> {
    write_ms(reopen_file(), since_1970().as_millis() as u64)
}

/// The end of the pause asked for, in Unix ms.
fn read_pause() -> Option<u64> {
    let text = std::fs::read(pause_file()).ok()?;
    let ms = std::str::from_utf8(&text).ok().and_then(|t| t.trim().parse().ok());
    if ms.is_none() {
        log("the pause file does not hold a time: deleting it");
        end_pause();
    }
    ms
}

fn end_pause() {
    match std::fs::remove_file(pause_file()) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => log(&format!("pause file not deleted: {e}")),
        _ => {}
    }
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

pub fn start(status: Arc<Mutex<GameStatus>>, allowed: impl Fn() -> Allowed + Send + 'static) {
    std::thread::spawn(move || {
        let mut watch = Watch::default();
        // Started by the player while the app was not there, or the app ended before closing it: the
        // companion decides again.
        if read_pause().is_some_and(|ms| ms / 1000 > since_1970().as_secs()) && find_dofus_pid().is_some() {
            log("a pause was asked for, but the game runs: forgetting it");
            end_pause();
        }
        let say = |text: Option<&str>| status.lock().unwrap().restart = text.map(String::from);
        loop {
            std::thread::sleep(EVERY);
            let may = allowed();
            if !may.automate {
                // Kept while the game is closed: switched on again, the character comes back.
                if find_dofus_pid().is_some() {
                    end_pause();
                }
                watch.pause = Pause::None;
                if watch.starting.is_some() || watch.login.is_some() || watch.hung > 0 {
                    watch = Watch { restarts: watch.restarts, ..Watch::default() };
                    say(None);
                }
                continue;
            }
            let pause = read_pause();
            // Switched off during a pause: it is over, the character comes back now.
            let until = pause.map(|ms| if may.pause { ms / 1000 } else { 0 });
            let act = watch.next(look(), since_1970().as_secs(), until, may.restart);
            let returning = watch.pause != Pause::None;
            match act {
                None => {}
                Some(Act::Leave(pid)) => match close(pid) {
                    Ok(()) => {
                        watch.pause = Pause::Away;
                        // Again: the companion may have deleted it while the game was closing.
                        let kept = write_ms(pause_file(), pause.unwrap_or_default());
                        log(&format!("nothing to do in game for a while: closed (pid {pid}), pause kept: {kept:?}"));
                        say(None);
                    }
                    Err(e) => {
                        log(&format!("not closed for the pause: {e}"));
                        end_pause();
                    }
                },
                Some(Act::Return) => {
                    watch.closed();
                    say(Some("reconnexion en cours"));
                    log(&format!("the pause is over, asking the launcher for the game: {:?}", launch()));
                }
                Some(act @ (Act::Close(pid) | Act::Relog(pid))) => {
                    let why = match act {
                        Act::Close(_) => "has not answered for 3 min",
                        _ => "is still on its login screen",
                    };
                    log(&format!("the game (pid {pid}) {why}: closing it"));
                    say(Some(if returning { "reconnexion en cours" } else { "le jeu a gelé : redémarrage en cours" }));
                    match close(pid) {
                        Ok(()) => {
                            watch.closed();
                            log(&format!("closed, asking the launcher for a new one: {:?}", launch()));
                        }
                        Err(e) => {
                            log(&format!("not closed: {e}"));
                            say(Some("le jeu ne se ferme pas : ferme-le à la main"));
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
                    say(Some(if returning {
                        "la reconnexion a échoué : nouvel essai dans 30 min"
                    } else {
                        "le jeu a gelé et n’a pas pu être relancé : relance-le à la main"
                    }));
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

    const FROZEN: Look = Look { pid: Some(7), hung: true, logged_in: true, taken: false };
    const FINE: Look = Look { pid: Some(7), hung: false, logged_in: true, taken: false };
    const LOGIN: Look = Look { pid: Some(8), hung: false, logged_in: false, taken: false };
    const GONE: Look = Look { pid: None, hung: false, logged_in: false, taken: false };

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

    /// Against the real launcher, which must be covered by another window: its log then shows the
    /// page of the link loading (`NEWS_SERVICE`) right after this.
    #[test]
    #[ignore]
    fn the_real_launcher_is_brought_up() {
        let window = launcher_window().expect("the launcher is not open");
        let front = unsafe { GetForegroundWindow() };
        bring_up(window);
        std::thread::sleep(Duration::from_secs(3));
        unsafe { SetWindowPos(window, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE) };
        assert_eq!(front, unsafe { GetForegroundWindow() });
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
        let later = Look { pid: Some(9), ..FROZEN };
        assert_eq!(w.step(FINE, 200), None);
        assert_eq!(first(&mut w, later, 100, 100 + RESTARTS_IN_S), Some((FROZEN_LOOKS, Act::Close(9))));
    }

    /// One look during a pause that ends at 1000, freezes not handled.
    fn paused(w: &mut Watch, look: Look, now: u64) -> Option<Act> {
        w.next(look, now, Some(1000), false)
    }

    #[test]
    fn a_pause_closes_the_game_then_starts_it_once_at_its_end() {
        let mut w = Watch::default();
        assert_eq!(paused(&mut w, FINE, 10), Some(Act::Leave(7)));
        w.pause = Pause::Away;
        for now in [20, 500, 999] {
            assert_eq!(paused(&mut w, GONE, now), None);
        }
        assert_eq!(paused(&mut w, GONE, 1000), Some(Act::Return));
        w.closed();
        assert_eq!(paused(&mut w, GONE, 1010), None);
        assert_eq!(paused(&mut w, LOGIN, 1020), Some(Act::Back));
        assert_eq!(paused(&mut w, FINE, 1030), Some(Act::LoggedIn));
        assert_eq!(paused(&mut w, FINE, 1040), None);
        assert!(w.restarts.is_empty());
        // The companion read the herd, and asks for the next pause later.
        assert_eq!(w.next(FINE, 1050, None, false), None);
        assert_eq!(w.next(FINE, 1500, Some(2000), false), Some(Act::Leave(7)));
    }

    #[test]
    fn a_pause_goes_on_after_the_app_restarts() {
        let mut w = Watch::default();
        assert_eq!(paused(&mut w, GONE, 10), None);
        assert_eq!(paused(&mut w, GONE, 1000), Some(Act::Return));
    }

    #[test]
    fn a_game_the_player_starts_during_the_pause_is_left_alone_until_they_close_it() {
        let mut w = Watch::default();
        assert_eq!(paused(&mut w, GONE, 10), None);
        for now in [20, 900, 1100] {
            assert_eq!(paused(&mut w, FINE, now), None);
        }
        assert_eq!(paused(&mut w, GONE, 1200), Some(Act::Return));
        // Closed before the date: away again, until the date.
        let mut w = Watch::default();
        assert_eq!(paused(&mut w, GONE, 10), None);
        assert_eq!(paused(&mut w, FINE, 20), None);
        assert_eq!(paused(&mut w, GONE, 30), None);
        assert_eq!(paused(&mut w, GONE, 1000), Some(Act::Return));
    }

    #[test]
    fn a_game_in_use_is_not_closed_for_a_pause() {
        let mut w = Watch::default();
        assert_eq!(paused(&mut w, Look { taken: true, ..FINE }, 10), None);
        assert_eq!(paused(&mut w, FINE, 20), Some(Act::Leave(7)));
    }

    #[test]
    fn a_game_closed_once_the_character_was_back_stays_closed() {
        let mut w = Watch::default();
        assert_eq!(paused(&mut w, GONE, 1000), Some(Act::Return));
        w.closed();
        assert_eq!(paused(&mut w, LOGIN, 1010), Some(Act::Back));
        assert_eq!(paused(&mut w, FINE, 1020), Some(Act::LoggedIn));
        for now in 1030..9000 {
            assert_eq!(paused(&mut w, GONE, now), None);
        }
    }

    #[test]
    fn a_return_that_fails_is_tried_again_every_30_min() {
        let mut w = Watch::default();
        assert_eq!(paused(&mut w, GONE, 1000), Some(Act::Return));
        for at in [1000, 1000 + RETURN_AGAIN_S] {
            w.closed();
            let acts: Vec<Act> = (0..1000).filter_map(|_| paused(&mut w, GONE, at)).collect();
            assert_eq!(acts, [Act::Launch, Act::Launch, Act::GiveUp]);
            assert_eq!(paused(&mut w, GONE, at + RETURN_AGAIN_S), Some(Act::Return));
        }
        // Up, but on its login screen: closed and started again.
        w.pause = Pause::Retry(5000);
        w.starting = None;
        assert_eq!(paused(&mut w, LOGIN, 5000), Some(Act::Relog(8)));
    }

    #[test]
    fn a_game_that_dies_before_the_character_is_in_is_started_again() {
        let mut w = Watch::default();
        assert_eq!(paused(&mut w, GONE, 1000), Some(Act::Return));
        w.closed();
        assert_eq!(paused(&mut w, LOGIN, 1010), Some(Act::Back));
        assert_eq!(paused(&mut w, GONE, 1020), None);
        assert_eq!(paused(&mut w, GONE, 1020 + RETURN_AGAIN_S), Some(Act::Return));
    }

    #[test]
    fn an_app_restarted_during_the_return_sees_it_through() {
        let mut w = Watch::default();
        assert_eq!(paused(&mut w, LOGIN, 1010), Some(Act::Back));
        let seen = (0..100).find_map(|_| paused(&mut w, LOGIN, 1020));
        assert_eq!(seen, Some(Act::Relog(8)));
    }

    #[test]
    fn a_frozen_game_is_left_alone_when_only_the_pauses_are_on() {
        let mut w = Watch::default();
        for _ in 0..1000 {
            assert_eq!(w.next(FROZEN, 0, None, false), None);
        }
        assert_eq!((0..100).find_map(|_| w.next(FROZEN, 0, None, true)), Some(Act::Close(7)));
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
