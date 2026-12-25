//! Loading the bridge DLL into the running game: shared by the `dofus-host` CLI and the desktop
//! app (packages/desktop), which does it natively instead of starting the CLI.

use std::ffi::c_void;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::ptr;
use std::time::Duration;

use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::Debug::WriteProcessMemory;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleA, GetProcAddress};
use windows_sys::Win32::System::Memory::{
    VirtualAllocEx, VirtualFreeEx, MEM_COMMIT, MEM_RELEASE, MEM_RESERVE, PAGE_READWRITE,
};
use windows_sys::Win32::System::SystemInformation::GetSystemTimeAsFileTime;
use windows_sys::Win32::System::Threading::{
    CreateRemoteThread, GetExitCodeThread, GetProcessTimes, OpenProcess, WaitForSingleObject,
    PROCESS_CREATE_THREAD, PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_VM_OPERATION, PROCESS_VM_READ, PROCESS_VM_WRITE,
};

/// The bridge's RPC door, loopback only.
pub const PORT: u16 = 47777;

pub fn find_dofus_pid() -> Option<u32> {
    dofus_pids().first().copied()
}

/// Every game running, one per client open.
pub fn dofus_pids() -> Vec<u32> {
    let mut pids = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return pids;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                if name.eq_ignore_ascii_case("Dofus.exe") {
                    pids.push(entry.th32ProcessID);
                }
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
    }
    pids
}

unsafe fn inject_into(pid: u32, dll_path: &str) -> Result<(), String> {
    let proc = OpenProcess(
        PROCESS_CREATE_THREAD | PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ | PROCESS_QUERY_INFORMATION,
        0,
        pid,
    );
    if proc.is_null() {
        return Err(format!("OpenProcess({pid}) failed: {}", std::io::Error::last_os_error()));
    }

    let path_bytes = dll_path.as_bytes();
    let remote = VirtualAllocEx(
        proc,
        ptr::null(),
        path_bytes.len() + 1,
        MEM_COMMIT | MEM_RESERVE,
        PAGE_READWRITE,
    );
    if remote.is_null() {
        CloseHandle(proc);
        return Err("VirtualAllocEx failed".into());
    }
    let written = WriteProcessMemory(proc, remote, path_bytes.as_ptr().cast(), path_bytes.len(), ptr::null_mut());
    if written == 0 {
        CloseHandle(proc);
        return Err("WriteProcessMemory failed".into());
    }

    let kernel32 = GetModuleHandleA(b"kernel32.dll\0".as_ptr());
    let loadlib = GetProcAddress(kernel32, b"LoadLibraryA\0".as_ptr())
        .ok_or("LoadLibraryA not found in kernel32")?;
    let thread = CreateRemoteThread(
        proc,
        ptr::null(),
        0,
        Some(std::mem::transmute::<_, unsafe extern "system" fn(*mut c_void) -> u32>(loadlib)),
        remote.cast(),
        0,
        ptr::null_mut(),
    );
    if thread.is_null() {
        CloseHandle(proc);
        return Err("CreateRemoteThread failed".into());
    }
    WaitForSingleObject(thread, 10_000);
    // VERIFY the remote LoadLibrary actually loaded the module: the thread's
    // exit code is the returned HMODULE (0 = failure) — a silent no-op inject
    // wasted many sessions.
    let mut exit_code: u32 = 0;
    GetExitCodeThread(thread, &mut exit_code);
    if exit_code == 0 {
        VirtualFreeEx(proc, remote, 0, MEM_RELEASE);
        CloseHandle(thread);
        CloseHandle(proc);
        return Err(format!(
            "remote LoadLibraryA failed (exit code 0) — last error: {}",
            std::io::Error::last_os_error()
        ));
    }
    VirtualFreeEx(proc, remote, 0, MEM_RELEASE);
    CloseHandle(thread);
    CloseHandle(proc);
    Ok(())
}

/// Scratch dir for randomized DLL copies (kept out of the repo).
pub fn scratch_dir() -> PathBuf {
    let dir = std::env::temp_dir().join("d3h");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Copy `src` to `dir` under a FULLY RANDOM name — muci's recipe: 6 random
/// lowercase letters from a CSPRNG, no recognizable prefix, retry on collision.
pub fn random_dll_copy(src: &Path, dir: &Path) -> Result<PathBuf, String> {
    // BCryptGenRandom = CNG CSPRNG, no extra crate needed
    use windows_sys::Win32::Security::Cryptography::{
        BCryptCloseAlgorithmProvider, BCryptGenRandom, BCryptOpenAlgorithmProvider,
    };
    for _ in 0..16 {
        let mut bytes = [0u8; 6];
        let alg = unsafe {
            let mut h: *mut c_void = std::ptr::null_mut();
            let st = BCryptOpenAlgorithmProvider(
                &mut h,
                [82u16, 78u16, 71u16, 0u16].as_ptr(), // "RNG" wide
                std::ptr::null(),
                0,
            );
            if st != 0 {
                return Err(format!("BCryptOpenAlgorithmProvider failed: ntstatus {st}"));
            }
            let st2 = BCryptGenRandom(h, bytes.as_mut_ptr(), bytes.len() as u32, 0);
            BCryptCloseAlgorithmProvider(h, 0);
            if st2 != 0 {
                return Err(format!("BCryptGenRandom failed: ntstatus {st2}"));
            }
            h
        };
        let _ = alg;
        let name: String = bytes
            .iter()
            .map(|b| char::from(b'a' + (b % 26)))
            .collect();
        let path = dir.join(format!("{name}.dll"));
        if !path.exists() {
            return std::fs::copy(src, &path)
                .map(|_| path)
                .map_err(|e| format!("copy: {e}"));
        }
    }
    Err("could not find a free random name".into())
}

pub fn inject_dofus(dll: &Path, pid_arg: Option<u32>) -> Result<(u32, String), String> {
    let dll = dll.canonicalize().map_err(|e| format!("dll not found: {e}"))?;
    let path = dll.to_str().ok_or("dll path not utf8")?.to_string();
    let pid = match pid_arg {
        Some(p) => p,
        None => find_dofus_pid().ok_or("Dofus.exe not running")?,
    };
    unsafe { inject_into(pid, &path)? };
    Ok((pid, path))
}


/// Write the plugin bytes a program embeds into the scratch dir (the copy source of an injection).
pub fn materialize(bytes: &[u8]) -> std::io::Result<PathBuf> {
    let path = scratch_dir().join("plugin_src.dll");
    if std::fs::read(&path).map_or(true, |have| have != bytes) {
        std::fs::write(&path, bytes)?;
    }
    Ok(path)
}

/// Seconds since the process started.
pub fn uptime(pid: u32) -> Option<u64> {
    let ticks = |t: FILETIME| ((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64;
    unsafe {
        let proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if proc.is_null() {
            return None;
        }
        let (mut created, mut a, mut b, mut c, mut now): (FILETIME, FILETIME, FILETIME, FILETIME, FILETIME) =
            std::mem::zeroed();
        let ok = GetProcessTimes(proc, &mut created, &mut a, &mut b, &mut c);
        CloseHandle(proc);
        if ok == 0 {
            return None;
        }
        GetSystemTimeAsFileTime(&mut now);
        Some(ticks(now).saturating_sub(ticks(created)) / 10_000_000)
    }
}

/// What the bridge port says. Only `Down` (connection refused: nobody listens) allows an
/// injection; a timeout says nothing, and must never lead to a second one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Bridge {
    Up,
    Down,
    Unknown,
}

pub fn probe() -> Bridge {
    let addr = SocketAddr::from(([127, 0, 0, 1], PORT));
    match TcpStream::connect_timeout(&addr, Duration::from_secs(4)) {
        Ok(mut s) => {
            let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
            let mut line = String::new();
            let sent = s.write_all(b"{\"cmd\":\"ping\"}\n").is_ok();
            if sent && BufReader::new(s).read_line(&mut line).is_ok() && line.contains("\"ok\":true") {
                Bridge::Up
            } else {
                Bridge::Unknown
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => Bridge::Down,
        Err(_) => Bridge::Unknown,
    }
}

/// Load the plugin (`bytes`) into the game and wait until it answers.
pub fn inject_and_wait(bytes: &[u8], pid: u32, seconds: u64) -> Result<(), String> {
    let src = materialize(bytes).map_err(|e| format!("write the plugin: {e}"))?;
    let copy = random_dll_copy(&src, &scratch_dir())?;
    inject_dofus(&copy, Some(pid))?;
    for _ in 0..seconds {
        if probe() == Bridge::Up {
            return Ok(());
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    Err(format!("the plugin did not answer within {seconds} s"))
}
