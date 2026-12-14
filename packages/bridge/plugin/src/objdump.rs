//! Generic read-only discovery: `classsearch` (class names by substring) and
//! `objdump` (live instances of a class, fields decoded recursively).
//! Every raw memory read goes through ReadProcessMemory, so a stale pointer
//! yields "<bad ...>" instead of an access violation in the game.
//! Generic classes are never field-iterated (can fault, see resolve.rs): only
//! the known List/Dictionary/HashSet/Entry fields are looked up by name.

use std::collections::HashSet;
use std::ffi::c_void;

use serde_json::{json, Map, Value};
use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
use windows_sys::Win32::System::Threading::GetCurrentProcess;

use crate::il2cpp::{Api, FieldInfo, Il2CppClass, Il2CppDomain, Il2CppImage};
use crate::{hdv, resolve};

fn rd(addr: usize, n: usize) -> Option<Vec<u8>> {
    if !resolve::plausible_ptr(addr as *const c_void) {
        return None;
    }
    let mut buf = vec![0u8; n];
    let mut got = 0usize;
    let ok = unsafe { ReadProcessMemory(GetCurrentProcess(), addr as _, buf.as_mut_ptr().cast(), n, &mut got) };
    if ok == 0 || got != n {
        return None;
    }
    Some(buf)
}

fn rd_usize(addr: usize) -> Option<usize> {
    rd(addr, 8).map(|b| usize::from_le_bytes(b.try_into().unwrap()))
}

fn is_generic(api: &Api, k: *const Il2CppClass) -> bool {
    resolve::class_name(api, k).map(|n| n.contains('`')).unwrap_or(true)
}

fn parent_name(api: &Api, k: *const Il2CppClass) -> String {
    match api.class_get_parent {
        Some(f) => {
            let p = unsafe { f(k) };
            if p.is_null() { String::new() } else { resolve::class_full_name(api, p) }
        }
        None => String::new(),
    }
}

/// Instance fields of a NON-generic class chain; stops at the first generic
/// ancestor. Generic classes get only their well-known field names.
fn fields_safe(api: &Api, klass: *const Il2CppClass) -> Vec<*mut FieldInfo> {
    if is_generic(api, klass) {
        return ["_items", "_size", "_entries", "_count", "_slots", "key", "value", "item1", "item2", "Item1", "Item2", "m_Callback", "m_EventTypeId", "m_target", "method"]
            .iter()
            .filter_map(|n| {
                let cn = std::ffi::CString::new(*n).ok()?;
                let f = unsafe { (api.class_get_field_from_name?)(klass as *mut _, cn.as_ptr()) };
                if f.is_null() || resolve::field_is_static(api, f) { None } else { Some(f) }
            })
            .collect();
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut k = klass;
    for _ in 0..12 {
        if k.is_null() || is_generic(api, k) {
            break;
        }
        let n = resolve::class_name(api, k).unwrap_or_default();
        if n == "Object" || n == "ValueType" || n == "MonoBehaviour" || n == "Behaviour" || n == "Component" {
            break;
        }
        if let Some(iter_fn) = api.class_get_fields {
            let mut iter: *mut c_void = std::ptr::null_mut();
            loop {
                let f = unsafe { iter_fn(k, &mut iter) };
                if f.is_null() {
                    break;
                }
                if resolve::field_is_static(api, f) {
                    continue;
                }
                if let Some(nm) = resolve::field_name(api, f) {
                    if seen.insert(nm) {
                        out.push(f);
                    }
                }
            }
        }
        k = match api.class_get_parent {
            Some(f) => unsafe { f(k) },
            None => break,
        };
    }
    out
}

struct Ctx<'a> {
    api: &'a Api,
    seen: HashSet<usize>,
    budget: usize,
    max_items: usize,
}

fn read_string(obj: usize) -> Value {
    let len = match rd(obj + 0x10, 4) {
        Some(b) => i32::from_le_bytes(b.try_into().unwrap()),
        None => return json!("<bad string>"),
    };
    if !(0..=4096).contains(&len) {
        return json!(format!("<string len {len}>"));
    }
    match rd(obj + 0x14, len as usize * 2) {
        Some(b) => {
            let u: Vec<u16> = b.chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
            json!(String::from_utf16_lossy(&u))
        }
        None => json!("<bad string>"),
    }
}

fn decode_vt(ctx: &mut Ctx, addr: usize, k: *const Il2CppClass, depth: u32) -> Value {
    let api = ctx.api;
    let name = resolve::class_full_name(api, k);
    let size = resolve::class_value_size(api, k).unwrap_or(0);
    let int = |n: usize, signed: bool| -> Value {
        match rd(addr, n) {
            Some(b) => {
                let mut v = [0u8; 8];
                v[..n].copy_from_slice(&b);
                let u = u64::from_le_bytes(v);
                if signed {
                    let sh = 64 - 8 * n as u32;
                    json!(((u << sh) as i64) >> sh)
                } else {
                    json!(u)
                }
            }
            None => json!("<bad>"),
        }
    };
    match name.as_str() {
        "System.Boolean" => return rd(addr, 1).map(|b| json!(b[0] != 0)).unwrap_or(json!("<bad>")),
        "System.Byte" | "System.Char" | "System.UInt16" | "System.UInt32" | "System.UInt64" => return int(size.clamp(1, 8), false),
        "System.SByte" | "System.Int16" | "System.Int32" | "System.Int64" | "System.IntPtr" => return int(size.clamp(1, 8), true),
        "System.Single" => return rd(addr, 4).map(|b| json!(f32::from_le_bytes(b.try_into().unwrap()))).unwrap_or(json!("<bad>")),
        "System.Double" => return rd(addr, 8).map(|b| json!(f64::from_le_bytes(b.try_into().unwrap()))).unwrap_or(json!("<bad>")),
        _ => {}
    }
    if parent_name(api, k) == "System.Enum" {
        return json!({ "$enum": name, "v": int(size.clamp(1, 8), true) });
    }
    if depth == 0 {
        return json!({ "$type": name, "$hex": rd(addr, size.min(32)).map(hex).unwrap_or_default() });
    }
    let mut m = Map::new();
    m.insert("$type".into(), json!(name));
    for f in fields_safe(api, k) {
        let fname = resolve::field_name(api, f).unwrap_or_default();
        let off = resolve::field_offset(api, f).unwrap_or(0).saturating_sub(0x10);
        let v = dump_field(ctx, addr + off, f, depth - 1);
        m.insert(fname, v);
    }
    Value::Object(m)
}

fn hex(b: Vec<u8>) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn dump_field(ctx: &mut Ctx, addr: usize, f: *mut FieldInfo, depth: u32) -> Value {
    let fk = match resolve::field_class(ctx.api, f) {
        Some(k) => k,
        None => return json!("<no type>"),
    };
    if resolve::class_is_valuetype(ctx.api, fk) {
        decode_vt(ctx, addr, fk, depth)
    } else {
        match rd_usize(addr) {
            Some(p) => dump_obj(ctx, p, depth),
            None => json!("<bad>"),
        }
    }
}

fn dump_obj(ctx: &mut Ctx, obj: usize, depth: u32) -> Value {
    if obj == 0 {
        return Value::Null;
    }
    let api = ctx.api;
    let klass = match rd_usize(obj) {
        Some(k) if rd(k, 8).is_some() => k as *const Il2CppClass,
        _ => return json!(format!("<bad {obj:#x}>")),
    };
    let cname = resolve::class_full_name(api, klass);
    if cname == "System.String" {
        return read_string(obj);
    }
    if !ctx.seen.insert(obj) {
        return json!({ "$ref": format!("{obj:#x}"), "$type": cname });
    }
    if depth == 0 || ctx.budget == 0 {
        return json!({ "$type": cname, "$addr": format!("{obj:#x}") });
    }
    ctx.budget -= 1;
    if cname.ends_with("[]") {
        let len = rd_usize(obj + 0x18).unwrap_or(0);
        let ek = match api.class_get_element_class {
            Some(f) => unsafe { f(klass) },
            None => std::ptr::null_mut(),
        };
        if ek.is_null() {
            return json!({ "$type": cname, "$len": len });
        }
        let vt = resolve::class_is_valuetype(api, ek);
        let stride = if vt { resolve::class_value_size(api, ek).unwrap_or(8).max(1) } else { 8 };
        let mut items = Vec::new();
        for i in 0..len.min(ctx.max_items) {
            let a = obj + 0x20 + i * stride;
            items.push(if vt {
                decode_vt(ctx, a, ek, depth - 1)
            } else {
                match rd_usize(a) {
                    Some(p) => dump_obj(ctx, p, depth - 1),
                    None => json!("<bad>"),
                }
            });
        }
        return json!({ "$type": cname, "$len": len, "items": items });
    }
    let mut m = Map::new();
    m.insert("$type".into(), json!(cname));
    m.insert("$addr".into(), json!(format!("{obj:#x}")));
    for f in fields_safe(api, klass) {
        let fname = resolve::field_name(api, f).unwrap_or_default();
        let off = match resolve::field_offset(api, f) {
            Some(o) => o,
            None => continue,
        };
        let v = dump_field(ctx, obj + off, f, depth - 1);
        m.insert(fname, v);
    }
    Value::Object(m)
}

/// classsearch {patterns:[..], limit} — case-insensitive substring match on
/// full class names across every loaded image.
pub fn classsearch(api: &Api, cmd: &Value) -> Value {
    let pats: Vec<String> = cmd
        .get("patterns")
        .and_then(|p| p.as_array())
        .map(|a| a.iter().filter_map(|s| s.as_str().map(|s| s.to_lowercase())).collect())
        .unwrap_or_default();
    let limit = cmd.get("limit").and_then(|l| l.as_u64()).unwrap_or(500) as usize;
    let mut out = Vec::new();
    let domain: *mut Il2CppDomain = match api.domain_get {
        Some(f) => unsafe { f() },
        None => return json!({ "ok": false, "error": "domain_get missing" }),
    };
    let (Some(gas), Some(gimg), Some(gcount), Some(gclass)) =
        (api.domain_get_assemblies, api.assembly_get_image, api.image_get_class_count, api.image_get_class)
    else {
        return json!({ "ok": false, "error": "image exports missing" });
    };
    let mut size = 0usize;
    let asms = unsafe { gas(domain, &mut size) };
    'outer: for i in 0..size {
        let image: *mut Il2CppImage = unsafe { gimg(*asms.add(i)) };
        if image.is_null() {
            continue;
        }
        for j in 0..unsafe { gcount(image) } {
            let k = unsafe { gclass(image, j) };
            if k.is_null() {
                continue;
            }
            let full = resolve::class_full_name(api, k);
            let low = full.to_lowercase();
            if pats.iter().any(|p| low.contains(p.as_str())) {
                out.push(full);
                if out.len() >= limit {
                    break 'outer;
                }
            }
        }
    }
    json!({ "ok": true, "count": out.len(), "classes": out })
}

/// objdump {klass | addr, depth=3, maxInstances=5, maxItems=50, budget=3000}
/// — live instances (GC heap walk) or one object, fields decoded recursively.
pub fn objdump(api: &Api, cmd: &Value) -> Value {
    let geti = |k: &str, d: u64| cmd.get(k).and_then(|v| v.as_u64()).unwrap_or(d);
    let depth = geti("depth", 3) as u32;
    let mut ctx = Ctx {
        api,
        seen: HashSet::new(),
        budget: geti("budget", 3000) as usize,
        max_items: geti("maxItems", 50) as usize,
    };
    if let Some(a) = cmd.get("addr").and_then(|a| a.as_str()) {
        let p = usize::from_str_radix(a.trim_start_matches("0x"), 16).unwrap_or(0);
        return json!({ "ok": true, "objects": [dump_obj(&mut ctx, p, depth)] });
    }
    let klass_name = cmd.get("klass").and_then(|k| k.as_str()).unwrap_or("");
    let k = match resolve::find_class(api, klass_name) {
        Some(k) => k,
        None => return json!({ "ok": false, "error": "class_not_found", "klass": klass_name }),
    };
    let insts = match hdv::choose_instances(api, k) {
        Ok(v) => v,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    let total = insts.len();
    let objs: Vec<Value> = insts
        .into_iter()
        .take(geti("maxInstances", 5) as usize)
        .map(|p| dump_obj(&mut ctx, p as usize, depth))
        .collect();
    json!({ "ok": true, "klass": resolve::class_full_name(api, k), "instances": total, "objects": objs, "budgetLeft": ctx.budget })
}

/// enumvalues {klass} — name -> value of an enum's literal (static) fields.
pub fn enumvalues(api: &Api, cmd: &Value) -> Value {
    let klass_name = cmd.get("klass").and_then(|k| k.as_str()).unwrap_or("");
    let k = match resolve::find_class(api, klass_name) {
        Some(k) => k,
        None => return json!({ "ok": false, "error": "class_not_found", "klass": klass_name }),
    };
    let (Some(iter_fn), Some(sget)) = (api.class_get_fields, api.field_static_get_value) else {
        return json!({ "ok": false, "error": "exports missing" });
    };
    let mut out = Map::new();
    let mut iter: *mut c_void = std::ptr::null_mut();
    loop {
        let f = unsafe { iter_fn(k, &mut iter) };
        if f.is_null() {
            break;
        }
        if !resolve::field_is_static(api, f) {
            continue;
        }
        let mut v: i64 = 0;
        unsafe { sget(f, (&mut v as *mut i64).cast()) };
        out.insert(resolve::field_name(api, f).unwrap_or_default(), json!(v));
    }
    json!({ "ok": true, "klass": resolve::class_full_name(api, k), "values": out })
}

/// methodinfo {klass, name} — every overload of `name` (walking parents): param type names,
/// static/instance. Read-only metadata.
pub fn methodinfo(api: &Api, cmd: &Value) -> Value {
    let klass_name = cmd.get("klass").and_then(|k| k.as_str()).unwrap_or("");
    let want = cmd.get("name").and_then(|k| k.as_str()).unwrap_or("");
    let mut k = match resolve::find_class(api, klass_name) {
        Some(k) => k as *const Il2CppClass,
        None => return json!({ "ok": false, "error": "class_not_found", "klass": klass_name }),
    };
    let (Some(iter_fn), Some(mname), Some(pc), Some(pt), Some(cft)) = (
        api.class_get_methods, api.method_get_name, api.method_get_param_count, api.method_get_param, api.class_from_type,
    ) else {
        return json!({ "ok": false, "error": "exports missing" });
    };
    let mut out = Vec::new();
    for _ in 0..12 {
        if k.is_null() {
            break;
        }
        let mut iter: *mut c_void = std::ptr::null_mut();
        loop {
            let m = unsafe { iter_fn(k, &mut iter) };
            if m.is_null() {
                break;
            }
            let n = unsafe { std::ffi::CStr::from_ptr(mname(m)) }.to_string_lossy().to_string();
            if n != want {
                continue;
            }
            let params: Vec<String> = (0..unsafe { pc(m) })
                .map(|i| {
                    let t = unsafe { pt(m, i) };
                    let c = if t.is_null() { std::ptr::null_mut() } else { unsafe { cft(t) } };
                    if c.is_null() { "?".into() } else { resolve::class_full_name(api, c) }
                })
                .collect();
            let inst = api.method_is_instance.map(|f| unsafe { f(m) } != 0).unwrap_or(false);
            let code = resolve::method_pointer(api, m as *mut _).map(|(_, c)| format!("0x{c:x}"));
            out.push(json!({ "declaring": resolve::class_full_name(api, k), "params": params, "instance": inst, "code": code }));
        }
        k = match api.class_get_parent {
            Some(f) => unsafe { f(k) },
            None => break,
        };
    }
    json!({ "ok": true, "overloads": out })
}

/// readmem {addr, len} — raw bytes via ReadProcessMemory (a bad address returns an error, never crashes).
pub fn readmem(cmd: &Value) -> Value {
    let addr = cmd.get("addr").and_then(|a| a.as_str()).and_then(|a| usize::from_str_radix(a.trim_start_matches("0x"), 16).ok());
    let len = cmd.get("len").and_then(|l| l.as_u64()).unwrap_or(0) as usize;
    let (Some(addr), 1..=65536) = (addr, len) else { return json!({ "ok": false, "error": "need addr (hex) and len 1..65536" }) };
    match rd(addr, len) {
        Some(b) => json!({ "ok": true, "hex": b.iter().map(|x| format!("{x:02x}")).collect::<String>() }),
        None => json!({ "ok": false, "error": "unreadable" }),
    }
}

/// alloc {hex} — copy bytes into a never-freed, 8-byte-aligned plugin buffer and return its address
/// (for native structs a game method reads, e.g. an InputSystem event for InputSystem.QueueEvent).
pub fn alloc(cmd: &Value) -> Value {
    let hex = cmd.get("hex").and_then(|h| h.as_str()).unwrap_or("");
    if hex.is_empty() || hex.len() % 2 != 0 || hex.len() > 8192 {
        return json!({ "ok": false, "error": "hex must be 1..4096 bytes" });
    }
    let bytes: Option<Vec<u8>> = (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok()).collect();
    let Some(bytes) = bytes else { return json!({ "ok": false, "error": "bad hex" }) };
    let mut words = vec![0u64; (bytes.len() + 7) / 8];
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), words.as_mut_ptr() as *mut u8, bytes.len()) };
    let addr = Box::leak(words.into_boxed_slice()).as_ptr() as usize;
    json!({ "ok": true, "addr": format!("0x{addr:x}") })
}

/// The overload of `name` on `klass` (or a parent) whose parameter class names equal `sig`.
pub fn method_by_sig(api: &Api, mut k: *const Il2CppClass, name: &str, sig: &[String]) -> Option<*mut c_void> {
    let (iter_fn, mname, pc, pt, cft) =
        (api.class_get_methods?, api.method_get_name?, api.method_get_param_count?, api.method_get_param?, api.class_from_type?);
    for _ in 0..12 {
        if k.is_null() {
            return None;
        }
        let mut iter: *mut c_void = std::ptr::null_mut();
        loop {
            let m = unsafe { iter_fn(k, &mut iter) };
            if m.is_null() {
                break;
            }
            if unsafe { std::ffi::CStr::from_ptr(mname(m)) }.to_string_lossy() != name || unsafe { pc(m) } as usize != sig.len() {
                continue;
            }
            let ok = (0..sig.len()).all(|i| {
                let t = unsafe { pt(m, i as u32) };
                let c = if t.is_null() { std::ptr::null_mut() } else { unsafe { cft(t) } };
                !c.is_null() && resolve::class_full_name(api, c) == sig[i]
            });
            if ok {
                return Some(m as *mut c_void);
            }
        }
        k = unsafe { (api.class_get_parent?)(k) };
    }
    None
}

/// newobj {klass, fields: {name: {"obj": "0x.."} | int}, dry} — allocate an instance (no ctor) and set
/// fields; dry only reports the declared field types. Returns the address; the caller must keep it
/// referenced (pass it straight into a `call`).
pub fn newobj(api: &Api, cmd: &Value) -> Value {
    let name = cmd.get("klass").and_then(|k| k.as_str()).unwrap_or("");
    let Some(k) = resolve::find_class(api, name) else {
        return json!({ "ok": false, "error": "class_not_found", "klass": name });
    };
    let (Some(on), Some(gf), Some(ft), Some(cft), Some(fset)) =
        (api.object_new, api.class_get_field_from_name, api.field_get_type, api.class_from_type, api.field_set_value)
    else {
        return json!({ "ok": false, "error": "exports missing" });
    };
    let empty = serde_json::Map::new();
    let fields = cmd.get("fields").and_then(|f| f.as_object()).unwrap_or(&empty);
    let mut types = serde_json::Map::new();
    for (fname, _) in fields {
        let cs = std::ffi::CString::new(fname.as_str()).unwrap_or_default();
        let f = unsafe { gf(k, cs.as_ptr()) };
        if f.is_null() {
            return json!({ "ok": false, "error": format!("no field {fname}") });
        }
        let c = unsafe { cft(ft(f)) };
        types.insert(fname.clone(), json!(if c.is_null() { "?".into() } else { resolve::class_full_name(api, c) }));
    }
    if cmd.get("dry").and_then(|d| d.as_bool()).unwrap_or(false) {
        return json!({ "ok": true, "types": types });
    }
    let o = unsafe { on(k) };
    if o.is_null() {
        return json!({ "ok": false, "error": "object_new failed" });
    }
    // pinned for good (never freed): the object must survive until the caller's `call` uses it
    let Some(pin) = api.gchandle_new else { return json!({ "ok": false, "error": "gchandle_new missing" }) };
    unsafe { pin(o, false) };
    for (fname, v) in fields {
        let cs = std::ffi::CString::new(fname.as_str()).unwrap_or_default();
        let f = unsafe { gf(k, cs.as_ptr()) };
        if let Some(a) = v.get("obj").and_then(|x| x.as_str()) {
            let Ok(p) = usize::from_str_radix(a.trim_start_matches("0x"), 16) else {
                return json!({ "ok": false, "error": format!("bad obj {a}") });
            };
            // reference field: field_set_value takes the object pointer itself
            unsafe { fset(o, f, p as *mut c_void) };
        } else if let (Some(t), Some(sn)) = (v.as_str(), api.string_new) {
            let cs = std::ffi::CString::new(t).unwrap_or_default();
            unsafe { fset(o, f, sn(cs.as_ptr()) as *mut c_void) };
        } else if let Some(n) = v.as_i64() {
            let mut n = n;
            unsafe { fset(o, f, &mut n as *mut i64 as *mut c_void) };
        } else {
            return json!({ "ok": false, "error": format!("unsupported value for {fname}") });
        }
    }
    json!({ "ok": true, "addr": format!("{:#x}", o as usize), "types": types })
}

/// methodname {ptr} — name of a MethodInfo* (e.g. a delegate's `method` field).
pub fn methodname(api: &Api, cmd: &Value) -> Value {
    let p = cmd.get("ptr").and_then(|v| v.as_str()).and_then(|s| usize::from_str_radix(s.trim_start_matches("0x"), 16).ok()).unwrap_or(0);
    if p == 0 || rd_usize(p).is_none() {
        return json!({ "ok": false, "error": "unreadable MethodInfo" });
    }
    let Some(mn) = api.method_get_name else { return json!({ "ok": false, "error": "exports missing" }) };
    let n = unsafe { std::ffi::CStr::from_ptr(mn(p as *const crate::il2cpp::MethodInfo)) }.to_string_lossy().to_string();
    json!({ "ok": true, "name": n })
}
