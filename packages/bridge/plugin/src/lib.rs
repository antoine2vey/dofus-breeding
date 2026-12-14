//! dofus-plugin — a native Rust replacement for the Frida agent.
//!
//! Injected into Dofus.exe (same privilege level as Frida attach). Resolves the
//! IL2CPP C API from GameAssembly.dll, hooks PlayerLoopRunner.Run() (the "pump")
//! for main-thread invokes, and serves a TCP JSON-RPC interface on
//! 127.0.0.1:47777 so ANY external script can read game state and call game
//! methods — no JS, no frida-core, no bridge.

mod bagselect;
mod hdv;
mod hdvact;
mod hdvcmds;
mod objdump;
mod il2cpp;
mod pump;
mod resolve;
mod server;
mod veh;

use std::ffi::c_void;
use std::sync::OnceLock;

use windows_sys::Win32::System::Threading::CreateThread;

static API: OnceLock<il2cpp::Api> = OnceLock::new();

/// The resolved IL2CPP API (set once at init).
pub fn api() -> Option<&'static il2cpp::Api> {
    API.get()
}

/// Run `f` with the current thread attached to the il2cpp domain, then detach.
/// REQUIRED before calling any il2cpp API from a foreign thread (the bridge's
/// `Il2Cpp.perform` does the same). The Unity main thread is already attached.
pub fn with_il2cpp<T>(f: impl FnOnce() -> T) -> T {
    let attached = API.get().and_then(|api| {
        let domain = api.domain_get.map(|d| unsafe { d() }).unwrap_or(std::ptr::null_mut());
        if domain.is_null() {
            return None;
        }
        match api.thread_attach {
            Some(ta) => Some(unsafe { ta(domain) }),
            None => None,
        }
    });
    let r = f();
    if let (Some(td), Some(t)) = (API.get().and_then(|a| a.thread_detach), attached) {
        unsafe { td(t) };
    }
    r
}

/// Append a line to %TEMP%\dofus_plugin.log (the game has no console).
pub fn log(msg: &str) {
    use std::io::Write;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let path = std::env::temp_dir().join("dofus_plugin.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[{ts}] {msg}");
    }
}

unsafe extern "system" fn entry(_: *mut c_void) -> u32 {
    // Let the loader finish before touching the game's runtime.
    std::thread::sleep(std::time::Duration::from_millis(250));
    let _ = std::panic::catch_unwind(init);
    0
}

fn init() {
    log("dofus-plugin init start");
    if veh::install() {
        log("VEH installed (crash faults will be logged)");
    }
    match il2cpp::Api::load() {
        Ok(api) => {
            let n = api.resolved_count();
            log(&format!("il2cpp API: {n} exports resolved (module {:#x}+{:#x})", api.base, api.size));
            let _ = API.set(api);
        }
        Err(e) => {
            log(&format!("il2cpp API load failed: {e}"));
            return;
        }
    }
    let api = match API.get() {
        Some(a) => a,
        None => return,
    };
    // Safety toggle for bisecting: DOFUS_PLUGIN_NO_PUMP=1 (env, at game launch)
    // OR a file %TEMP%\dofus_plugin_nopump (can be created between runs, no env
    // change needed) skips the PlayerLoop hook. Reads still work; actions will
    // report "pump not installed".
    let no_pump = std::env::var("DOFUS_PLUGIN_NO_PUMP").map(|v| v == "1").unwrap_or(false)
        || std::path::Path::new(&std::env::temp_dir().join("dofus_plugin_nopump")).exists();
    if no_pump {
        log("pump SKIPPED (DOFUS_PLUGIN_NO_PUMP=1)");
    } else {
        with_il2cpp(|| match pump::install(api) {
            Ok(()) => log("pump installed (PlayerLoopRunner.Run hooked)"),
            Err(e) => log(&format!("pump install failed: {e}")),
        });
    }
    server::start();
    log("dofus-plugin ready");
}

/// DllMain — minimal: spawn the worker thread, return immediately.
#[no_mangle]
pub unsafe extern "system" fn DllMain(
    _module: *mut c_void,
    call_reason: u32,
    _reserved: *mut c_void,
) -> i32 {
    if call_reason == 1 {
        // DLL_PROCESS_ATTACH
        // Stop the loader from calling DllMain on every thread attach/detach
        // (the game spawns many worker threads) — muci does the same.
        use windows_sys::Win32::System::LibraryLoader::DisableThreadLibraryCalls;
        let _ = DisableThreadLibraryCalls(_module as _);
        let _ = CreateThread(
            std::ptr::null(),
            0,
            Some(entry),
            std::ptr::null(),
            0,
            std::ptr::null_mut(),
        );
    } else if call_reason == 0 {
        // DLL_PROCESS_DETACH — the host ejected us (FreeLibrary): make the
        // game safe BEFORE the module unmaps. Order matters: the pump detour
        // runs on the main thread every frame and lives in this DLL, so it
        // MUST be removed first; then stop the server (accept + connections).
        pump::uninstall();
        server::shutdown();
        crate::log("dofus-plugin detached cleanly (eject)");
    } else if call_reason == 2 {
        // DLL_THREAD_DETACH — nothing to do.
    }
    1
}

/// "Sleep" instead of unload: unhook + stop the server but NEVER call back out
/// of DllMain. The host does NOT FreeLibrary for this — it just closes the
/// connection; the module stays mapped (Vanguard kills the process when a
/// hooking module is unloaded — live-proven twice). A fresh build re-injects
/// under a NEW FILENAME so the loader treats it as a new module.
pub fn sleep_mode() {
    pump::uninstall();
    server::shutdown();
    crate::log("dofus-plugin asleep (no free) — safe to inject a fresh copy");
}
