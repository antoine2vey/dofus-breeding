//! dofus-host — CLI: inject the plugin into Dofus.exe, then talk to it.
//!
//!   dofus-host inject                 # find Dofus.exe, inject, wait until ready
//!   dofus-host ping
//!   dofus-host readprices
//!   dofus-host classinfo <ns.name>
//!   dofus-host call <ns.name> <method> [json-args]
//!
//! The protocol is line-delimited JSON over TCP 127.0.0.1:47777 — `probe.py`
//! shows the same interface from Python.

use std::ffi::c_void;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::ptr;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::Debug::WriteProcessMemory;
use windows_sys::Win32::System::Diagnostics::Debug::{
    GetThreadContext, ReadProcessMemory, CONTEXT,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Module32FirstW, Module32NextW, MODULEENTRY32W, Process32FirstW,
    Process32NextW, PROCESSENTRY32W, TH32CS_SNAPMODULE, TH32CS_SNAPMODULE32, TH32CS_SNAPPROCESS,
    TH32CS_SNAPTHREAD, Thread32First, Thread32Next, THREADENTRY32,
};
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleA, GetProcAddress};
use windows_sys::Win32::System::Memory::{
    VirtualAllocEx, VirtualFreeEx, VirtualQueryEx, MEMORY_BASIC_INFORMATION, MEM_COMMIT, MEM_RELEASE,
    MEM_RESERVE, PAGE_EXECUTE_READWRITE, PAGE_READWRITE,
};
use windows_sys::Win32::System::Threading::{
    CreateRemoteThread, GetExitCodeThread, GetProcessId, OpenProcess, OpenThread, ResumeThread,
    SuspendThread, WaitForSingleObject, PROCESS_CREATE_THREAD, PROCESS_QUERY_INFORMATION,
    PROCESS_VM_OPERATION, PROCESS_VM_READ, PROCESS_VM_WRITE, THREAD_GET_CONTEXT, THREAD_QUERY_INFORMATION,
    THREAD_SUSPEND_RESUME,
};

const PORT: u16 = 47777;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(|s| s.as_str()) {
        Some("inject") => {
            let mut dll = default_dll_path();
            let mut pid_arg: Option<u32> = None;
            for a in args.iter().skip(1) {
                if let Ok(p) = a.parse::<u32>() {
                    pid_arg = Some(p);
                } else {
                    dll = PathBuf::from(a);
                }
            }
            // Distribution behavior: ALWAYS inject a fully-random-named copy
            // (muci recipe) — the canonical dofus_plugin.dll is never loaded
            // directly, so it stays free to be rebuilt/replaced at any time.
            let dir = scratch_dir();
            let randomized = random_dll_copy(&dll, &dir).unwrap_or_else(|e| {
                eprintln!("randomize dll failed: {e}");
                std::process::exit(1);
            });
            match inject_dofus(&randomized, pid_arg) {
                Ok((pid, path)) => {
                    println!("injected {path} into Dofus.exe (pid {pid}) — waiting for plugin...");
                    wait_ready(20);
                }
                Err(e) => {
                    eprintln!("inject failed: {e}");
                    std::process::exit(1);
                }
            }
        }
        Some("ping") => print_json(rpc(json!({"cmd": "ping"}))),
        Some("readprices") => print_json(rpc(json!({"cmd": "readprices"}))),
        Some("readpriceslite") => print_json(rpc(json!({"cmd": "readpriceslite"}))),
        Some("dump") => {
            let pid = args
                .get(3)
                .and_then(|a| a.parse::<u32>().ok())
                .or_else(find_dofus_pid);
            if let (Some(addr_s), Some(size_s), Some(p)) =
                (args.get(1), args.get(2), pid)
            {
                let addr = usize::from_str_radix(addr_s.trim_start_matches("0x"), 16).unwrap_or(0);
                let size = size_s.parse::<usize>().unwrap_or(0x40);
                unsafe { dump_mem(p, addr, size) };
            } else {
                eprintln!("usage: dofus-host dump <addr> <size> [pid]");
            }
        }
        Some("regions") => {
            let pid = args
                .get(1)
                .and_then(|a| a.parse::<u32>().ok())
                .or_else(find_dofus_pid);
            match pid {
                Some(p) => unsafe {
                    let proc = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, p);
                    if proc.is_null() {
                        eprintln!("OpenProcess failed: {}", std::io::Error::last_os_error());
                        return;
                    }
                    let mut addr: usize = 0;
                    let mut count = 0;
                    loop {
                        let mut mbi: MEMORY_BASIC_INFORMATION = std::mem::zeroed();
                        let q = VirtualQueryEx(
                            proc,
                            addr as _,
                            &mut mbi,
                            std::mem::size_of::<MEMORY_BASIC_INFORMATION>() as usize,
                        );
                        if q == 0 {
                            break;
                        }
                        // committed + RW + big
                        if mbi.State == 0x1000
                            && mbi.Protect & 0xFF == 0x04
                            && mbi.RegionSize >= 0x90000
                        {
                            println!(
                                "region {:#x} size={:#x} protect={:#x}",
                                mbi.BaseAddress as usize, mbi.RegionSize, mbi.Protect
                            );
                            count += 1;
                            if count >= 15 {
                                break;
                            }
                        }
                        addr = mbi.BaseAddress as usize + mbi.RegionSize;
                        if addr == 0 {
                            break;
                        }
                    }
                    println!("({count} big RW regions found)");
                    CloseHandle(proc);
                },
                None => eprintln!("Dofus.exe not running"),
            }
        }
        Some("recommit") => {
            let pid = args
                .get(1)
                .and_then(|a| a.parse::<u32>().ok())
                .or_else(find_dofus_pid);
            match pid {
                Some(p) => unsafe {
                    let proc = OpenProcess(
                        PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_VM_OPERATION,
                        0,
                        p,
                    );
                    if proc.is_null() {
                        eprintln!("OpenProcess failed: {}", std::io::Error::last_os_error());
                        return;
                    }
                    let base = args.get(2).and_then(|a| usize::from_str_radix(a.trim_start_matches("0x"), 16).ok()).unwrap_or(0);
                    let size = args.get(3).and_then(|a| a.parse::<usize>().ok()).unwrap_or(0x1000);
                    let a = VirtualAllocEx(proc, base as _, size, MEM_COMMIT, PAGE_EXECUTE_READWRITE);
                    println!("recommit {base:#x}+{size:#x} -> {a:?} (err {})", std::io::Error::last_os_error());
                    if !a.is_null() {
                        let marker: u8 = 0x5A;
                        let mut w = 0;
                        WriteProcessMemory(proc, a, (&marker as *const u8).cast(), 1, &mut w);
                        println!("marker written");
                        if args.get(4).map(|s| s == "keep").unwrap_or(false) {
                            println!("KEEPING (not freeing)");
                        } else {
                            VirtualFreeEx(proc, a, 0, MEM_RELEASE);
                        }
                    }
                    CloseHandle(proc);
                },
                None => eprintln!("Dofus.exe not running"),
            }
        }
        Some("fixlock") => {
            let pid = args
                .get(1)
                .and_then(|a| a.parse::<u32>().ok())
                .or_else(find_dofus_pid);
            match pid {
                Some(p) => unsafe {
                    let proc = OpenProcess(
                        PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_VM_OPERATION,
                        0,
                        p,
                    );
                    if proc.is_null() {
                        eprintln!("OpenProcess failed: {}", std::io::Error::last_os_error());
                        return;
                    }
                    let ntdll = GetModuleHandleA(b"ntdll.dll\0".as_ptr());
                    let nqip = GetProcAddress(ntdll, b"NtQueryInformationProcess\0".as_ptr());
                    if nqip.is_none() {
                        eprintln!("NtQueryInformationProcess not found");
                        CloseHandle(proc);
                        return;
                    }
                    #[repr(C)]
                    struct Pbi {
                        exit_status: i32,
                        peb: *mut c_void,
                        affinity: usize,
                        base_prio: i32,
                        unique_pid: usize,
                        inherited_pid: usize,
                    }
                    let mut pbi: Pbi = std::mem::zeroed();
                    let mut ret_len: u32 = 0;
                    type NtQip = unsafe extern "system" fn(
                        *mut c_void, u32, *mut c_void, u32, *mut u32,
                    ) -> i32;
                    let f: NtQip = std::mem::transmute(nqip.unwrap());
                    let st = f(proc, 0, (&mut pbi as *mut Pbi).cast(), std::mem::size_of::<Pbi>() as u32, &mut ret_len);
                    if st != 0 || pbi.peb.is_null() {
                        eprintln!("NtQueryInformationProcess failed: ntstatus={st}");
                        CloseHandle(proc);
                        return;
                    }
                    println!("PEB at {:p}", pbi.peb);
                    let mut lock_ptr: usize = 0;
                    let mut rd = 0;
                    if ReadProcessMemory(proc, (pbi.peb as usize + 0x110) as _, (&mut lock_ptr as *mut usize).cast(), 8, &mut rd) == 0 || lock_ptr == 0 {
                        eprintln!("read PEB.LoaderLock failed");
                        CloseHandle(proc);
                        return;
                    }
                    println!("LoaderLock CS at {lock_ptr:#x}");
                    let mut cur: [u8; 0x28] = [0; 0x28];
                    ReadProcessMemory(proc, lock_ptr as _, cur.as_mut_ptr().cast(), 0x28, &mut rd);
                    println!(
                        "  before: LockCount={} RecursionCount={} OwningThread={:#x}",
                        i32::from_le_bytes(cur[8..12].try_into().unwrap()),
                        i32::from_le_bytes(cur[12..16].try_into().unwrap()),
                        usize::from_le_bytes(cur[16..24].try_into().unwrap())
                    );
                    let mut patch = [0u8; 16];
                    patch[0..4].copy_from_slice(&(-1i32).to_le_bytes());
                    patch[4..8].copy_from_slice(&0i32.to_le_bytes());
                    patch[8..16].copy_from_slice(&0usize.to_le_bytes());
                    let mut w = 0;
                    let ok = WriteProcessMemory(proc, (lock_ptr + 8) as _, patch.as_ptr().cast(), 16, &mut w);
                    println!("  write ok={ok} bytes={w}");
                    let mut after: [u8; 16] = [0; 16];
                    ReadProcessMemory(proc, (lock_ptr + 8) as _, after.as_mut_ptr().cast(), 16, &mut rd);
                    println!(
                        "  after:  LockCount={} RecursionCount={} OwningThread={:#x}",
                        i32::from_le_bytes(after[0..4].try_into().unwrap()),
                        i32::from_le_bytes(after[4..8].try_into().unwrap()),
                        usize::from_le_bytes(after[8..16].try_into().unwrap())
                    );
                    CloseHandle(proc);
                    println!("fixlock done — test: inject a fresh dll copy");
                },
                None => eprintln!("Dofus.exe not running"),
            }
        }
        Some("alloctest") => {
            let pid = args
                .get(1)
                .and_then(|a| a.parse::<u32>().ok())
                .or_else(find_dofus_pid);
            match pid {
                Some(p) => unsafe {
                    let proc = OpenProcess(
                        PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_VM_OPERATION,
                        0,
                        p,
                    );
                    if proc.is_null() {
                        eprintln!("OpenProcess failed: {}", std::io::Error::last_os_error());
                        return;
                    }
                    let size = args.get(2).and_then(|a| a.parse::<usize>().ok()).unwrap_or(0x1000);
                    let protect = if args.get(4).map(|s| s == "rw").unwrap_or(false) {
                        PAGE_READWRITE
                    } else {
                        PAGE_EXECUTE_READWRITE
                    };
                    let a = VirtualAllocEx(proc, ptr::null(), size, MEM_COMMIT | MEM_RESERVE, protect);
                    println!("allocated {size:#x} protect={protect:#x} at {a:?}");
                    if !a.is_null() {
                        // VirtualQueryEx to see the REAL region state
                        let mut mbi: windows_sys::Win32::System::Memory::MEMORY_BASIC_INFORMATION = std::mem::zeroed();
                        let q = VirtualQueryEx(proc, a as _, &mut mbi, std::mem::size_of::<MEMORY_BASIC_INFORMATION>() as usize);
                        println!(
                            "VirtualQuery: ok={q} region={:#x} state={:#x} protect={:#x}",
                            mbi.RegionSize, mbi.State, mbi.Protect
                        );
                        let val: u8 = 0xAB;
                        let mut w = 0;
                        WriteProcessMemory(proc, a, (&val as *const u8).cast(), 1, &mut w);
                        let mut r: u8 = 0;
                        let mut rd = 0;
                        let ok = ReadProcessMemory(proc, a as _, (&mut r as *mut u8).cast(), 1, &mut rd);
                        println!("read back: ok={ok} val={r:#x}");
                        // read at the END of the region
                        let mut r2: u8 = 0;
                        let ok2 = ReadProcessMemory(proc, (a as usize + size - 1) as _, (&mut r2 as *mut u8).cast(), 1, &mut rd);
                        println!("read end: ok={ok2}");
                        if args.get(3).map(|s| s == "keep").unwrap_or(false) {
                            println!("KEEPING allocation at {a:?} (not freeing)");
                            // warm test: shellcode loop reading every page of the region
                            if args.get(5).map(|s| s == "warm").unwrap_or(false) {
                                // allocate a single page for the shellcode (survives the guard)
                                let sp = VirtualAllocEx(proc, ptr::null(), 0x1000, MEM_COMMIT | MEM_RESERVE, PAGE_EXECUTE_READWRITE);
                                if !sp.is_null() {
                                    let base_addr = a as u64;
                                    let pages = (size / 0x1000) as u64;
                                    // mov rax, base_addr(8) | mov rbx, pages(8) |
                                    // loop: mov rcx,[rax](3) add rax,0x1000(6) sub rbx,1(4) jnz -17(2)
                                    //       jmp loop start (rel -14)
                                    let mut sc: Vec<u8> = Vec::new();
                                    sc.extend_from_slice(&[0x48, 0xB8]);
                                    sc.extend_from_slice(&base_addr.to_le_bytes());
                                    sc.extend_from_slice(&[0x48, 0xBB]);
                                    sc.extend_from_slice(&pages.to_le_bytes());
                                    // loop body (relative jumps)
                                    let loop_start = sc.len() as i64;
                                    sc.extend_from_slice(&[0x48, 0x8B, 0x08]); // mov rcx,[rax]
                                    sc.extend_from_slice(&[0x48, 0x05, 0x00, 0x10, 0x00, 0x00]); // add rax,0x1000
                                    sc.extend_from_slice(&[0x48, 0x83, 0xEB, 0x01]); // sub rbx,1
                                    let jnz_off = loop_start - (sc.len() as i64 + 2);
                                    sc.extend_from_slice(&[0x75, jnz_off as u8]); // jnz loop_start
                                    // jmp back to the loop start (forever)
                                    let back = loop_start - (sc.len() as i64 + 2);
                                    sc.extend_from_slice(&[0xEB, back as u8]);
                                    let mut w = 0;
                                    WriteProcessMemory(proc, sp, sc.as_ptr().cast(), sc.len(), &mut w);
                                    println!("  warmer shellcode ({} bytes) at {sp:?}", sc.len());
                                    let t = CreateRemoteThread(
                                        proc, ptr::null(), 0,
                                        Some(std::mem::transmute::<_, unsafe extern "system" fn(*mut c_void) -> u32>(sp as usize)),
                                        ptr::null(), 0, ptr::null_mut(),
                                    );
                                    if !t.is_null() {
                                        println!("  warmer thread started (tid handle {t:?})");
                                    }
                                }
                            }
                            // scatter test: allocate 2 more single pages
                            if args.get(5).map(|s| s == "scatter").unwrap_or(false) {
                                let hint = args.get(6).and_then(|s| usize::from_str_radix(s.trim_start_matches("0x"), 16).ok());
                                for i in 0..2 {
                                    let want = if let Some(h) = hint {
                                        Some((h + (i + 1) * 0x1000) as _)
                                    } else {
                                        None
                                    };
                                    let p2 = VirtualAllocEx(proc, want.unwrap_or(ptr::null()), 0x1000, MEM_COMMIT | MEM_RESERVE, protect);
                                    if !p2.is_null() {
                                        let marker = 0x10 + i as u8;
                                        let mut w2 = 0;
                                        WriteProcessMemory(proc, p2, (&marker as *const u8).cast(), 1, &mut w2);
                                        println!("  extra page {i}: {p2:?} marker={marker:#x}");
                                    } else {
                                        println!("  extra page {i}: FAILED (err {})", std::io::Error::last_os_error());
                                    }
                                }
                            }
                        } else {
                            VirtualFreeEx(proc, a, 0, MEM_RELEASE);
                        }
                    }
                    CloseHandle(proc);
                },
                None => eprintln!("Dofus.exe not running"),
            }
        }
        Some("maprun") => {
            let pid = args
                .get(1)
                .and_then(|a| a.parse::<u32>().ok())
                .or_else(find_dofus_pid);
            match pid {
                Some(p) => unsafe { map_and_run(p) },
                None => eprintln!("Dofus.exe not running"),
            }
        }
        Some("wakeghost") => {
            let pid = args
                .get(1)
                .and_then(|a| a.parse::<u32>().ok())
                .or_else(find_dofus_pid);
            match pid {
                Some(p) => unsafe { wake_ghost(p) },
                None => eprintln!("Dofus.exe not running"),
            }
        }
        Some("whostuck") => {
            let pid = args
                .get(1)
                .and_then(|a| a.parse::<u32>().ok())
                .or_else(find_dofus_pid);
            match pid {
                Some(p) => unsafe { whos_stuck(p) },
                None => eprintln!("Dofus.exe not running"),
            }
        }
        Some("threads") => {
            let pid = args
                .get(1)
                .and_then(|a| a.parse::<u32>().ok())
                .or_else(find_dofus_pid);
            let filter = args.get(2).and_then(|a| usize::from_str_radix(a.trim_start_matches("0x"), 16).ok());
            match pid {
                Some(p) => unsafe { dump_threads(p, filter) },
                None => eprintln!("Dofus.exe not running"),
            }
        }
        Some("modules") => {
            let pid = args
                .get(1)
                .and_then(|a| a.parse::<u32>().ok())
                .or_else(find_dofus_pid);
            match pid {
                Some(p) => unsafe { dump_modules(p) },
                None => eprintln!("Dofus.exe not running"),
            }
        }
        Some("eject") => {
            // SAFE cycle: sleep the running plugin (unhook + stop server,
            // module STAYS mapped — FreeLibrary of a hooking DLL gets the
            // process killed by Vanguard), then inject the fresh build under
            // a FULLY RANDOM filename (muci recipe: 6 random letters, no
            // recognizable prefix) in a scratch dir.
            let pid = args
                .get(1)
                .and_then(|a| a.parse::<u32>().ok())
                .or_else(find_dofus_pid);
            match pid {
                Some(p) => {
                    let r = rpc(json!({"cmd": "sleep"}));
                    println!("sleep: {}", serde_json::to_string(&r).unwrap_or_default());
                    let dll = default_dll_path();
                    let dir = scratch_dir();
                    match random_dll_copy(&dll, &dir) {
                        Ok(new_path) => {
                            let s = new_path.to_string_lossy().to_string();
                            match inject_dofus(&new_path, Some(p)) {
                                Ok((_, msg)) => println!("re-injected {s}: {msg}"),
                                Err(e) => {
                                    eprintln!("re-inject failed: {e}");
                                    std::process::exit(1);
                                }
                            }
                        }
                        Err(e) => {
                            eprintln!("copy dll failed: {e}");
                            std::process::exit(1);
                        }
                    }
                }
                None => {
                    eprintln!("Dofus.exe not running");
                    std::process::exit(1);
                }
            }
        }
        Some("instances") => {
            let klass = args.get(1).map(|s| s.as_str()).unwrap_or("");
            print_json(rpc(json!({"cmd": "instances", "klass": klass})));
        }
        Some("classinfo") => {
            let klass = args.get(1).map(|s| s.as_str()).unwrap_or("");
            print_json(rpc(json!({"cmd": "classinfo", "klass": klass})));
        }
        Some("call") => {
            let klass = args.get(1).map(|s| s.as_str()).unwrap_or("");
            let method = args.get(2).map(|s| s.as_str()).unwrap_or("");
            let args_json: Value = args
                .get(3)
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or(json!([]));
            print_json(rpc(json!({
                "cmd": "call",
                "klass": klass,
                "method": method,
                "args": args_json,
            })));
        }
        _ => {
            let prog = std::env::args().next().unwrap_or_default();
            println!(
                "usage:\n  {prog} inject [dll-path]\n  {prog} eject [pid]\n  {prog} modules [pid]\n  {prog} threads [pid] [start-filter]\n  {prog} whostuck [pid]\n  {prog} wakeghost [pid]\n  {prog} maprun [pid]\n  {prog} dump <addr> <size> [pid]\n  {prog} regions [pid]\n  {prog} alloctest [pid] <size> [keep] [rw] [warm|scatter] [hint]\n  {prog} recommit [pid] <addr> <size> [keep]\n  {prog} ping\n  {prog} readprices\n  {prog} readpriceslite\n  {prog} instances <ns.name>\n  {prog} classinfo <ns.name>\n  {prog} call <ns.name> <method> [json-args]"
            );
        }
    }
}

/// Default plugin path: prefer the RELEASE build (what we ship), fall back to
/// debug. IMPORTANT: never prefer debug over release — a stale debug dll
/// silently undoes every fix (bit us live: 38 vs 40 exports).
/// The embedded plugin DLL (built by `cargo build --release` before the host).
/// The bytes are baked into this executable at compile time — the bundle is a
/// single self-contained .exe with zero external dependencies.
fn embedded_dll_bytes() -> &'static [u8] {
    static BYTES: &[u8] = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../target/release/dofus_plugin.dll"
    ));
    BYTES
}

/// Materialize the embedded DLL into the scratch dir under its canonical name
/// (only used as the COPY SOURCE for randomized injection). Re-writes it when
/// the embedded bytes differ from what's on disk (fresh build after upgrade).
fn materialize_embedded_dll() -> PathBuf {
    let path = scratch_dir().join("plugin_src.dll");
    let bytes = embedded_dll_bytes();
    let needs_write = match std::fs::read(&path) {
        Ok(existing) => existing.len() != bytes.len() || existing != bytes,
        Err(_) => true,
    };
    if needs_write {
        std::fs::write(&path, bytes)
            .unwrap_or_else(|e| panic!("write embedded dll to {}: {e}", path.display()));
    }
    path
}

fn default_dll_path() -> PathBuf {
    materialize_embedded_dll()
}

// ---- injection ---------------------------------------------------------------

fn find_dofus_pid() -> Option<u32> {
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut pid = None;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                if name.eq_ignore_ascii_case("Dofus.exe") {
                    pid = Some(entry.th32ProcessID);
                    break;
                }
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
        pid
    }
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
fn scratch_dir() -> PathBuf {
    let dir = std::env::temp_dir().join("d3h");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Copy `src` to `dir` under a FULLY RANDOM name — muci's recipe: 6 random
/// lowercase letters from a CSPRNG, no recognizable prefix, retry on collision.
fn random_dll_copy(src: &PathBuf, dir: &PathBuf) -> Result<PathBuf, String> {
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

fn inject_dofus(dll: &PathBuf, pid_arg: Option<u32>) -> Result<(u32, String), String> {
    let dll = dll.canonicalize().map_err(|e| format!("dll not found: {e}"))?;
    let path = dll.to_str().ok_or("dll path not utf8")?.to_string();
    let pid = match pid_arg {
        Some(p) => p,
        None => find_dofus_pid().ok_or("Dofus.exe not running")?,
    };
    unsafe { inject_into(pid, &path)? };
    Ok((pid, path))
}

// ---- ejection (FreeLibrary — no game restart needed between plugin builds) ----

// ---- ghost revival (the loader is wedged; reuse the already-mapped module) ----

/// Find a string in the ghost's mapped memory and the code that references it
/// (RIP-relative LEA), then locate the enclosing function start by scanning
/// back for int3 padding / a function prologue.
unsafe fn find_fn_by_string(
    proc: *mut c_void,
    base: usize,
    image_size: usize,
    needle: &str,
) -> Option<usize> {
    let img = read_process(proc, base, image_size)?;
    // 1) locate the string
    let s = needle.as_bytes();
    let s_off = img.windows(s.len()).position(|w| w == s)?;
    let s_addr = base + s_off;
    println!("  string '{needle}' at {s_addr:#x}");
    // 2) scan .text for 48 8D 05/0D <rel32> (lea rax/rcx, [rip+rel]) pointing at s_addr
    let mut hits: Vec<usize> = Vec::new();
    let mut i = 0usize;
    while i + 7 < img.len() {
        if img[i] == 0x48 && img[i + 1] == 0x8D && (img[i + 2] == 0x05 || img[i + 2] == 0x0D) {
            let rel = i32::from_le_bytes([img[i + 3], img[i + 4], img[i + 5], img[i + 6]]);
            let insn_end = base + i + 7;
            if (insn_end as i64 + rel as i64) as usize == s_addr {
                hits.push(base + i);
            }
        }
        i += 1;
    }
    if hits.is_empty() {
        println!("  no LEA xref found");
        return None;
    }
    let hit = hits[0];
    println!("  xref at {hit:#x} ({} hit(s))", hits.len());
    // dump bytes around the xref to sanity-check the prologue
    let dump_off = hit - base - 0x20;
    let dump = read_process(proc, base + dump_off, 0x40);
    if let Some(d) = dump {
        let hex: Vec<String> = d.iter().map(|b| format!("{b:02x}")).collect();
        println!("  bytes @{dump_off:#x}: {}", hex.join(" "));
    }
    // 3) walk back to the enclosing function start: look for a real prologue
    //    (lea rbp,[rsp+X] = 48 8d ac 24, mov [rsp+8],rbx = 48 89 5c 24, or
    //    push rbp = 55) preceded by padding. Fallback: int3 runs.
    let mut start = 0usize;
    let mut j = hit - base;
    let mut scanned = 0usize;
    while j > 0 && scanned < 0x200 {
        j -= 1;
        scanned += 1;
        if img[j] == 0x48 {
            if img[j + 1] == 0x8d && img[j + 2] == 0xac && img[j + 3] == 0x24 {
                start = j;
                break;
            }
            if img[j + 1] == 0x89 && img[j + 2] == 0x5c && img[j + 3] == 0x24 {
                start = j;
                break;
            }
            if img[j + 1] == 0x83 && img[j + 2] == 0xec {
                start = j;
                break;
            }
        }
        if img[j] == 0x55 && img[j + 1] == 0x48 && img[j + 2] == 0x89 && img[j + 3] == 0xe5 {
            start = j;
            break;
        }
        // int3 padding run: remember the first byte after it
        if img[j] == 0xCC && img[j + 1] != 0xCC {
            start = j + 1;
            break;
        }
    }
    let rva = if start != 0 { start } else { hit - base - 0x40 };
    println!("  function start rva={rva:#x} (base+{:#x})", base + rva);
    // dump the first 48 bytes of the function for identification
    if let Some(d) = read_process(proc, base + rva, 0x60) {
        let hex: Vec<String> = d.iter().map(|b| format!("{b:02x}")).collect();
        println!("  fn bytes: {}", hex.join(" "));
    }
    Some(base + rva)
}

// ---- manual mapping (the loader is wedged — load without LoadLibrary) -------

unsafe fn map_and_run(pid: u32) {
    let dll_path = default_dll_path();
    let bytes = match std::fs::read(&dll_path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("read dll failed: {e}");
            return;
        }
    };
    // --- PE parse (in-memory, on the FILE) ---
    let e_lfanew = u32::from_le_bytes([bytes[0x3C], bytes[0x3D], bytes[0x3E], bytes[0x3F]]) as usize;
    let coff = e_lfanew + 4;
    let num_sections = u16::from_le_bytes([bytes[coff + 2], bytes[coff + 3]]) as usize;
    let opt_size = u16::from_le_bytes([bytes[coff + 16], bytes[coff + 17]]) as usize;
    let opt = coff + 20;
    let is64 = u16::from_le_bytes([bytes[opt], bytes[opt + 1]]) == 0x20B;
    let dd_off = opt + if is64 { 112 } else { 96 };
    let image_base = if is64 {
        u64::from_le_bytes(bytes[opt + 24..opt + 32].try_into().unwrap())
    } else {
        u32::from_le_bytes(bytes[opt + 28..opt + 32].try_into().unwrap()) as u64
    };
    let size_of_image = u32::from_le_bytes(bytes[opt + 56..opt + 60].try_into().unwrap()) as usize;
    let entry_rva = u32::from_le_bytes(bytes[opt + 16..opt + 20].try_into().unwrap()) as usize;
    let import_rva = u32::from_le_bytes(bytes[dd_off + 8..dd_off + 12].try_into().unwrap()) as usize;
    let import_size = u32::from_le_bytes(bytes[dd_off + 12..dd_off + 16].try_into().unwrap()) as usize;
    let reloc_rva = u32::from_le_bytes(bytes[dd_off + 40..dd_off + 44].try_into().unwrap()) as usize;
    let reloc_size = u32::from_le_bytes(bytes[dd_off + 44..dd_off + 48].try_into().unwrap()) as usize;

    let so = opt + opt_size;
    let mut sections: Vec<(usize, usize, usize, usize)> = Vec::new(); // va, vsize, raw, rawsize
    for i in 0..num_sections {
        let s = so + i * 40;
        let vsz = u32::from_le_bytes(bytes[s + 8..s + 12].try_into().unwrap()) as usize;
        let va = u32::from_le_bytes(bytes[s + 12..s + 16].try_into().unwrap()) as usize;
        let rawsz = u32::from_le_bytes(bytes[s + 16..s + 20].try_into().unwrap()) as usize;
        let raw = u32::from_le_bytes(bytes[s + 20..s + 24].try_into().unwrap()) as usize;
        sections.push((va, vsz, raw, rawsz));
    }
    let rva_to_off = |rva: usize| -> Option<usize> {
        for &(va, vsz, raw, _) in &sections {
            if va <= rva && rva < va + vsz {
                return Some(raw + (rva - va));
            }
        }
        None
    };

    println!("map: image_base={image_base:#x} size={size_of_image:#x} entry={entry_rva:#x}");

    // --- open the target ---
    let proc = OpenProcess(
        PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_VM_OPERATION
            | PROCESS_CREATE_THREAD,
        0,
        pid,
    );
    if proc.is_null() {
        eprintln!("OpenProcess failed: {}", std::io::Error::last_os_error());
        return;
    }

    // --- allocate + write headers/sections ---
    let base = VirtualAllocEx(
        proc,
        ptr::null(),
        size_of_image,
        MEM_COMMIT | MEM_RESERVE,
        PAGE_EXECUTE_READWRITE,
    );
    if base.is_null() {
        eprintln!("VirtualAllocEx failed: {}", std::io::Error::last_os_error());
        CloseHandle(proc);
        return;
    }
    let delta = (base as usize).wrapping_sub(image_base as usize);
    println!("mapped at {base:?} delta={delta:#x}");

    let mut written: usize = 0;
    WriteProcessMemory(
        proc,
        base,
        bytes.as_ptr().cast(),
        size_of_image.min(bytes.len()),
        &mut written,
    );
    for &(va, _, raw, rawsz) in &sections {
        let dst = (base as usize).wrapping_add(va);
        WriteProcessMemory(
            proc,
            dst as _,
            bytes[raw..raw + rawsz.min(bytes.len() - raw)].as_ptr().cast(),
            rawsz,
            &mut written,
        );
    }

    // --- relocations ---
    if reloc_rva != 0 {
        let off = rva_to_off(reloc_rva);
        if let Some(mut o) = off {
            let end = o + reloc_size;
            while o + 8 <= end {
                let page = u32::from_le_bytes(bytes[o..o + 4].try_into().unwrap()) as usize;
                let blk_size = u16::from_le_bytes(bytes[o + 4..o + 6].try_into().unwrap()) as usize;
                let count = (blk_size - 8) / 2;
                for i in 0..count {
                    let entry = u16::from_le_bytes(bytes[o + 8 + i * 2..o + 10 + i * 2].try_into().unwrap());
                    let ty = entry >> 12;
                    let rel = (entry & 0xFFF) as usize;
                    if ty == 10 {
                        // DIR64
                        let addr = (base as usize).wrapping_add(page).wrapping_add(rel);
                        let mut val: u64 = 0;
                        let mut rd: usize = 0;
                        ReadProcessMemory(proc, addr as _, (&mut val as *mut u64).cast(), 8, &mut rd);
                        val = val.wrapping_add(delta as u64);
                        WriteProcessMemory(proc, addr as _, (&val as *const u64).cast(), 8, &mut written);
                    }
                }
                o += blk_size;
            }
        }
    }

    // --- imports (resolve via HOST — same boot => same module bases) ---
    if import_rva != 0 {
        let imp_base = rva_to_off(import_rva).unwrap_or(0);
        let mut o = imp_base;
        loop {
            if o + 20 > bytes.len() || o >= imp_base + import_size {
                break;
            }
            let name_rva = u32::from_le_bytes(bytes[o + 12..o + 16].try_into().unwrap()) as usize;
            let oft_rva = u32::from_le_bytes(bytes[o..o + 4].try_into().unwrap()) as usize;
            let ft_rva = u32::from_le_bytes(bytes[o + 16..o + 20].try_into().unwrap()) as usize;
            if name_rva == 0 && ft_rva == 0 {
                break;
            }
            let noff = rva_to_off(name_rva).unwrap_or(0);
            if noff >= bytes.len() {
                break;
            }
            let end = bytes[noff..].iter().position(|&b| b == 0).unwrap_or(0);
            if end == 0 {
                break;
            }
            let dll_name = String::from_utf8_lossy(&bytes[noff..noff + end]).to_string();
            let hmod = GetModuleHandleA(
                std::ffi::CString::new(dll_name.clone()).unwrap().as_ptr().cast(),
            );
            // walk thunks
            let mut k = 0usize;
            let src_rva = if oft_rva != 0 { oft_rva } else { ft_rva };
            let src_off = rva_to_off(src_rva).unwrap_or(0);
            loop {
                if src_off + k * 8 + 8 > bytes.len() {
                    break;
                }
                let val = u64::from_le_bytes(
                    bytes[src_off + k * 8..src_off + k * 8 + 8].try_into().unwrap(),
                );
                if val == 0 {
                    break;
                }
                let mut resolved: usize = 0;
                if val & 0x8000_0000_0000_0000 != 0 {
                    // ordinal import — rare for Rust
                    resolved = 0;
                } else {
                    let iname_rva = (val & 0x7FFF_FFFF) as usize;
                    let iname_off = rva_to_off(iname_rva).unwrap_or(0);
                    if iname_off + 4 > bytes.len() {
                        break;
                    }
                    let iend = bytes[iname_off..]
                        .iter()
                        .position(|&b| b == 0)
                        .unwrap_or(0);
                    if iend < 3 {
                        break;
                    }
                    let iname = String::from_utf8_lossy(&bytes[iname_off + 2..iname_off + iend])
                        .to_string();
                    if !hmod.is_null() {
                        resolved = GetProcAddress(
                                hmod,
                                std::ffi::CString::new(iname.as_str()).unwrap().as_ptr().cast(),
                            )
                            .map(|p| p as usize)
                            .unwrap_or(0);
                    }
                    if resolved == 0 {
                        println!("  !!! unresolved import {dll_name}!{iname}");
                    }
                }
                let dst_addr = (base as usize).wrapping_add(ft_rva).wrapping_add(k * 8);
                WriteProcessMemory(proc, dst_addr as _, (&resolved as *const usize).cast(), 8, &mut written);
                k += 1;
            }
            o += 20;
        }
    }

    // --- locate entry() (the real init — DllMain just spawns it) via the
    //     "dofus-plugin init start" string xref IN THE FILE ---
    let needle = b"dofus-plugin init start";
    let mut entry_rva = entry_rva; // fallback: the PE entry (DllMain)
    let file_to_rva = |f: usize| -> Option<usize> {
        for &(va, _, raw, rawsz) in &sections {
            if raw <= f && f < raw + rawsz {
                return Some(va + (f - raw));
            }
        }
        None
    };
    if let Some(pos) = bytes.windows(needle.len()).position(|w| w == needle) {
        if let Some(s_rva) = file_to_rva(pos) {
            // find LEA xref in .text: insn_rva + 7 + rel == s_rva
            let mut found = None;
            let mut i = 0usize;
            while i + 7 < bytes.len() {
                if bytes[i] == 0x48
                    && bytes[i + 1] == 0x8D
                    && (bytes[i + 2] == 0x05 || bytes[i + 2] == 0x0D)
                {
                    let rel = i32::from_le_bytes([bytes[i + 3], bytes[i + 4], bytes[i + 5], bytes[i + 6]]);
                    if let Some(insn_rva) = file_to_rva(i) {
                        if (insn_rva as i64) + 7 + rel as i64 == s_rva as i64 {
                            // walk back to the prologue
                            let mut j = i;
                            while j > 0 && i - j < 0x200 {
                                j -= 1;
                                if bytes[j] == 0x48
                                    && bytes[j + 1] == 0x8d
                                    && bytes[j + 2] == 0xac
                                    && bytes[j + 3] == 0x24
                                {
                                    found = Some(j);
                                    break;
                                }
                                if bytes[j] == 0x48
                                    && bytes[j + 1] == 0x89
                                    && bytes[j + 2] == 0x5c
                                    && bytes[j + 3] == 0x24
                                {
                                    found = Some(j);
                                    break;
                                }
                                if bytes[j] == 0xCC && bytes[j + 1] != 0xCC {
                                    found = Some(j + 1);
                                    break;
                                }
                            }
                            break;
                        }
                    }
                }
                i += 1;
            }
            if let Some(f) = found {
                if let Some(rva) = file_to_rva(f) {
                    entry_rva = rva;
                    println!("  entry() located at rva {rva:#x}");
                }
            } else {
                println!("  entry() not located by xref — falling back to DllMain");
            }
        }
    }

    // --- run it ---
    let run_addr = (base as usize).wrapping_add(entry_rva);
    println!("running at {run_addr:#x} ...");
    let t = CreateRemoteThread(
        proc,
        ptr::null(),
        0,
        Some(std::mem::transmute::<_, unsafe extern "system" fn(*mut c_void) -> u32>(run_addr)),
        ptr::null(),
        0,
        ptr::null_mut(),
    );
    if t.is_null() {
        eprintln!("CreateRemoteThread failed: {}", std::io::Error::last_os_error());
    } else {
        let wr = WaitForSingleObject(t, 8000);
        let mut exit: u32 = 0;
        GetExitCodeThread(t, &mut exit);
        println!("  wait result={wr} exit_code={exit}{}", if exit == 259 { " (STILL RUNNING)" } else { "" });
        CloseHandle(t);
    }
    CloseHandle(proc);
    println!("maprun done — try: dofus-host ping / readprices");
}

unsafe fn read_process(proc: *mut c_void, addr: usize, size: usize) -> Option<Vec<u8>> {
    let mut buf = vec![0u8; size];
    let mut read: usize = 0;
    if ReadProcessMemory(proc, addr as _, buf.as_mut_ptr().cast(), size, &mut read) == 0 || read == 0
    {
        eprintln!("ReadProcessMemory failed: {}", std::io::Error::last_os_error());
        return None;
    }
    buf.truncate(read);
    Some(buf)
}

unsafe fn dump_mem(pid: u32, addr: usize, size: usize) {
    let proc = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid);
    if proc.is_null() {
        eprintln!("OpenProcess failed: {}", std::io::Error::last_os_error());
        return;
    }
    match read_process(proc, addr, size) {
        Some(d) => {
            let hex: Vec<String> = d.iter().map(|b| format!("{b:02x}")).collect();
            println!("dump {addr:#x} ({size} bytes): {}", hex.join(" "));
        }
        None => {}
    }
    CloseHandle(proc);
}

unsafe fn wake_ghost(pid: u32) {
    // locate the ghost module (Toolhelp sees it even when PSAPI doesn't)
    let proc = OpenProcess(
        PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_VM_OPERATION
            | PROCESS_CREATE_THREAD,
        0,
        pid,
    );
    if proc.is_null() {
        eprintln!("OpenProcess failed: {}", std::io::Error::last_os_error());
        return;
    }
    let base = match find_remote_module(proc, "dofus_plugin.dll") {
        Some(b) => b,
        None => {
            eprintln!("ghost module not found");
            CloseHandle(proc);
            return;
        }
    };
    println!("ghost base {base:#x}");
    // image size from the mapped PE headers
    let dos = match read_process(proc, base, 0x40) {
        Some(d) => d,
        None => {
            CloseHandle(proc);
            return;
        }
    };
    let e_lfanew = u32::from_le_bytes([dos[0x3C], dos[0x3D], dos[0x3E], dos[0x3F]]) as usize;
    let pe = match read_process(proc, base + e_lfanew, 0x80) {
        Some(p) => p,
        None => {
            CloseHandle(proc);
            return;
        }
    };
    let opt = &pe[24..];
    let size_of_image = u32::from_le_bytes([opt[56], opt[57], opt[58], opt[59]]) as usize;
    println!("size_of_image {size_of_image:#x}");

    let srv = find_fn_by_string(proc, base, size_of_image, "server listening on 127.0.0.1");
    // Re-running init() re-initializes EVERYTHING (VEH, Api, pump, server) —
    // the safest single wake-up point. The ghost's pump hook was removed on
    // eject, so pump::install will re-hook cleanly.
    let init = find_fn_by_string(proc, base, size_of_image, "dofus-plugin init start");
    let _ = srv; // init() covers the server too

    if let Some(f) = init {
        println!("calling init() at {f:#x} ...");
        let t = CreateRemoteThread(
            proc,
            ptr::null(),
            0,
            Some(std::mem::transmute::<_, unsafe extern "system" fn(*mut c_void) -> u32>(f as usize)),
            ptr::null(),
            0,
            ptr::null_mut(),
        );
        if t.is_null() {
            eprintln!("CreateRemoteThread failed: {}", std::io::Error::last_os_error());
        } else {
            let wr = WaitForSingleObject(t, 6000);
            let mut exit: u32 = 0;
            GetExitCodeThread(t, &mut exit);
            println!(
                "  wait result={wr} exit_code={exit}{}",
                if exit == 259 { " (STILL RUNNING)" } else { "" }
            );
            CloseHandle(t);
        }
    }
    CloseHandle(proc);
    println!("wake_ghost done — try: dofus-host ping / readprices");
}

/// Find the thread whose START address is kernel32!FreeLibrary (the eject's
/// remote thread) and print its CURRENT rip — reveals where a hung DllMain
/// detach is stuck. Uses NtQueryInformationThread(9) for start addresses
/// (Toolhelp does not expose them).
unsafe fn whos_stuck(pid: u32) {
    let ntdll = GetModuleHandleA(b"ntdll.dll\0".as_ptr());
    let nt_qit = GetProcAddress(ntdll, b"NtQueryInformationThread\0".as_ptr());
    let kernel32 = GetModuleHandleA(b"kernel32.dll\0".as_ptr());
    let freelib = GetProcAddress(kernel32, b"FreeLibrary\0".as_ptr())
        .map(|p| p as usize)
        .unwrap_or(0);
    let loadlib = GetProcAddress(kernel32, b"LoadLibraryA\0".as_ptr())
        .map(|p| p as usize)
        .unwrap_or(0);
    println!("FreeLibrary={freelib:#x} LoadLibraryA={loadlib:#x}");

    let snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
    if snap == INVALID_HANDLE_VALUE {
        eprintln!("CreateToolhelp32Snapshot failed");
        return;
    }
    let mut entry: THREADENTRY32 = std::mem::zeroed();
    entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
    let mut shown = 0;
    if Thread32First(snap, &mut entry) != 0 {
        loop {
            if entry.th32OwnerProcessID == pid {
                let h = OpenThread(
                    THREAD_GET_CONTEXT | THREAD_SUSPEND_RESUME | THREAD_QUERY_INFORMATION,
                    0,
                    entry.th32ThreadID,
                );
                if !h.is_null() {
                    let mut start: usize = 0;
                    let mut len: u32 = 0;
                    if let Some(f) = nt_qit {
                        type NtQIT = unsafe extern "system" fn(
                            *mut c_void,
                            u32,
                            *mut c_void,
                            u32,
                            *mut u32,
                        ) -> i32;
                        let f: NtQIT = std::mem::transmute(f);
                        f(h, 9, (&mut start as *mut usize).cast(), 8, &mut len);
                    }
                    let interesting = start == freelib || start == loadlib;
                    if interesting || shown < 3 {
                        let mut ctx: CONTEXT = std::mem::zeroed();
                        ctx.ContextFlags = 0x0010_000F;
                        let mut rip = 0usize;
                        if SuspendThread(h) != u32::MAX && GetThreadContext(h, &mut ctx) != 0 {
                            rip = ctx.Rip as usize;
                        }
                        ResumeThread(h);
                        println!(
                            "tid={:>5} start={:#x} rip={:#x}{}",
                            entry.th32ThreadID,
                            start,
                            rip,
                            if interesting { "  <== FreeLibrary/LoadLibrary thread" } else { "" }
                        );
                        shown += 1;
                    }
                    CloseHandle(h);
                }
            }
            if Thread32Next(snap, &mut entry) == 0 {
                break;
            }
        }
    }
    CloseHandle(snap);
}

/// Dump every thread of a process with its CURRENT instruction pointer (Rip)
/// — captures where a thread is blocked (e.g., inside a hung DllMain detach).
unsafe fn dump_threads(pid: u32, start_filter: Option<usize>) {
    let ntdll = GetModuleHandleA(b"ntdll.dll\0".as_ptr());
    let nt_qit = GetProcAddress(ntdll, b"NtQueryInformationThread\0".as_ptr());
    let snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
    if snap == INVALID_HANDLE_VALUE {
        eprintln!("CreateToolhelp32Snapshot failed");
        return;
    }
    let mut entry: THREADENTRY32 = std::mem::zeroed();
    entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
    let mut count = 0;
    if Thread32First(snap, &mut entry) != 0 {
        loop {
            if entry.th32OwnerProcessID == pid {
                let h = OpenThread(THREAD_GET_CONTEXT | THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if h.is_null() {
                    continue;
                }
                let mut start: usize = 0;
                if let Some(f) = nt_qit {
                    type NtQIT = unsafe extern "system" fn(*mut c_void, u32, *mut c_void, u32, *mut u32) -> i32;
                    let f: NtQIT = std::mem::transmute(f);
                    let mut len: u32 = 0;
                    f(h, 9, (&mut start as *mut usize).cast(), 8, &mut len);
                }
                let mut ctx: CONTEXT = std::mem::zeroed();
                ctx.ContextFlags = 0x0010_000F; // CONTEXT_FULL (amd64)
                if start_filter.map(|f| start != f).unwrap_or(false) {
                    CloseHandle(h);
                } else if SuspendThread(h) == u32::MAX || GetThreadContext(h, &mut ctx) == 0 {
                    ResumeThread(h);
                    CloseHandle(h);
                } else {
                    println!(
                        "tid={:>5} start={:#x} rip={:#x}",
                        entry.th32ThreadID, start, ctx.Rip
                    );
                    count += 1;
                    ResumeThread(h);
                    CloseHandle(h);
                }
            }
            if Thread32Next(snap, &mut entry) == 0 {
                break;
            }
        }
    } else {
        eprintln!("Thread32First failed: {}", std::io::Error::last_os_error());
    }
    CloseHandle(snap);
    println!("({count} threads captured)");
}

/// Dump module names of a process via TOOLHELP (Module32FirstW) — a different
/// API than EnumProcessModulesEx; catches modules one API hides.
unsafe fn dump_modules(pid: u32) {
    let snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
    if snap == INVALID_HANDLE_VALUE {
        eprintln!("CreateToolhelp32Snapshot failed");
        return;
    }
    let mut entry: MODULEENTRY32W = std::mem::zeroed();
    entry.dwSize = std::mem::size_of::<MODULEENTRY32W>() as u32;
    if Module32FirstW(snap, &mut entry) != 0 {
        loop {
            let len = entry
                .szModule
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szModule.len());
            let name = String::from_utf16_lossy(&entry.szModule[..len]);
            println!("{:#018x} {name}", entry.modBaseAddr as usize);
            if Module32NextW(snap, &mut entry) == 0 {
                break;
            }
        }
    }
    CloseHandle(snap);
}

/// Find the base address of a loaded module by name in the target process.
/// Uses TOOLHELP (Module32FirstW) — PSAPI's EnumProcessModulesEx can MISS
/// modules (observed: the ghost plugin instance was invisible to PSAPI but
/// present in the loader list).
unsafe fn find_remote_module(proc: *mut c_void, name: &str) -> Option<usize> {
    let _ = proc;
    let pid = unsafe { GetProcessId(proc) };
    let snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
    if snap == INVALID_HANDLE_VALUE {
        return None;
    }
    let mut entry: MODULEENTRY32W = std::mem::zeroed();
    entry.dwSize = std::mem::size_of::<MODULEENTRY32W>() as u32;
    let mut found = None;
    if Module32FirstW(snap, &mut entry) != 0 {
        loop {
            let len = entry
                .szModule
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szModule.len());
            let mname = String::from_utf16_lossy(&entry.szModule[..len]);
            if mname.eq_ignore_ascii_case(name) || mname.starts_with("dofus_plugin") {
                found = Some(entry.modBaseAddr as usize);
                break;
            }
            if Module32NextW(snap, &mut entry) == 0 {
                break;
            }
        }
    }
    CloseHandle(snap);
    found
}

/// Unload the plugin from the running game via remote FreeLibrary. The DLL's
/// DllMain (PROCESS_DETACH) removes the pump hook + stops the server BEFORE
/// the module unmaps — the game stays up for the next inject.
#[allow(dead_code)]
unsafe fn eject_into(pid: u32) -> Result<(), String> {
    let proc = OpenProcess(
        PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_CREATE_THREAD
            | PROCESS_VM_OPERATION | PROCESS_VM_WRITE,
        0,
        pid,
    );
    if proc.is_null() {
        return Err(format!("OpenProcess({pid}) failed: {}", std::io::Error::last_os_error()));
    }
    let base = find_remote_module(proc, "dofus_plugin.dll")
        .ok_or("dofus_plugin.dll not loaded in the process")?;
    let kernel32 = GetModuleHandleA(b"kernel32.dll\0".as_ptr());
    let freelib = GetProcAddress(kernel32, b"FreeLibrary\0".as_ptr())
        .ok_or("FreeLibrary not found in kernel32")?;
    let thread = CreateRemoteThread(
        proc,
        ptr::null(),
        0,
        Some(std::mem::transmute::<_, unsafe extern "system" fn(*mut c_void) -> u32>(freelib)),
        base as *mut c_void,
        0,
        ptr::null_mut(),
    );
    if thread.is_null() {
        CloseHandle(proc);
        return Err("CreateRemoteThread (FreeLibrary) failed".into());
    }
    WaitForSingleObject(thread, 10_000);
    CloseHandle(thread);
    CloseHandle(proc);
    // The server thread must exit before the module unload completes: poll the
    // port until it refuses connections (or timeout).
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if TcpStream::connect(("127.0.0.1", 47777)).is_err() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err("server still responding after eject (thread did not exit)".into())
}

// ---- client --------------------------------------------------------------------

fn rpc(cmd: Value) -> Value {
    let mut s = TcpStream::connect(("127.0.0.1", PORT)).unwrap_or_else(|e| {
        eprintln!("connect 127.0.0.1:{PORT} failed: {e} (is Dofus running with the plugin injected?)");
        std::process::exit(1);
    });
    let mut line = serde_json::to_string(&cmd).unwrap();
    line.push('\n');
    s.write_all(line.as_bytes()).unwrap();
    let mut reader = BufReader::new(s);
    let mut resp = String::new();
    reader.read_line(&mut resp).ok();
    serde_json::from_str(&resp).unwrap_or_else(|_| json!({ "ok": false, "error": "bad response" }))
}

fn wait_ready(seconds: u64) {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], PORT));
    for _ in 0..seconds {
        match TcpStream::connect_timeout(&addr, Duration::from_millis(500)) {
            Ok(mut s) => {
                s.write_all(b"{\"cmd\":\"ping\"}\n").ok();
                let mut r = String::new();
                BufReader::new(s).read_line(&mut r).ok();
                if let Ok(v) = serde_json::from_str::<Value>(&r) {
                    if v.get("ok").and_then(|o| o.as_bool()).unwrap_or(false) {
                        println!("plugin ready: {v}");
                        return;
                    }
                }
            }
            Err(_) => {}
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    eprintln!("plugin did not become ready within {seconds}s — check %TEMP%\\dofus_plugin.log");
    std::process::exit(1);
}

fn print_json(v: Value) {
    println!("{}", serde_json::to_string_pretty(&v).unwrap());
}
