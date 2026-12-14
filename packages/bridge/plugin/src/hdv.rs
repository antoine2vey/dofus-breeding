//! HDV sell-panel reads — a native port of the agent's `readprices` (agent/hdv.ts),
//! using the SAME readable field names as `src-tauri/src/config.rs` defaults.
//! All reads are safe from any thread (same rule as the Frida agent).

use std::collections::HashMap;
use std::collections::HashSet;
use std::ffi::c_void;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};

use crate::il2cpp::{Api, FieldInfo, Il2CppClass, Il2CppObject};
use crate::resolve;

// ---- field map (defaults from hdv config.rs) --------------------------------

const SELL_CLASS: &str = "Core.UILogic.TradeCenter.Sell.AuctionHouseSell";
const QUANTITY_FIELD: &str = "m_exchangeQuantity";
const SAME_ITEMS_FIELD: &str = "m_currentSameItemsInAuctionHouse";
pub(crate) const PRICE_FIELD: &str = "price";
const CURRENT_ITEM_FIELD: &str = "m_currentItemSelected";
pub(crate) const ITEM_DATA_CLASS: &str = "ItemData";
pub(crate) const ITEM_ID_FIELD: &str = "id";
pub(crate) const WRAPPER_FIELD: &str = "itemWrapper";
const QTY_FIELD_HINT: &str = "dcsk";
const AVERAGE_FIELD: &str = "m_averagePrice";
pub(crate) const LISTINGS_FIELD: &str = "m_allItemsSave";
const DESCRIPTOR_FIELD: &str = "<sellerDescriptor>k__BackingField";
const MAX_LISTINGS_FIELD: &str = "dbhq";
const MAX_REACHED_FIELD: &str = "m_maxQuantityReached";

// ---- raw field reads ----------------------------------------------------------

pub fn read_field_i32(api: &Api, obj: *const c_void, field: *mut FieldInfo) -> Option<i32> {
    let f = api.field_get_value?;
    let mut v: i32 = 0;
    unsafe { f(obj, field, (&mut v as *mut i32).cast()) };
    Some(v)
}

pub fn read_field_i64(api: &Api, obj: *const c_void, field: *mut FieldInfo) -> Option<i64> {
    let f = api.field_get_value?;
    let mut v: i64 = 0;
    unsafe { f(obj, field, (&mut v as *mut i64).cast()) };
    Some(v)
}

pub fn read_field_bool(api: &Api, obj: *const c_void, field: *mut FieldInfo) -> Option<bool> {
    let f = api.field_get_value?;
    let mut v: u8 = 0;
    unsafe { f(obj, field, (&mut v as *mut u8).cast()) };
    Some(v != 0)
}

pub fn read_field_ptr(
    api: &Api,
    obj: *const c_void,
    field: *mut FieldInfo,
) -> Option<*mut Il2CppObject> {
    let f = api.field_get_value?;
    let mut v: usize = 0;
    unsafe { f(obj, field, (&mut v as *mut usize).cast()) };
    Some(v as *mut Il2CppObject)
}

/// Copy a (value type) field's bytes into `buf`.
pub fn read_field_bytes(api: &Api, obj: *const c_void, field: *mut FieldInfo, buf: &mut [u8]) -> bool {
    let f = match api.field_get_value {
        Some(f) => f,
        None => return false,
    };
    unsafe { f(obj, field, buf.as_mut_ptr().cast()) };
    true
}

// ---- arrays -------------------------------------------------------------------

/// Il2CppArray layout (Unity >= 2021 headers): obj(0x10) + bounds(0x8) +
/// max_length(0x8) -> elements at 0x20.
pub fn array_data(arr: *mut Il2CppObject) -> *mut c_void {
    (arr as *mut u8).wrapping_add(0x20) as *mut c_void
}

pub fn array_len(arr: *mut Il2CppObject) -> usize {
    unsafe { *((arr as *mut u8).wrapping_add(0x18) as *const usize) }
}

/// The element class of an array (class of the array -> element class).
/// NOTE: no runtime_class_init here — see class_value_size.
pub fn array_element_class(api: &Api, arr: *mut Il2CppObject) -> Option<*mut Il2CppClass> {
    let k = unsafe { (api.object_get_class?)(arr) };
    if k.is_null() {
        return None;
    }
    let ek = unsafe { (api.class_get_element_class?)(k) };
    if ek.is_null() {
        return None;
    }
    Some(ek)
}

// ---- gc.choose equivalent (liveness API, Unity >= 2021.2) ----------------------

/// Walk the GC heap for live instances of `klass` — the native equivalent of
/// `Il2Cpp.gc.choose(klass)`. ~1s on the whole heap: cache the result.
pub fn choose_instances(api: &Api, klass: *const Il2CppClass) -> Result<Vec<*mut Il2CppObject>, String> {
    let allocate = api
        .liveness_allocate_struct
        .ok_or("liveness_allocate_struct export missing")?;
    let from_statics = api
        .liveness_from_statics
        .ok_or("liveness_calculation_from_statics export missing")?;
    let finalize = api.liveness_finalize.ok_or("liveness_finalize export missing")?;
    let free_struct = api
        .liveness_free_struct
        .ok_or("liveness_free_struct export missing")?;

    let out: Vec<*mut Il2CppObject> = Vec::new();
    let out_box = Box::into_raw(Box::new(out));

    unsafe {
        if let Some(stop) = api.stop_gc_world {
            stop();
        }
        let state = allocate(klass, 0, Some(choose_cb), out_box.cast(), Some(realloc_cb));
        if state.is_null() {
            if let Some(start) = api.start_gc_world {
                start();
            }
            drop(Box::from_raw(out_box));
            return Err("liveness_allocate_struct returned null".into());
        }
        from_statics(state);
        finalize(state);
        if let Some(start) = api.start_gc_world {
            start();
        }
        free_struct(state);
        let v = Box::from_raw(out_box);
        Ok(*v)
    }
}

unsafe extern "C" fn choose_cb(
    objects: *mut *mut Il2CppObject,
    count: i32,
    userdata: *mut c_void,
) {
    if objects.is_null() || count <= 0 || userdata.is_null() {
        return;
    }
    let out = &mut *(userdata as *mut Vec<*mut Il2CppObject>);
    let slice = std::slice::from_raw_parts(objects, count as usize);
    out.extend_from_slice(slice);
}

unsafe extern "C" fn realloc_cb(ptr: *mut c_void, size: usize, _userdata: *mut c_void) -> *mut c_void {
    use windows_sys::Win32::System::Memory::{GetProcessHeap, HeapAlloc, HeapFree, HeapReAlloc, HEAP_ZERO_MEMORY};
    unsafe {
        let heap = GetProcessHeap();
        if ptr.is_null() {
            HeapAlloc(heap, HEAP_ZERO_MEMORY, size).cast()
        } else if size == 0 {
            HeapFree(heap, 0, ptr);
            std::ptr::null_mut()
        } else {
            HeapReAlloc(heap, 0, ptr, size).cast()
        }
    }
}

// ---- instance cache -------------------------------------------------------------

/// Raw game pointers are not Send/Sync by default; the objects they reference are
/// persistent singletons that stay alive for the plugin's lifetime, so sharing
/// them across our own threads is safe — same trust model as the JS agent.
#[derive(Clone, Copy)]
struct SendPtr(*mut Il2CppObject);
unsafe impl Send for SendPtr {}
unsafe impl Sync for SendPtr {}

static INST_CACHE: OnceLock<Mutex<HashMap<String, SendPtr>>> = OnceLock::new();
static QTY_CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();

/// Cached live instance of a class (first match), re-chosen when stale.
pub fn get_instance(api: &Api, class_name: &str) -> Option<*mut Il2CppObject> {
    {
        let cache = INST_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Some(&SendPtr(p)) = cache.lock().unwrap().get(class_name) {
            if !p.is_null() {
                return Some(p);
            }
        }
    }
    let klass = resolve::find_class(api, class_name)?;
    let insts = choose_instances(api, klass).ok()?;
    let first = insts.into_iter().find(|&p| !p.is_null())?;
    let mut cache = INST_CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
    cache.insert(class_name.to_string(), SendPtr(first));
    Some(first)
}

/// Drop the cached instance for a class (call when a read failed — stale handle).
#[allow(dead_code)]
pub fn invalidate_instance(class_name: &str) {
    let mut cache = INST_CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
    cache.insert(class_name.to_string(), SendPtr(std::ptr::null_mut()));
}

// ---- nested lookups --------------------------------------------------------------

/// Primitive/boxed value types that must never be recursed into.
#[allow(dead_code)]
fn is_primitive(full_name: &str) -> bool {
    matches!(
        full_name,
        "System.String"
            | "System.Int32"
            | "System.Int64"
            | "System.UInt32"
            | "System.UInt64"
            | "System.Int16"
            | "System.UInt16"
            | "System.Byte"
            | "System.SByte"
            | "System.Boolean"
            | "System.Single"
            | "System.Double"
            | "System.Char"
            | "System.IntPtr"
            | "System.UIntPtr"
    )
}

/// Recursive walk for an object of `target_class` under `obj`, then read `id_field`.
/// Cycle-guarded, depth-limited — the native port of the agent's `findItemId`.
pub fn find_item_id(
    api: &Api,
    class: *const Il2CppClass,
    obj: *const c_void,
    target_class: &str,
    id_field: &str,
    depth: usize,
    seen: &mut HashSet<usize>,
) -> Option<i32> {
    if obj.is_null() || depth > 6 {
        return None;
    }
    let name = resolve::class_full_name(api, class);
    // Match on the SHORT name too: the target ("ItemData") lives in a
    // namespace (Core.DataCenter.Metadata.Item.ItemData) and full-name
    // equality never fires (live-proven: gid stayed null everywhere).
    if name == target_class || resolve::class_name(api, class).as_deref() == Some(target_class) {
        let f = resolve::field_by_name_deep(api, class, id_field)?;
        return read_field_i32(api, obj, f);
    }
    let handle = obj as usize;
    if !seen.insert(handle) {
        return None;
    }
    for field in resolve::class_fields_deep(api, class) {
        let fclass = match resolve::field_class(api, field) {
            Some(c) => c,
            None => continue,
        };
        let fname = resolve::class_full_name(api, fclass);
        // Skip only primitives/strings — same as the JS agent. (Filtering
        // "System.*" objects broke the walk: some wrappers nest data inside
        // System-typed container objects.)
        if fname == "System.String" || fname.contains("System.Span") || fname.contains("[]") {
            continue;
        }
        if resolve::field_is_valuetype(api, field) {
            let sz = resolve::class_value_size(api, fclass).unwrap_or(16);
            let mut buf = vec![0u8; sz];
            if !read_field_bytes(api, obj, field, &mut buf) {
                continue;
            }
            if let Some(id) =
                find_item_id(api, fclass, buf.as_ptr().cast(), target_class, id_field, depth + 1, seen)
            {
                return Some(id);
            }
        } else {
            let p = read_field_ptr(api, obj, field);
            let p = match p {
                Some(p) if !p.is_null() => p,
                _ => continue,
            };
            // skip arrays (class names carry "[]") to bound the walk
            if fname.contains('[') {
                continue;
            }
            if let Some(id) =
                find_item_id(api, fclass, p.cast(), target_class, id_field, depth + 1, seen)
            {
                return Some(id);
            }
        }
    }
    None
}

// ---- dict walk (Dictionary<int lot, List<ItemToSale>>) ----------------------------

/// min price per lot + the item id of the first listing + `_version`.
pub fn dict_min_prices(api: &Api, dict: *mut Il2CppObject) -> (Vec<(i64, i64)>, Option<i32>, Option<i32>) {
    if dict.is_null() {
        return (Vec::new(), None, None);
    }
    let dclass = match api.object_get_class {
        Some(f) => unsafe { f(dict) },
        None => return (Vec::new(), None, None),
    };

    let count = match resolve::field_by_name_deep(api, dclass, "_count") {
        Some(f) => read_field_i32(api, dict.cast(), f).unwrap_or(0),
        None => 0,
    };
    let version = match resolve::field_by_name_deep(api, dclass, "_version") {
        Some(f) => read_field_i32(api, dict.cast(), f),
        None => None,
    };
    let entries = match resolve::field_by_name_deep(api, dclass, "_entries") {
        Some(f) => read_field_ptr(api, dict.cast(), f),
        None => None,
    };
    let entries = match entries {
        Some(e) if !e.is_null() => e,
        _ => return (Vec::new(), None, version),
    };

    let eclass = array_element_class(api, entries);
    // il2cpp_field_get_offset on GENERIC-instantiated struct fields reports the
    // offset INCLUDING the Il2CppObject header (+0x10) — the raw struct buffer
    // has no header, so reads must use a base shifted by -0x10 (proven by
    // hexdump: reported key@24/value@32 are actually key@8/value@16). The
    // short class name is just "Entry" (no generic signature), so detect the
    // bias via il2cpp_class_is_inflated + an offset sanity fallback.
    let eclass_name = eclass
        .map(|ec| resolve::class_full_name(api, ec))
        .unwrap_or_default();
    let inflated = eclass
        .map(|ec| api.class_is_inflated.map(|f| (unsafe { f(ec) }) != 0).unwrap_or(false))
        .unwrap_or(false);
    let esize = match eclass {
        Some(ec) => resolve::class_value_size(api, ec).unwrap_or(24),
        None => 24,
    };
    // fallback: any reported field offset >= the struct size implies the
    // +0x10 header bias (a field can't live outside its own struct).
    let value_hint = eclass.and_then(|ec| resolve::field_by_name_deep(api, ec, "value"));
    let offset_beyond = value_hint
        .and_then(|f| resolve::field_offset(api, f))
        .map(|o| o >= esize)
        .unwrap_or(false);
    let ebias: usize = if inflated || eclass_name.contains('`') || offset_beyond {
        0x10
    } else {
        0
    };
    crate::log(&format!(
        "dict: entry class {eclass_name} inflated={inflated} esize={esize} offset_beyond={offset_beyond} bias={ebias:#x}"
    ));
    let key_field = match eclass {
        Some(ec) => resolve::field_by_name_deep(api, ec, "key"),
        None => None,
    };
    crate::log(&format!("dict: key_field={}", key_field.is_some()));
    // The Entry value field must be the REFERENCE-typed field (key=Int32,
    // value=TValue, hashCode=Int32): name lookup can return a field at a wrong
    // offset (observed: "value" at offset 32 in a 24-byte Entry). Selecting by
    // type is layout-proof.
    let value_field = match eclass {
        Some(ec) => resolve::class_fields_deep(api, ec)
            .into_iter()
            .find(|f| !resolve::field_is_valuetype(api, *f))
            .or_else(|| resolve::field_by_name_deep(api, ec, "value")),
        None => None,
    };
    crate::log(&format!("dict: value_field={}", value_field.is_some()));
    // diagnostic: full field table of the Entry class (name, offset, valuetype)
    if let Some(ec) = eclass {
        let names: Vec<String> = resolve::class_fields_deep(api, ec)
            .iter()
            .filter_map(|f| {
                let n = resolve::field_name(api, *f).unwrap_or_default();
                let off = resolve::field_offset(api, *f).map(|o| o.to_string()).unwrap_or_default();
                let vt = resolve::field_is_valuetype(api, *f);
                Some(format!("{n}@{off}vt={vt}"))
            })
            .collect();
        crate::log(&format!("dict: entry fields: {}", names.join(", ")));
    }

    let mut prices: Vec<(i64, i64)> = Vec::new();
    let mut first_item_id: Option<i32> = None;
    let data = array_data(entries);
    let max_entries = array_len(entries).min(128);
    let entry_budget = (count as usize).min(max_entries);
    crate::log(&format!("dict: loop start budget={entry_budget} esize={esize}"));
    // diagnostic: raw bytes of the first entry + field offsets of _count/_entries
    crate::log(&format!(
        "dict: count_field offset={} entries_field offset={}",
        resolve::field_by_name_deep(api, dclass, "_count")
            .and_then(|f| resolve::field_offset(api, f))
            .map(|o| o.to_string())
            .unwrap_or_else(|| "?".into()),
        resolve::field_by_name_deep(api, dclass, "_entries")
            .and_then(|f| resolve::field_offset(api, f))
            .map(|o| o.to_string())
            .unwrap_or_else(|| "?".into()),
    ));
    if entry_budget > 0 && !data.is_null() {
        let bytes = unsafe { std::slice::from_raw_parts(data as *const u8, 48) };
        let hex: Vec<String> = bytes.iter().map(|b| format!("{b:02x}")).collect();
        crate::log(&format!("dict: entry0 raw: {}", hex.join(" ")));
    }

    for i in 0..entry_budget {
        let eptr = (data as *mut u8).wrapping_add(i * esize) as *const c_void;
        // struct element base with the header bias removed (see ebias above)
        let eobj = (eptr as *mut u8).wrapping_sub(ebias) as *const c_void;
        let lot = match key_field {
            Some(f) => read_field_i32(api, eobj, f).unwrap_or(-1),
            None => -1,
        };
        if i % 8 == 0 {
            crate::log(&format!("dict: entry i={i} lot={lot}"));
        }
        // trace the value ptr for the first entry (offset diagnostics)
        if i == 0 {
            if let Some(f) = value_field {
                if let Some(off) = resolve::field_offset(api, f) {
                    crate::log(&format!("dict: value_field offset={off}"));
                }
            }
        }
        let list = match value_field {
            Some(f) => match read_field_ptr(api, eobj, f) {
                Some(l) if resolve::plausible_ptr(l) => l,
                _ => {
                    crate::log(&format!("dict: entry i={i} bad value ptr (skip)"));
                    continue;
                }
            },
            None => continue,
        };
        let lclass = match api.object_get_class {
            Some(f) => unsafe { f(list) },
            None => continue,
        };
        let size = match resolve::field_by_name_deep(api, lclass, "_size") {
            Some(f) => read_field_i32(api, list.cast(), f).unwrap_or(0),
            None => 0,
        };
        let items = match resolve::field_by_name_deep(api, lclass, "_items") {
            Some(f) => match read_field_ptr(api, list.cast(), f) {
                Some(i) if resolve::plausible_ptr(i) => i,
                _ => continue,
            },
            None => continue,
        };
        let item_class = array_element_class(api, items);
        // il2cpp_field_get_offset reports offsets INCLUDING the 0x10-byte
        // Il2CppObject header, but inline struct elements in an array store
        // RAW field data (no header). Live-proven on ItemToSale: reported
        // wrapper@16/price@24 vs real bytes wrapper@0/price@8 — reading at
        // the reported offset returned lot×2³². Always subtract 0x10 here.
        // (Same root cause as the dict Entry bias, fixed in 3a93f76.)
        let ibias: usize = 0x10;
        let isize = match item_class {
            Some(ic) => resolve::class_value_size(api, ic).unwrap_or(64),
            None => 64,
        };
        crate::log(&format!("dict: list i={i} size={size} isize={isize} ibias={ibias:#x}"));
        // diagnostic: ItemToSale field table (price offset is suspect)
        if i == 0 {
            if let Some(ic) = item_class {
                let names: Vec<String> = resolve::class_fields_deep(api, ic)
                    .iter()
                    .filter_map(|f| {
                        let n = resolve::field_name(api, *f).unwrap_or_default();
                        let off = resolve::field_offset(api, *f)
                            .map(|o| o.to_string())
                            .unwrap_or_default();
                        let vt = resolve::field_is_valuetype(api, *f);
                        Some(format!("{n}@{off}vt={vt}"))
                    })
                    .collect();
                crate::log(&format!("dict: item fields: {}", names.join(", ")));
            }
        }
        let price_field = match item_class {
            Some(ic) => resolve::field_by_name_deep(api, ic, PRICE_FIELD),
            None => None,
        };
        crate::log(&format!("dict: price_field={}", price_field.is_some()));
        let idata = array_data(items);
        let n = size.max(0).min(128).min(array_len(items) as i32) as usize;
        // diagnostic: first item raw bytes (item fields logged above)
        if i == 0 && n > 0 && !idata.is_null() {
            let bytes = unsafe { std::slice::from_raw_parts(idata as *const u8, 48) };
            let hex: Vec<String> = bytes.iter().map(|b| format!("{b:02x}")).collect();
            crate::log(&format!("dict: item0 raw: {}", hex.join(" ")));
        }

        let mut min: Option<i64> = None;
        for j in 0..n {
            let it = (idata as *mut u8).wrapping_add(j * isize) as *const c_void;
            let iobj = (it as *mut u8).wrapping_sub(ibias) as *const c_void;
            if let Some(p) = price_field.and_then(|f| read_field_i64(api, iobj, f)) {
                min = Some(match min {
                    Some(m) => m.min(p),
                    None => p,
                });
            }
        }
        if let Some(m) = min {
            prices.push((lot as i64, m));
        }
        if first_item_id.is_none() && n > 0 {
            if let Some(ic) = item_class {
                let mut seen = HashSet::new();
                first_item_id =
                    find_item_id(api, ic, idata.cast(), ITEM_DATA_CLASS, ITEM_ID_FIELD, 0, &mut seen);
            }
        }
    }
    (prices, first_item_id, version)
}

// ---- quantity field auto-resolve --------------------------------------------------

/// The wrapper's quantity field: config name first, else "the wrapper's single
/// Int32 instance field" (structural — survives renames).
pub fn resolve_qty_field(api: &Api, wrapper: *mut Il2CppObject) -> Option<String> {
    let wclass = unsafe { (api.object_get_class?)(wrapper) };
    let full = resolve::class_full_name(api, wclass);
    if let Some(c) = QTY_CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap().get(&full) {
        return c.clone();
    }
    let hint = resolve::field_by_name_deep(api, wclass, QTY_FIELD_HINT);
    let resolved = match hint {
        Some(_) => Some(QTY_FIELD_HINT.to_string()),
        None => {
            // structural fallback: exactly one Int32/UInt32 instance field
            let ints: Vec<String> = resolve::class_fields_deep(api, wclass)
                .into_iter()
                .filter(|f| {
                    resolve::field_class(api, *f)
                        .map(|c| {
                            let n = resolve::class_full_name(api, c);
                            n == "System.Int32" || n == "System.UInt32"
                        })
                        .unwrap_or(false)
                })
                .filter_map(|f| resolve::field_name(api, f))
                .collect();
            if ints.len() == 1 {
                Some(ints[0].clone())
            } else {
                None
            }
        }
    };
    QTY_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap()
        .insert(full, resolved.clone());
    resolved
}

// ---- readprices -------------------------------------------------------------------

/// The `ItemToSale` struct currently selected, copied to a buffer.
struct SelectedItem {
    class: *mut Il2CppClass,
    bytes: Vec<u8>,
}

fn read_selected(api: &Api, klass: *const Il2CppClass, obj: *const c_void) -> Option<SelectedItem> {
    let f = resolve::field_by_name_deep(api, klass, CURRENT_ITEM_FIELD)?;
    let sz = resolve::field_value_size(api, f);
    let mut buf = vec![0u8; sz];
    if !read_field_bytes(api, obj, f, &mut buf) {
        return None;
    }
    Some(SelectedItem {
        class: resolve::field_class(api, f)?,
        bytes: buf,
    })
}

/// Bisect helper: instance + scalar fields ONLY (no dict walk, no findItemId).
/// If `readprices` crashes but this works, the fault is in the dict/struct walk.
pub fn read_prices_lite(api: &Api) -> Value {
    let klass = match resolve::find_class(api, SELL_CLASS) {
        Some(k) => k,
        None => return json!({ "found": false, "reason": "class_not_found" }),
    };
    if let Some(ci) = api.runtime_class_init {
        unsafe { ci(klass) };
    }
    let inst = match get_instance(api, SELL_CLASS) {
        Some(i) => i,
        None => return json!({ "found": false, "reason": "no_instance" }),
    };
    let obj: *const c_void = inst.cast();

    macro_rules! fld {
        ($name:ident) => {
            match resolve::field_by_name_deep(api, klass, $name) {
                Some(f) => f,
                None => return json!({ "found": false, "reason": format!("field {} missing", $name) }),
            }
        };
    }

    let selected_lot = read_field_i32(api, obj, fld!(QUANTITY_FIELD));
    let avg = read_field_i64(api, obj, fld!(AVERAGE_FIELD));
    let current_listings = match read_field_ptr(api, obj, fld!(LISTINGS_FIELD)) {
        Some(arr) if !arr.is_null() => Some(array_len(arr) as i64),
        _ => None,
    };
    let max_reached = read_field_bool(api, obj, fld!(MAX_REACHED_FIELD));
    let max_listings = match read_field_ptr(api, obj, fld!(DESCRIPTOR_FIELD)) {
        Some(desc) if !desc.is_null() => {
            let dclass = match api.object_get_class {
                Some(f) => unsafe { f(desc) },
                None => return json!({ "found": false, "reason": "object_get_class export missing" }),
            };
            match resolve::field_by_name_deep(api, dclass, MAX_LISTINGS_FIELD) {
                Some(mf) => read_field_i32(api, desc.cast(), mf).map(|v| v as i64),
                None => None,
            }
        }
        _ => None,
    };

    json!({
        "found": true,
        "selected_lot": selected_lot,
        "average": avg,
        "current_listings": current_listings,
        "max_listings": max_listings,
        "max_reached": max_reached,
    })
}

/// One full poll of the sell panel — native port of the agent's `readprices`.
/// Returns the same JSON shape so the Rust bot can be ported verbatim.
pub fn read_prices(api: &Api) -> Value {
    let klass = match resolve::find_class(api, SELL_CLASS) {
        Some(k) => k,
        None => return json!({ "found": false, "reason": "class_not_found" }),
    };
    let inst = match get_instance(api, SELL_CLASS) {
        Some(i) => i,
        None => return json!({ "found": false, "reason": "no_instance" }),
    };
    crate::log("rp: instance ok");
    let obj: *const c_void = inst.cast();

    macro_rules! fld {
        ($name:ident) => {
            match resolve::field_by_name_deep(api, klass, $name) {
                Some(f) => f,
                None => {
                    return json!({ "found": false, "reason": format!("field {} missing", $name) })
                }
            }
        };
    }

    let selected_lot = read_field_i32(api, obj, fld!(QUANTITY_FIELD));

    let avg = match resolve::field_by_name_deep(api, klass, AVERAGE_FIELD) {
        Some(f) => read_field_i64(api, obj, f),
        None => None,
    };

    let current_listings = match resolve::field_by_name_deep(api, klass, LISTINGS_FIELD) {
        Some(f) => match read_field_ptr(api, obj, f) {
            Some(arr) if !arr.is_null() => Some(array_len(arr) as i64),
            _ => None,
        },
        None => None,
    };

    let max_reached = match resolve::field_by_name_deep(api, klass, MAX_REACHED_FIELD) {
        Some(f) => read_field_bool(api, obj, f),
        None => None,
    };
    crate::log("rp: scalars ok");

    let max_listings = match resolve::field_by_name_deep(api, klass, DESCRIPTOR_FIELD) {
        Some(f) => match read_field_ptr(api, obj, f) {
            Some(desc) if !desc.is_null() => {
                let dclass = match api.object_get_class {
                    Some(f) => unsafe { f(desc) },
                    None => {
                        return json!({ "found": false, "reason": "object_get_class export missing" });
                    }
                };
                match resolve::field_by_name_deep(api, dclass, MAX_LISTINGS_FIELD) {
                    Some(mf) => read_field_i32(api, desc.cast(), mf).map(|v| v as i64),
                    None => None,
                }
            }
            _ => None,
        },
        None => None,
    };

    let (prices, prices_item_id, dict_version) = match resolve::field_by_name_deep(api, klass, SAME_ITEMS_FIELD)
    {
        Some(f) => match read_field_ptr(api, obj, f) {
            Some(d) if !d.is_null() => {
                crate::log("rp: dict walk start");
                dict_min_prices(api, d)
            }
            _ => (Vec::new(), None, None),
        },
        None => (Vec::new(), None, None),
    };
    crate::log("rp: dict walk ok");

    let mut prices_map = serde_json::Map::new();
    for (lot, p) in &prices {
        prices_map.insert(lot.to_string(), json!(p));
    }

    let selected = read_selected(api, klass, obj);
    crate::log("rp: selected struct read");
    let item_id = selected.as_ref().and_then(|s| {
        let mut seen = HashSet::new();
        crate::log("rp: find_item_id start");
        find_item_id(api, s.class, s.bytes.as_ptr().cast(), ITEM_DATA_CLASS, ITEM_ID_FIELD, 0, &mut seen)
    });
    crate::log("rp: find_item_id ok");

    let available = selected.as_ref().and_then(|s| {
        let wf = resolve::field_by_name_deep(api, s.class, WRAPPER_FIELD)?;
        let w = read_field_ptr(api, s.bytes.as_ptr().cast(), wf)?;
        if w.is_null() {
            return None;
        }
        let qname = resolve_qty_field(api, w)?;
        let qc = unsafe { (api.object_get_class?)(w) };
        let qf = resolve::field_by_name_deep(api, qc, &qname)?;
        read_field_i32(api, w.cast(), qf)
    });

    json!({
        "found": true,
        "selected_lot": selected_lot,
        "item_id": item_id,
        "available": available,
        "average": avg,
        "prices_by_lot": prices_map,
        "prices_item_id": prices_item_id,
        "dict_version": dict_version,
        "current_listings": current_listings,
        "max_listings": max_listings,
        "max_reached": max_reached,
    })
}
