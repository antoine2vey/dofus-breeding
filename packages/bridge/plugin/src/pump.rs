//! Main-thread action pump — the native equivalent of the agent's "pump" mode.
//!
//! We hook `Cysharp.Threading.Tasks.Internal.PlayerLoopRunner.Run()` (called every
//! frame on Unity's main thread) with MinHook and drain a queue of pending actions
//! inside the detour. Actions therefore always run on the main thread, exactly like
//! the Frida agent's `Interceptor.attach(..., { onEnter })` pump (API.md §3a).

use std::ffi::c_void;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};

use crate::il2cpp::{Api, MethodInfo};
use crate::resolve;

const PUMP_CLASS: &str = "Cysharp.Threading.Tasks.Internal.PlayerLoopRunner";
const PUMP_METHOD: &str = "Run";
const JOB_TIMEOUT: Duration = Duration::from_secs(8);

pub struct PumpJob {
    pub f: Box<dyn FnOnce() -> Result<Value, String> + Send>,
    pub tx: Sender<Value>,
}

static QUEUE: Mutex<Vec<PumpJob>> = Mutex::new(Vec::new());
static mut ORIG_RUN: usize = 0;
static HOOK_TARGET: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
/// Non-zero while ANY thread is executing inside the detour. Eject waits for
/// it to return to 0 after the unhook — a thread still inside the detour when
/// the DLL unmaps = crash (the game died silently ~20 s after eject, twice).
static IN_DETOUR: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);

pub fn is_installed() -> bool {
    unsafe { ORIG_RUN != 0 }
}

/// Resolve PlayerLoopRunner.Run and detour it. Idempotent.
pub fn install(api: &Api) -> Result<(), String> {
    if is_installed() {
        return Ok(());
    }
    let klass =
        resolve::find_class(api, PUMP_CLASS).ok_or_else(|| format!("{PUMP_CLASS} not found"))?;
    // Initialize the class (cctor) before resolving methods — required for
    // static methods / safe invocation (same recipe as muci's fps.rs).
    if let Some(ci) = api.runtime_class_init {
        unsafe { ci(klass) };
    }
    let method: *mut MethodInfo = resolve::method_by_name(api, klass, PUMP_METHOD, 0)
        .ok_or_else(|| format!("{PUMP_CLASS}.{PUMP_METHOD}() not found"))?;
    let (off, target) = resolve::method_pointer(api, method)
        .ok_or_else(|| format!("{PUMP_CLASS}.{PUMP_METHOD} has no code pointer"))?;

    // CRITICAL: Run may be an instance method (`void Run(this)`), in which case
    // RCX carries `this` and MUST be forwarded to the original — calling it with
    // a clobbered RCX crashes the game on the first frame (Frida's trampoline
    // preserves registers, MinHook's does not).
    let is_instance = match api.method_is_instance {
        Some(f) => (unsafe { f(method) }) != 0,
        None => false,
    };
    let detour = if is_instance {
        pump_detour_instance as extern "C" fn(*mut c_void) as usize
    } else {
        pump_detour as extern "C" fn() as usize
    };
    crate::log(&format!(
        "pump: {PUMP_CLASS}.{PUMP_METHOD} is_instance={is_instance}, methodPointer at MethodInfo+{off:#x} = {target:#x}"
    ));

    // MinHook: detour the method, keep the trampoline to the original.
    let orig = unsafe { minhook::MinHook::create_hook(target as *mut c_void, detour as *mut c_void) }
        .map_err(|e| format!("minhook create_hook failed: {e:?}"))?;
    unsafe { ORIG_RUN = orig as usize };
    HOOK_TARGET.store(target, std::sync::atomic::Ordering::SeqCst);
    unsafe {
        minhook::MinHook::enable_all_hooks()
            .map_err(|e| format!("minhook enable_all_hooks failed: {e:?}"))?;
    }
    Ok(())
}

/// Remove the detour and restore the original prologue. MUST run before the
/// module unloads (eject): the detour code lives in this DLL.
pub fn uninstall() {
    let target = HOOK_TARGET.load(std::sync::atomic::Ordering::SeqCst);
    if target != 0 {
        unsafe {
            let _ = minhook::MinHook::disable_hook(target as *mut c_void);
            let _ = minhook::MinHook::remove_hook(target as *mut c_void);
            ORIG_RUN = 0;
            HOOK_TARGET.store(0, std::sync::atomic::Ordering::SeqCst);
        }
        crate::log("pump: hook removed (unload-safe)");
        // A thread may still be INSIDE the detour (mid-frame). Wait — bounded —
        // until the last one leaves, otherwise FreeLibrary unmaps the detour
        // code under it and the game dies silently seconds later.
        for _ in 0..200 {
            if IN_DETOUR.load(std::sync::atomic::Ordering::SeqCst) == 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let left = IN_DETOUR.load(std::sync::atomic::Ordering::SeqCst);
        if left != 0 {
            crate::log(&format!("pump: WARNING {left} thread(s) still in detour at eject"));
        } else {
            crate::log("pump: detour quiesced");
        }
    }
}

/// Queue a job to run on the Unity main thread and wait (bounded) for its result.
pub fn enqueue(f: Box<dyn FnOnce() -> Result<Value, String> + Send>) -> Result<Value, String> {
    if !is_installed() {
        return Err("pump not installed".into());
    }
    let (tx, rx): (Sender<Value>, Receiver<Value>) = channel();
    QUEUE.lock().unwrap().push(PumpJob { f, tx });
    rx.recv_timeout(JOB_TIMEOUT)
        .map_err(|e| format!("pump timeout ({e})"))
}

/// Runs on the Unity main thread, every frame — static variant (`void Run()`).
extern "C" fn pump_detour() {
    IN_DETOUR.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    drain_pump();
    if unsafe { ORIG_RUN } != 0 {
        let orig: extern "C" fn() = unsafe { std::mem::transmute(ORIG_RUN) };
        orig();
    }
    IN_DETOUR.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
}

/// Runs on the Unity main thread, every frame — instance variant
/// (`void Run(PlayerLoopRunner* this)`): RCX carries `this`, forward it.
extern "C" fn pump_detour_instance(this: *mut c_void) {
    IN_DETOUR.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    drain_pump();
    if unsafe { ORIG_RUN } != 0 {
        let orig: unsafe extern "C" fn(*mut c_void) = unsafe { std::mem::transmute(ORIG_RUN) };
        unsafe { orig(this) };
    }
    IN_DETOUR.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
}

/// Drain the queued jobs (shared by both detour variants). Never holds the
/// queue lock while calling the original.
fn drain_pump() {
    let jobs = std::mem::take(&mut *QUEUE.lock().unwrap());
    for job in jobs {
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (job.f)()))
            .unwrap_or_else(|_| Err("plugin panic inside pump job".into()));
        let v = res.unwrap_or_else(|e| json!({ "ok": false, "error": e }));
        let _ = job.tx.send(v);
    }
}
