//! TCP JSON-RPC server (127.0.0.1:47777) — the "outside" interface.
//! Line-delimited JSON: one request per line, one response per line.
//! Scriptable from anything that speaks TCP (Python, curl, PowerShell, Rust...).

use std::ffi::c_void;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};

fn jstr(cmd: &Value, key: &str) -> String {
    cmd.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

use crate::bagselect;
use crate::hdv;
use crate::hdvact;
use crate::hdvcmds;
use crate::objdump;
use crate::il2cpp::Api;
use crate::{pump, resolve};

pub const PORT: u16 = 47777;

/// Set by `shutdown()` (DLL_PROCESS_DETACH path) so connection threads exit
/// BEFORE the module unloads — a thread still executing DLL code after unmap
/// would crash the game.
static STOP: AtomicBool = AtomicBool::new(false);
static LISTENER: OnceLock<Mutex<Option<TcpListener>>> = OnceLock::new();
/// The accept thread signals its exit on this channel; shutdown() waits on it
/// with a BOUNDED timeout so a stuck thread can never hang DllMain (detach)
/// and, with it, the process-wide loader lock (which would block EVERY later
/// LoadLibrary — the ghost-module incident).
static ACCEPT_EXIT: OnceLock<Mutex<Option<Receiver<()>>>> = OnceLock::new();

/// Bind 127.0.0.1:PORT with SO_REUSEADDR — a sleeping sibling module's listener
/// socket may sit in TIME_WAIT after its shutdown; without the flag the fresh
/// module's bind fails with 10048 and the port stays dead.
fn bind_listener() -> std::io::Result<TcpListener> {
    use windows_sys::Win32::Networking::WinSock::{
        bind as ws_bind, closesocket, listen as ws_listen, setsockopt, socket, AF_INET, IN_ADDR,
        IN_ADDR_0, INVALID_SOCKET, SOCKADDR, SOCKADDR_IN, SOCK_STREAM, SOL_SOCKET, SOCKET_ERROR,
        SO_REUSEADDR,
    };
    unsafe {
        let sock = socket(AF_INET as i32, SOCK_STREAM, 0);
        if sock == INVALID_SOCKET {
            return Err(std::io::Error::last_os_error());
        }
        let one: i32 = 1;
        setsockopt(
            sock,
            SOL_SOCKET,
            SO_REUSEADDR,
            (&one as *const i32).cast(),
            4,
        );
        let addr = SOCKADDR_IN {
            sin_family: AF_INET as u16,
            sin_port: PORT.to_be(),
            sin_addr: IN_ADDR {
                S_un: IN_ADDR_0 { S_addr: 0x0100_007F }, // 127.0.0.1 (network order)
            },
            sin_zero: [0; 8],
        };
        if ws_bind(
            sock,
            (&addr as *const SOCKADDR_IN).cast::<SOCKADDR>(),
            std::mem::size_of::<SOCKADDR_IN>() as i32,
        ) == SOCKET_ERROR
        {
            let e = std::io::Error::last_os_error();
            closesocket(sock);
            return Err(e);
        }
        if ws_listen(sock, 16) == SOCKET_ERROR {
            let e = std::io::Error::last_os_error();
            closesocket(sock);
            return Err(e);
        }
        let listener: std::net::TcpListener =
            std::os::windows::io::FromRawSocket::from_raw_socket(sock as _);
        Ok(listener)
    }
}

pub fn start() {
    let (tx, rx): (Sender<()>, Receiver<()>) = std::sync::mpsc::channel();
    let _ = ACCEPT_EXIT.set(Mutex::new(Some(rx)));
    let _ = std::thread::spawn(move || {
        let listener = bind_listener();
        let listener = match listener {
            Ok(l) => l,
            Err(e) => {
                crate::log(&format!("server: bind 127.0.0.1:{PORT} failed: {e}"));
                return;
            }
        };
        let accept = match listener.try_clone() {
            Ok(a) => a,
            Err(e) => {
                crate::log(&format!("server: try_clone failed: {e}"));
                return;
            }
        };
        // Store the ORIGINAL listener: shutdown() drops it, which refuses new
        // connections; the non-blocking poll loop below exits the accept thread
        // promptly on the STOP flag.
        let _ = LISTENER.set(Mutex::new(Some(listener)));
        crate::log(&format!("server listening on 127.0.0.1:{PORT}"));
        loop {
            if STOP.load(Ordering::SeqCst) {
                crate::log("server: stop flag set, accept loop exiting");
                let _ = tx.send(());
                return;
            }
            match accept.accept() {
                Ok((s, _)) => {
                    std::thread::spawn(move || handle(s));
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => {
                    let _ = tx.send(());
                    return; // listener closed by shutdown()
                }
            }
        }
    });
}

/// Signal all server threads to stop, close the listener, and wait (BOUNDED)
/// for the accept thread to exit. Called from DLL_PROCESS_DETACH. The bounded
/// wait guarantees DllMain can never hang the loader lock on a stuck thread.
pub fn shutdown() {
    STOP.store(true, Ordering::SeqCst);
    if let Some(m) = LISTENER.get() {
        if let Ok(mut guard) = m.lock() {
            *guard = None; // dropping the listener refuses new connections
        }
    }
    if let Some(m) = ACCEPT_EXIT.get() {
        if let Ok(mut guard) = m.lock() {
            if let Some(rx) = guard.take() {
                let _ = rx.recv_timeout(Duration::from_millis(500));
            }
        }
    }
}

fn handle(mut stream: TcpStream) {
    let reader = match stream.try_clone() {
        Ok(r) => r,
        Err(_) => return,
    };
    let mut reader = BufReader::new(reader);
    let mut line = String::new();
    loop {
        if STOP.load(Ordering::SeqCst) {
            return; // eject in progress — do not run more DLL code
        }
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => return,
            Ok(_) => {}
            Err(_) => return,
        }
        let resp = dispatch(&line);
        let mut out = serde_json::to_string(&resp).unwrap_or_else(|_| "{}".into());
        out.push('\n');
        if stream.write_all(out.as_bytes()).is_err() {
            return;
        }
    }
}

/// A panic inside a request must never take down the game — catch everything.
/// Also runs with the thread attached to the il2cpp domain (required).
fn dispatch(line: &str) -> Value {
    let cmd: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(_) => return json!({ "ok": false, "error": "bad json" }),
    };
    let result = std::panic::catch_unwind(|| crate::with_il2cpp(|| handle_cmd(&cmd)));
    match result {
        Ok(v) => v,
        Err(_) => json!({ "ok": false, "error": "plugin panic" }),
    }
}

fn handle_cmd(cmd: &Value) -> Value {
    let name = cmd.get("cmd").and_then(|c| c.as_str()).unwrap_or("");
    // Needs nothing of the game itself: each command inside it goes through here.
    if name == "batch" {
        return batch(cmd, handle_cmd);
    }
    let api: &Api = match crate::api() {
        Some(a) => a,
        None => return json!({ "ok": false, "error": "plugin not initialized" }),
    };
    match name {
        "ping" => json!({
            "ok": true,
            "plugin": "dofus-native",
            "version": env!("CARGO_PKG_VERSION"),
            "exports": api.resolved_count(),
            "pump": pump::is_installed(),
        }),
        "classinfo" => {
            let klass = cmd.get("klass").and_then(|k| k.as_str()).unwrap_or("");
            match resolve::find_class(api, klass) {
                Some(k) => {
                    let fields: Vec<String> = resolve::class_fields_deep(api, k)
                        .into_iter()
                        .filter_map(|f| resolve::field_name(api, f))
                        .collect();
                    let methods: Vec<String> = {
                        let mut out = Vec::new();
                        let mut kk = k;
                        for _ in 0..12 {
                            if kk.is_null() {
                                break;
                            }
                            if let Some(iter_fn) = api.class_get_methods {
                                let mut iter: *mut c_void = std::ptr::null_mut();
                                loop {
                                    let m = unsafe { iter_fn(kk, &mut iter) };
                                    if m.is_null() {
                                        break;
                                    }
                                    if let Some(f) = api.method_get_name {
                                        let p = unsafe { f(m) };
                                        if !p.is_null() {
                                            if let Ok(s) = unsafe { std::ffi::CStr::from_ptr(p) }.to_str() {
                                                out.push(s.to_string());
                                            }
                                        }
                                    }
                                }
                            }
                            kk = match api.class_get_parent {
                                Some(f) => unsafe { f(kk) },
                                None => break,
                            };
                        }
                        out
                    };
                    let inst_count = hdv::choose_instances(api, k).map(|v| v.len()).unwrap_or(0);
                    json!({
                        "ok": true,
                        "klass": klass,
                        "full_name": resolve::class_full_name(api, k),
                        "fields": fields,
                        "methods": methods,
                        "instances": inst_count,
                    })
                }
                None => json!({ "ok": false, "error": "class_not_found", "klass": klass }),
            }
        }
        "readprices" => hdv::read_prices(api),
        "readpriceslite" => hdv::read_prices_lite(api),
        "baginventory" => hdvcmds::baginventory(api, cmd),
        "mylistings" => hdvcmds::mylistings(api, cmd),
        "avgprices" => hdvcmds::avgprices(api, cmd),
        "accepttypes" => hdvcmds::accepttypes(api, cmd),
        "classsearch" => objdump::classsearch(api, cmd),
        "objdump" => objdump::objdump(api, cmd),
        "enumvalues" => objdump::enumvalues(api, cmd),
        "methodinfo" => objdump::methodinfo(api, cmd),
        "newobj" => objdump::newobj(api, cmd),
        "methodname" => objdump::methodname(api, cmd),
        "alloc" => objdump::alloc(cmd),
        "readmem" => objdump::readmem(cmd),
        // ---- actions (main-thread via pump) ----
        // Generic invoke on the sell instance: sellselect / bagselect /
        // stockselect / sellcommit / sellconfirm / modifycommit are all
        // `method(args...)` on AuctionHouseSell — the host passes the
        // configured method name + args.
        "sellinvoke" => {
            let klass = jstr(cmd, "klass");
            let method = jstr(cmd, "method");
            let argc = cmd.get("argc").and_then(|a| a.as_i64()).unwrap_or(0) as i32;
            let args: Vec<Value> = cmd
                .get("args")
                .and_then(|a| a.as_array())
                .cloned()
                .unwrap_or_default();
            hdvact::invoke_on_sell(api, &klass, &method, argc, args)
        }
        "sellsetprice" => hdvact::sell_set_price(api, cmd),
        "sellsetlot" => hdvact::sell_set_lot(api, cmd),
        // Select a BAG item in the sell panel by gid (end-to-end port of the
        // JS agent's bagselectinv): find wrapper, build ItemToSale, invoke
        // OnSelectItemFromInventory on the main thread.
        "bagselect" => bagselect::bagselect(api, cmd),
        // Sleep instead of unload: unhook + stop server, module STAYS mapped
        // (Vanguard kills the process when a hooking DLL is FreeLibrary'd).
        "sleep" => {
            crate::sleep_mode();
            json!({ "ok": true, "mode": "asleep", "note": "inject a fresh copy under a new filename" })
        }
        "instances" => {
            let klass = cmd.get("klass").and_then(|k| k.as_str()).unwrap_or("");
            match resolve::find_class(api, klass) {
                Some(k) => {
                    if let Some(ci) = api.runtime_class_init {
                        unsafe { ci(k) };
                    }
                    match hdv::choose_instances(api, k) {
                        Ok(insts) => json!({
                            "ok": true,
                            "klass": klass,
                            "count": insts.len(),
                            "first": insts.first().map(|p| format!("{:p}", p)),
                        }),
                        Err(e) => json!({ "ok": false, "error": e }),
                    }
                }
                None => json!({ "ok": false, "error": "class_not_found", "klass": klass }),
            }
        }
        "call" => {
            let klass = cmd.get("klass").and_then(|k| k.as_str()).unwrap_or("").to_string();
            let method = cmd.get("method").and_then(|m| m.as_str()).unwrap_or("").to_string();
            let argc = cmd.get("argc").and_then(|a| a.as_i64()).map(|v| v as i32).unwrap_or(-1);
            let args: Vec<Value> = cmd.get("args").and_then(|a| a.as_array()).cloned().unwrap_or_default();
            // optional "this": a specific instance (hex address) instead of the class's first live one
            let this = cmd.get("this").and_then(|t| t.as_str()).and_then(|t| usize::from_str_radix(t.trim_start_matches("0x"), 16).ok());
            // optional "sig": parameter class names, to pick one overload among same-arity ones
            let sig: Option<Vec<String>> = cmd.get("sig").and_then(|s| s.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect());
            call(api, klass, method, argc, args, this, sig)
        }
        _ => json!({ "ok": false, "error": format!("unknown cmd {name}") }),
    }
}

/// The most reads one batch may carry.
const BATCH_MAX: usize = 1000;

/// Run `cmds` in order, reads only: an action in a batch is refused, since the companion checks the
/// game between one action and the next.
fn batch(cmd: &Value, run: impl Fn(&Value) -> Value) -> Value {
    let Some(cmds) = cmd.get("cmds").and_then(|c| c.as_array()) else {
        return json!({ "ok": false, "error": "cmds required" });
    };
    if cmds.len() > BATCH_MAX {
        return json!({ "ok": false, "error": format!("at most {BATCH_MAX} commands in a batch") });
    }
    let results: Vec<Value> = cmds
        .iter()
        .map(|c| match c.get("cmd").and_then(|n| n.as_str()) {
            Some("objdump") | Some("readmem") => run(c),
            other => json!({ "ok": false, "error": format!("{} not allowed in a batch", other.unwrap_or("?")) }),
        })
        .collect();
    json!({ "ok": true, "results": results })
}

// ---- call: invoke a game method on the main thread ------------------------------

fn call(api: &Api, klass_name: String, method_name: String, argc: i32, args: Vec<Value>, this: Option<usize>, sig: Option<Vec<String>>) -> Value {
    // Resolution (metadata reads) is safe from any thread — do it here.
    // klass "@this": take the class from the instance (compiler-generated names like
    // <>c__DisplayClass64_0 are shared by several classes)
    let by_this = match (klass_name.as_str(), this, api.object_get_class) {
        ("@this", Some(t), Some(f)) if t != 0 => Some(unsafe { f(t as *const _) }),
        _ => None,
    };
    let klass = match by_this.or_else(|| resolve::find_class(api, &klass_name)) {
        Some(k) if !k.is_null() => k,
        _ => return json!({ "ok": false, "error": "class_not_found", "klass": klass_name }),
    };
    // Initialize the class (cctor) before resolving/invoking — required for
    // static methods (muci fps.rs recipe).
    if let Some(ci) = api.runtime_class_init {
        unsafe { ci(klass) };
    }
    let found = match &sig {
        Some(s) => objdump::method_by_sig(api, klass, &method_name, s).map(|m| m as *mut _),
        None => resolve::method_by_name(api, klass, &method_name, argc),
    };
    let method = match found {
        Some(m) => m,
        None => {
            return json!({ "ok": false, "error": format!("method {method_name}({argc}) not found") });
        }
    };
    let is_instance = match api.method_is_instance {
        Some(f) => (unsafe { f(method) }) != 0,
        None => false,
    };
    let obj: usize = if is_instance && this.is_some() {
        this.unwrap_or(0)
    } else if is_instance {
        match hdv::get_instance(api, &klass_name) {
            Some(i) => i as usize,
            None => return json!({ "ok": false, "error": "no_instance", "klass": klass_name }),
        }
    } else {
        0
    };

    let mut slots: Vec<Vec<u8>> = Vec::new();
    let mut cstrings: Vec<std::ffi::CString> = Vec::new();
    let mut params: Vec<usize> = Vec::new();
    let mut direct: Vec<Option<usize>> = Vec::new();
    for a in &args {
        if let Some(o) = a.get("obj").and_then(|v| v.as_str()) {
            // reference-type argument: runtime_invoke takes the object pointer itself
            match usize::from_str_radix(o.trim_start_matches("0x"), 16) {
                Ok(p) if p != 0 => { direct.push(Some(p)); slots.push(Vec::new()); continue; }
                _ => return json!({ "ok": false, "error": format!("bad obj arg {o}") }),
            }
        }
        if let Some(s) = a.as_str() {
            // System.String is a reference type: runtime_invoke takes the string object itself
            // (passing a pointer to a slot holding it crashed Dofus, 2026-12-15)
            let cs = std::ffi::CString::new(s).unwrap_or_default();
            let sptr = match api.string_new {
                Some(f) => unsafe { f(cs.as_ptr()) },
                None => return json!({ "ok": false, "error": "string_new export missing" }),
            };
            if sptr.is_null() {
                return json!({ "ok": false, "error": "string_new returned null" });
            }
            direct.push(Some(sptr as usize));
            slots.push(Vec::new());
            cstrings.push(cs);
            continue;
        }
        direct.push(None);
        if let Some(n) = a.as_i64() {
            slots.push(n.to_ne_bytes().to_vec());
        } else if let Some(b) = a.as_bool() {
            slots.push(vec![if b { 1 } else { 0 }]);
        } else if a.is_null() {
            slots.push(vec![0u8; 8]);
        } else {
            return json!({ "ok": false, "error": format!("unsupported arg {a}") });
        }
    }
    for (s, d) in slots.iter().zip(&direct) {
        params.push(d.unwrap_or(s.as_ptr() as usize));
    }
    let _ = &cstrings;

    let method = method as usize;
    // Run the invoke on the main thread via the pump. The Api lives in a
    // OnceLock ('static), so the closure re-resolves it — no lifetime tricks.
    let job = Box::new(move || -> Result<Value, String> {
        let api = crate::api().ok_or("plugin not initialized")?;
        let invoke = api.runtime_invoke.ok_or("runtime_invoke export missing")?;
        let mut exc: *mut crate::il2cpp::Il2CppException = std::ptr::null_mut();
        let params_ptr = if params.is_empty() {
            std::ptr::null_mut()
        } else {
            params.as_ptr() as *mut *mut c_void
        };
        let ret = unsafe { invoke(method as *const crate::il2cpp::MethodInfo, obj as *mut c_void, params_ptr, &mut exc) };
        if !exc.is_null() {
            return Err("game exception during invoke".into());
        }
        Ok(json!({
            "ok": true,
            "returned": if ret.is_null() { Value::Null } else { json!(format!("{:p}", ret)) },
        }))
    });
    match pump::enqueue(job) {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_runs_reads_in_order_and_refuses_actions() {
        let cmd = json!({ "cmd": "batch", "cmds": [
            { "cmd": "objdump", "addr": "0x1" },
            { "cmd": "call", "method": "OnDoubleClick" },
            { "cmd": "readmem", "addr": "0x2" }
        ]});
        let out = batch(&cmd, |c| json!({ "ok": true, "addr": c["addr"] }));
        assert_eq!(out["ok"], true);
        assert_eq!(out["results"][0]["addr"], "0x1");
        assert_eq!(out["results"][1]["ok"], false);
        assert_eq!(out["results"][2]["addr"], "0x2");
    }

    /// `batch` was written and tested but never routed: the client got "unknown cmd batch" (2026-12-22).
    #[test]
    fn a_batch_line_is_routed_and_answers_each_command() {
        let out = dispatch(r#"{"cmd":"batch","cmds":[{"cmd":"objdump","addr":"0x1"},{"cmd":"call"}]}"#);
        assert_eq!(out["ok"], true, "{out}");
        assert_eq!(out["results"].as_array().map(Vec::len), Some(2));
        assert_eq!(out["results"][0]["error"], "plugin not initialized");
        assert_eq!(out["results"][1]["error"], "call not allowed in a batch");
    }

    #[test]
    fn batch_is_bounded() {
        let cmds: Vec<Value> = (0..=BATCH_MAX).map(|_| json!({ "cmd": "readmem" })).collect();
        assert_eq!(batch(&json!({ "cmds": cmds }), |_| json!({}))["ok"], false);
        assert_eq!(batch(&json!({}), |_| json!({}))["ok"], false);
    }
}
