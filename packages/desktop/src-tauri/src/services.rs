//! The two node processes behind the window: the engine (database, planning, API) and the companion
//! (reads the game and acts in it). Each has a thread that starts it, restarts it when it dies, and
//! asks it to finish cleanly (by closing its stdin) before it is stopped.

use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

/// Windows ends every process of the job when the app goes, however it goes.
pub struct Job(HANDLE);
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Job {
    pub fn new() -> io::Result<Job> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err(io::Error::last_os_error());
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of_val(&info) as u32,
            );
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Job(job))
        }
    }

    fn add(&self, child: &Child) -> io::Result<()> {
        if unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as HANDLE) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

/// How to start a service; asked again at every start, so a changed option is picked up.
pub struct Launch {
    pub node: PathBuf,
    pub script: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub running: bool,
    /// Unix milliseconds.
    pub started_at: Option<u64>,
    /// Restarts after it died by itself, since the app started.
    pub crashes: u32,
    pub last_error: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum Ask {
    Run,
    Restart,
    Stop,
}

struct Shared {
    ask: Ask,
    status: ServiceStatus,
}

pub struct Service {
    shared: Arc<Mutex<Shared>>,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

const LOG_MAX: u64 = 10 * 1024 * 1024;

/// The log file to append to; past LOG_MAX the old one is kept once, as `<name>.old`.
fn log_file(dir: &Path, name: &str) -> io::Result<File> {
    let path = dir.join(name);
    if std::fs::metadata(&path).map_or(false, |m| m.len() > LOG_MAX) {
        let _ = std::fs::rename(&path, dir.join(format!("{name}.old")));
    }
    OpenOptions::new().create(true).append(true).open(path)
}

fn spawn(name: &str, launch: &Launch, logs: &Path, job: &Job) -> io::Result<Child> {
    let mut child = Command::new(&launch.node)
        .arg(&launch.script)
        .args(&launch.args)
        .envs(launch.env.iter().cloned())
        .env("DD_SUPERVISED", "1")
        .current_dir(launch.script.parent().unwrap_or(Path::new(".")))
        .stdin(Stdio::piped())
        .stdout(log_file(logs, &format!("{name}.log"))?)
        .stderr(log_file(logs, &format!("{name}.err.log"))?)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()?;
    if let Err(e) = job.add(&child) {
        let _ = child.kill();
        return Err(e);
    }
    Ok(child)
}

/// Close its stdin (its cue to finish what it is doing), wait, then end it.
fn finish(child: &mut Child, grace: Duration) {
    drop(child.stdin.take());
    let until = Instant::now() + grace;
    while Instant::now() < until {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
}

impl Service {
    pub fn start(
        name: &'static str,
        logs: PathBuf,
        job: Arc<Job>,
        grace: Duration,
        launch: impl Fn() -> Launch + Send + 'static,
    ) -> Service {
        let shared = Arc::new(Mutex::new(Shared { ask: Ask::Run, status: ServiceStatus::default() }));
        let s = shared.clone();
        let thread = std::thread::spawn(move || {
            let mut backoff = Duration::from_secs(1);
            loop {
                if s.lock().unwrap().ask == Ask::Stop {
                    return;
                }
                s.lock().unwrap().ask = Ask::Run;
                let begun = Instant::now();
                let died = match spawn(name, &launch(), &logs, &job) {
                    Err(e) => Some(format!("ne démarre pas : {e}")),
                    Ok(mut child) => {
                        {
                            let mut g = s.lock().unwrap();
                            g.status.running = true;
                            g.status.started_at =
                                SystemTime::now().duration_since(UNIX_EPOCH).ok().map(|d| d.as_millis() as u64);
                        }
                        loop {
                            if s.lock().unwrap().ask != Ask::Run {
                                finish(&mut child, grace);
                                break None;
                            }
                            match child.try_wait() {
                                Ok(Some(st)) => break Some(format!("s'est arrêté ({st})")),
                                Ok(None) => std::thread::sleep(Duration::from_millis(250)),
                                Err(e) => break Some(e.to_string()),
                            }
                        }
                    }
                };
                {
                    let mut g = s.lock().unwrap();
                    g.status.running = false;
                    if let Some(why) = &died {
                        g.status.crashes += 1;
                        g.status.last_error = Some(why.clone());
                    }
                }
                if died.is_some() {
                    // Dies again right away: wait longer each time, up to a minute.
                    backoff = if begun.elapsed() > Duration::from_secs(60) {
                        Duration::from_secs(1)
                    } else {
                        (backoff * 2).min(Duration::from_secs(60))
                    };
                    let until = Instant::now() + backoff;
                    while Instant::now() < until && s.lock().unwrap().ask == Ask::Run {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
            }
        });
        Service { shared, thread: Mutex::new(Some(thread)) }
    }

    pub fn status(&self) -> ServiceStatus {
        self.shared.lock().unwrap().status.clone()
    }

    pub fn restart(&self) {
        let mut g = self.shared.lock().unwrap();
        if g.ask != Ask::Stop {
            g.ask = Ask::Restart;
        }
    }

    /// Stop it for good and wait until it is gone.
    pub fn stop(&self) {
        self.shared.lock().unwrap().ask = Ask::Stop;
        if let Some(t) = self.thread.lock().unwrap().take() {
            let _ = t.join();
        }
    }
}
