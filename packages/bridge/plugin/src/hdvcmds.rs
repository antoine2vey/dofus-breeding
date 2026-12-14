//! HDV command set — native port of the remaining agent/hdv.ts RPC exports.
//! Reads run on the calling (RPC) thread; invokes are enqueued to the pump
//! (Unity main thread). Field names come from the hdv driver's config defaults
//! and are passed per-request by the host, so nothing obfuscated is hardcoded.

use crate::hdv::{
    array_data, array_element_class, array_len, find_item_id, get_instance,
    read_field_i32, read_field_i64, read_field_ptr, resolve_qty_field,
};
use crate::il2cpp::Api;
use crate::resolve;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::ffi::c_void;

// ---- helpers -----------------------------------------------------------------

fn jstr(cmd: &Value, key: &str) -> String {
    cmd.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

#[allow(dead_code)]
fn jint(cmd: &Value, key: &str) -> Option<i64> {
    cmd.get(key).and_then(|v| v.as_i64())
}

fn jints(cmd: &Value, key: &str) -> Vec<i64> {
    cmd.get(key)
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
        .unwrap_or_default()
}

/// Resolve the sell-panel instance for `class_name` (cached).
fn sell_inst(api: &Api, class_name: &str) -> Result<(*mut crate::il2cpp::Il2CppObject, *mut crate::il2cpp::Il2CppClass), Value> {
    let klass = match resolve::find_class(api, class_name) {
        Some(k) => k,
        None => return Err(json!({ "ok": false, "error": "class_not_found", "klass": class_name })),
    };
    let inst = match get_instance(api, class_name) {
        Some(i) => i,
        None => return Err(json!({ "ok": false, "error": "no_instance", "klass": class_name })),
    };
    Ok((inst, klass))
}

/// Read a List<object>'s backing _items array + _size.
fn list_items(api: &Api, list: *mut crate::il2cpp::Il2CppObject) -> Option<(*mut crate::il2cpp::Il2CppObject, usize)> {
    let lclass = unsafe { (api.object_get_class?)(list) };
    let items_f = resolve::field_by_name_deep(api, lclass, "_items")?;
    let arr = read_field_ptr(api, list as *const c_void, items_f)?;
    let size_f = resolve::field_by_name_deep(api, lclass, "_size")?;
    let size = read_field_i32(api, list as *const c_void, size_f)? as usize;
    if arr.is_null() {
        return None;
    }
    Some((arr, size.min(array_len(arr))))
}

/// The player inventory instance (PlayerInventory).
fn inv_inst(api: &Api, class_name: &str) -> Result<*mut crate::il2cpp::Il2CppObject, Value> {
    if resolve::find_class(api, class_name).is_none() {
        return Err(json!({ "ok": false, "error": "class_not_found", "klass": class_name }));
    }
    match get_instance(api, class_name) {
        Some(i) => Ok(i),
        None => Err(json!({ "ok": false, "error": "no_inventory_instance", "klass": class_name })),
    }
}

/// Walk a Dictionary<K,V> object's _entries with the live-proven bias rules.
/// Returns an iterator-friendly Vec of (key_i64, value_ptr_or_bytes_base).
/// For reference-type values the returned base IS the pointer; for value-type
/// values it points at the raw inline bytes.
#[allow(clippy::type_complexity)]
pub fn dict_entries(
    api: &Api,
    dict: *mut crate::il2cpp::Il2CppObject,
    cap: usize,
) -> Option<(usize, Vec<(i64, usize)>)> {
    if dict.is_null() {
        return None;
    }
    let dclass = unsafe { (api.object_get_class?)(dict) };
    let count_f = resolve::field_by_name_deep(api, dclass, "_count")?;
    let entries_f = resolve::field_by_name_deep(api, dclass, "_entries")?;
    let count = read_field_i32(api, dict as *const c_void, count_f).unwrap_or(0).max(0) as usize;
    let entries = read_field_ptr(api, dict as *const c_void, entries_f)?;
    if entries.is_null() {
        return None;
    }
    let eclass = array_element_class(api, entries)?;
    let esize = resolve::class_value_size(api, eclass).unwrap_or(24);
    // Entry is a generic-instantiated struct: reported offsets include the
    // +0x10 header but stored bytes are headerless (live-proven twice).
    let key_f = resolve::field_by_name_deep(api, eclass, "key")?;
    let val_f = resolve::field_by_name_deep(api, eclass, "value")?;
    let koff_raw = resolve::field_offset(api, key_f).unwrap_or(0x18) as usize;
    let voff_raw = resolve::field_offset(api, val_f).unwrap_or(0x20) as usize;
    let esz_raw = resolve::class_value_size(api, eclass).unwrap_or(24);
    let bias: isize = if koff_raw >= esz_raw { 0x10 } else { 0 };
    let koff = koff_raw as isize - bias;
    let voff = voff_raw as isize - bias;
    if koff < 0 || voff < 0 {
        return None;
    }
    let data = array_data(entries);
    if data.is_null() {
        return None;
    }
    let n = count.min(array_len(entries)).min(cap);
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let eptr = (data as *mut u8).wrapping_add(i * esize) as *const u8;
        // hashCode at +koff-8 style layout not needed; read key i32 then value
        let k = unsafe { std::ptr::read(eptr.wrapping_add(koff as usize) as *const i32) };
        let vptr = eptr.wrapping_add(voff as usize) as usize;
        out.push((k as i64, vptr));
    }
    Some((n, out))
}

// ---- READ commands -------------------------------------------------------------

/// baginventory — PlayerInventory.<content> = Dictionary<uid, ItemMasks>;
/// each masks.item -> lz wrapper (qty field resolved structurally), nested
/// ItemData gives gid/typeId/price. Mirrors agent baginventory.
pub fn baginventory(api: &Api, cmd: &Value) -> Value {
    let inv_class = jstr(cmd, "inventoryClass");
    let content_field = jstr(cmd, "contentField");
    let item_field = jstr(cmd, "itemField");
    let type_field = jstr(cmd, "typeField");
    let price_field = jstr(cmd, "priceField");

    let inv = match inv_inst(api, &inv_class) {
        Ok(i) => i,
        Err(e) => return e,
    };
    let iclass = match api.object_get_class {
        Some(f) => unsafe { f(inv) },
        None => return json!({ "ok": false, "error": "object_get_class missing" }),
    };
    let content_f = match resolve::field_by_name_deep(api, iclass, &content_field) {
        Some(f) => f,
        None => return json!({ "ok": false, "error": format!("field {content_field} missing") }),
    };
    let dict = match read_field_ptr(api, inv as *const c_void, content_f) {
        Some(d) if !d.is_null() => d,
        _ => return json!({ "ok": false, "error": "no_content" }),
    };
    let (count, entries) = match dict_entries(api, dict, 4096) {
        Some(x) => x,
        None => return json!({ "ok": false, "error": "no_entries" }),
    };
    let mut items: Vec<Value> = Vec::new();
    for (_uid_key, vbase) in &entries {
        // value = ItemMasks object (reference-type value: base IS the pointer)
        let masks = *unsafe { &*(*vbase as *const usize) } as *mut crate::il2cpp::Il2CppObject;
        if masks.is_null() {
            continue;
        }
        let mclass = match api.object_get_class {
            Some(f) => unsafe { f(masks) },
            None => continue,
        };
        let item_f = match resolve::field_by_name_deep(api, mclass, &item_field) {
            Some(f) => f,
            None => continue,
        };
        let wrap = match read_field_ptr(api, masks as *const c_void, item_f) {
            Some(w) if !w.is_null() => w,
            _ => continue,
        };
        // nested ItemData -> gid / typeId / price
        let wclass = match api.object_get_class {
            Some(f) => unsafe { f(wrap) },
            None => continue,
        };
        let mut seen = HashSet::new();
        let gid = find_item_id(api, wclass, wrap as *const c_void, crate::hdv::ITEM_DATA_CLASS, crate::hdv::ITEM_ID_FIELD, 0, &mut seen);
        let mut type_id: Option<i32> = None;
        let mut base_price: Option<i64> = None;
        if !gid.is_none() {
            // locate the ItemData object again cheaply: walk once more for fields
            if let Some(data) = find_item_data_obj(api, wclass, wrap as *const c_void, ITEM_DATA_CLASS_STRICT, 0, &mut HashSet::new()) {
                let dclass = match api.object_get_class {
                    Some(f) => unsafe { f(data) },
                    None => return json!({ "ok": false, "error": "object_get_class missing" }),
                };
                if !type_field.is_empty() {
                    if let Some(tf) = resolve::field_by_name_deep(api, dclass, &type_field) {
                        type_id = read_field_i32(api, data as *const c_void, tf);
                    }
                }
                if !price_field.is_empty() {
                    if let Some(pf) = resolve::field_by_name_deep(api, dclass, &price_field) {
                        base_price = read_field_i64(api, data as *const c_void, pf);
                    }
                }
            }
        }
        let qty = resolve_qty_field(api, wrap).and_then(|qf| {
            let qclass = unsafe { (api.object_get_class?)(wrap) };
            resolve::field_by_name_deep(api, qclass, &qf)
                .and_then(|f| read_field_i32(api, wrap as *const c_void, f))
        });
        items.push(json!({
            "item_id": gid,
            "type_id": type_id,
            "base_price": base_price,
            "quantity": qty,
        }));
    }
    json!({ "ok": true, "count": count, "items": items })
}

const ITEM_DATA_CLASS_STRICT: &str = "ItemData";

/// Find the nested ItemData OBJECT (not just its id) for further field reads.
pub fn find_item_data_obj(
    api: &Api,
    class: *const crate::il2cpp::Il2CppClass,
    obj: *const c_void,
    target_class: &str,
    depth: usize,
    seen: &mut HashSet<usize>,
) -> Option<*mut crate::il2cpp::Il2CppObject> {
    if obj.is_null() || depth > 6 {
        return None;
    }
    let name = resolve::class_full_name(api, class);
    // short-name match too (ItemData lives in Core.DataCenter.Metadata.Item)
    if name == target_class || resolve::class_name(api, class).as_deref() == Some(target_class) {
        return Some(obj as *mut crate::il2cpp::Il2CppObject);
    }
    let handle = obj as usize;
    if !seen.insert(handle) {
        return None;
    }
    for field in resolve::class_fields_deep(api, class) {
        let fclass = resolve::field_class(api, field)?;
        let fname = resolve::class_full_name(api, fclass);
        if fname == "System.String" || fname.contains("[]") {
            continue;
        }
        if resolve::field_is_valuetype(api, field) {
            let sz = resolve::class_value_size(api, fclass).unwrap_or(16);
            let mut buf = vec![0u8; sz];
            if !crate::hdv::read_field_bytes(api, obj, field, &mut buf) {
                continue;
            }
            if let Some(o) =
                find_item_data_obj(api, fclass, buf.as_ptr().cast(), target_class, depth + 1, seen)
            {
                return Some(o);
            }
        } else {
            let p = match crate::hdv::read_field_ptr(api, obj, field) {
                Some(p) if !p.is_null() => p,
                _ => continue,
            };
            if let Some(o) = find_item_data_obj(api, fclass, p.cast(), target_class, depth + 1, seen) {
                return Some(o);
            }
        }
    }
    None
}

/// mylistings — rows of m_allItemsSave (ItemToSale[]): price/lot/unsoldDelay/gid.
pub fn mylistings(api: &Api, cmd: &Value) -> Value {
    let klass_name = jstr(cmd, "klass");
    let listings_field = jstr(cmd, "listingsField");
    let price_field = jstr(cmd, "priceField");

    let (inst, klass) = match sell_inst(api, &klass_name) {
        Ok(x) => x,
        Err(e) => return e,
    };
    let lf = match resolve::field_by_name_deep(api, klass, &listings_field) {
        Some(f) => f,
        None => return json!({ "ok": false, "error": format!("field {listings_field} missing") }),
    };
    let arr = match read_field_ptr(api, inst as *const c_void, lf) {
        Some(a) if !a.is_null() => a,
        _ => return json!({ "ok": false, "error": "no_listings_array" }),
    };
    let eclass = match array_element_class(api, arr) {
        Some(c) => c,
        None => return json!({ "ok": false, "error": "no_element_class" }),
    };
    let price_f = resolve::field_by_name_deep(api, eclass, &price_field);
    let qty_f = resolve::field_by_name_deep(api, eclass, "quantity");
    let unsold_f = resolve::field_by_name_deep(api, eclass, "unsoldDelay");
    let wrapper_f = resolve::field_by_name_deep(api, eclass, crate::hdv::WRAPPER_FIELD);

    // Inline struct elements store headerless bytes: subtract 0x10 from all
    // reported offsets (live-proven on this exact struct).
    fn raw_off(api: &Api, f: Option<*mut crate::il2cpp::FieldInfo>) -> Option<isize> {
        resolve::field_offset(api, f?).map(|o| o as isize - 0x10)
    }
    let p_off = raw_off(api, price_f);
    let q_off = raw_off(api, qty_f);
    let u_off = raw_off(api, unsold_f);
    let w_off = raw_off(api, wrapper_f);

    let data = array_data(arr);
    let len = array_len(arr);
    let isize_ = resolve::class_value_size(api, eclass).unwrap_or(64);
    let n = len.min(4096);
    let mut rows: Vec<Value> = Vec::with_capacity(n);
    for i in 0..n {
        let base = unsafe { (data as *const u8).add(i * isize_) };
        let mut row = serde_json::Map::new();
        row.insert("i".into(), json!(i));
        if let Some(off) = p_off {
            if off >= 0 {
                row.insert("price".into(), json!(unsafe { std::ptr::read(base.offset(off) as *const i64) }));
            }
        }
        if let Some(off) = q_off {
            if off >= 0 {
                row.insert("lot".into(), json!(unsafe { std::ptr::read(base.offset(off) as *const i32) }));
            }
        }
        if let Some(off) = u_off {
            if off >= 0 {
                row.insert("unsold_delay".into(), json!(unsafe { std::ptr::read(base.offset(off) as *const i32) }));
            }
        }
        if let (Some(off), Some(wf)) = (w_off, wrapper_f) {
            if off >= 0 {
                // wrapper is a REFERENCE field inside the inline struct: the bytes
                // hold the pointer directly. gid via nested ItemData of that wrapper.
                let wptr = unsafe { std::ptr::read(base.offset(off) as *const usize) };
                if wptr != 0 {
                    let wclass = unsafe { (api.object_get_class.unwrap())(wptr as *const crate::il2cpp::Il2CppObject) };
                    if !wclass.is_null() {
                        let mut seen = HashSet::new();
                        let gid = find_item_id(
                            api,
                            wclass,
                            wptr as *const c_void,
                            crate::hdv::ITEM_DATA_CLASS,
                            crate::hdv::ITEM_ID_FIELD,
                            0,
                            &mut seen,
                        );
                        row.insert("gid".into(), match gid {
                            Some(g) => json!(g),
                            None => Value::Null,
                        });
                    }
                    let _ = wf;
                }
            }
        }
        rows.push(Value::Object(row));
    }
    json!({ "ok": true, "count": n, "rows": rows })
}

/// avgprices — the game's own gid->average-unit-price table via any storage
/// view's m_averagePricesService (Dictionary<Int32,Int64> field).
pub fn avgprices(api: &Api, cmd: &Value) -> Value {
    let inv_class = jstr(cmd, "inventoryClass");
    let views_field = jstr(cmd, "viewsField");
    let service_field = jstr(cmd, "serviceField");
    let gids = jints(cmd, "gids");

    let inv = match inv_inst(api, &inv_class) {
        Ok(i) => i,
        Err(e) => return e,
    };
    let iclass = match api.object_get_class {
        Some(f) => unsafe { f(inv) },
        None => return json!({ "ok": false, "error": "object_get_class missing" }),
    };
    let views_f = match resolve::field_by_name_deep(api, iclass, &views_field) {
        Some(f) => f,
        None => return json!({ "ok": false, "error": format!("field {views_field} missing") }),
    };
    let views = match read_field_ptr(api, inv as *const c_void, views_f) {
        Some(v) if !v.is_null() => v,
        _ => return json!({ "ok": false, "error": "no_views" }),
    };
    // views is a Dictionary<_, view>; grab the service from any view value
    let mut service: *mut crate::il2cpp::Il2CppObject = std::ptr::null_mut();
    if let Some((_n, entries)) = dict_entries(api, views, 64) {
        for (_k, vbase) in entries {
            let view = unsafe { *(vbase as *const usize) } as *mut crate::il2cpp::Il2CppObject;
            if view.is_null() {
                continue;
            }
            let vclass = match api.object_get_class {
                Some(f) => unsafe { f(view) },
                None => continue,
            };
            if let Some(sf) = resolve::field_by_name_deep(api, vclass, &service_field) {
                if let Some(svc) = read_field_ptr(api, view as *const c_void, sf) {
                    if !svc.is_null() {
                        service = svc;
                        break;
                    }
                }
            }
        }
    }
    if service.is_null() {
        return json!({ "ok": false, "error": "no_avg_service" });
    }
    let sclass = match api.object_get_class {
        Some(f) => unsafe { f(service) },
        None => return json!({ "ok": false, "error": "object_get_class missing" }),
    };
    // the gid->price map: a Dictionary field on the service whose Entry value
    // is Int64. Generic-instantiated class NAMES don't carry the argument
    // list on this runtime, so match STRUCTURALLY: has _count/_entries and
    // its element-class "value" field is System.Int64.
    let mut dict: *mut crate::il2cpp::Il2CppObject = std::ptr::null_mut();
    for field in resolve::class_fields_deep(api, sclass) {
        if resolve::field_is_static(api, field) {
            continue;
        }
        let fclass = match resolve::field_class(api, field) {
            Some(c) => c,
            None => continue,
        };
        if !resolve::class_full_name(api, fclass).contains("Dictionary") {
            continue;
        }
        let p = match crate::hdv::read_field_ptr(api, service as *const c_void, field) {
            Some(p) if !p.is_null() => p,
            _ => continue,
        };
        // structural check: _entries present, entry.value is Int64
        let dclass = match api.object_get_class {
            Some(f) => unsafe { f(p) },
            None => continue,
        };
        let entries_f = resolve::field_by_name_deep(api, dclass, "_entries");
        if entries_f.is_none() {
            continue;
        }
        if let Some(earr) = crate::hdv::read_field_ptr(api, p as *const c_void, entries_f.unwrap()) {
            if let Some(ec) = array_element_class(api, earr) {
                if let Some(vf) = resolve::field_by_name_deep(api, ec, "value") {
                    let vc = match resolve::field_class(api, vf) {
                        Some(c) => c,
                        None => continue,
                    };
                    if resolve::class_full_name(api, vc) == "System.Int64" {
                        dict = p;
                        break;
                    }
                }
            }
        }
    }
    if dict.is_null() {
        let sname = resolve::class_full_name(api, sclass);
        return json!({ "ok": false, "error": format!("no_price_dict on {sname}") });
    }
    let want: Option<&Vec<i64>> = if gids.is_empty() { None } else { Some(&gids) };
    let mut prices = serde_json::Map::new();
    if let Some((n, entries)) = dict_entries(api, dict, 200_000) {
        for (k, vbase) in entries {
            if let Some(w) = want {
                if !w.contains(&k) {
                    continue;
                }
            }
            // Int64 value: inline bytes at vbase
            let v = unsafe { std::ptr::read(vbase as *const i64) };
            prices.insert(k.to_string(), json!(v));
            if n == 0 {
                break;
            }
        }
    } else {
        return json!({ "ok": false, "error": "no_dict_entries" });
    }
    let sname = resolve::class_full_name(api, sclass);
    json!({ "ok": true, "count": prices.len(), "service": sname, "prices": Value::Object(prices) })
}

/// accepttypes — item TYPE ids the open HDV accepts, found structurally in the
/// seller descriptor: the List<int> field that is NOT the lot ladder.
pub fn accepttypes(api: &Api, cmd: &Value) -> Value {
    let klass_name = jstr(cmd, "klass");
    let descriptor_field = jstr(cmd, "descriptorField");
    let lots = jints(cmd, "lots");

    let (inst, klass) = match sell_inst(api, &klass_name) {
        Ok(x) => x,
        Err(e) => return e,
    };
    let df = match resolve::field_by_name_deep(api, klass, &descriptor_field) {
        Some(f) => f,
        None => return json!({ "ok": false, "error": format!("field {descriptor_field} missing") }),
    };
    let desc = match read_field_ptr(api, inst as *const c_void, df) {
        Some(d) if !d.is_null() => d,
        _ => return json!({ "ok": false, "error": "no_descriptor" }),
    };
    let dclass = match api.object_get_class {
        Some(f) => unsafe { f(desc) },
        None => return json!({ "ok": false, "error": "object_get_class missing" }),
    };
    let ladder: Vec<i64> = if lots.is_empty() { vec![1, 10, 100, 1000] } else { lots };
    let mut best: Vec<i64> = Vec::new();
    for field in resolve::class_fields_deep(api, dclass) {
        if resolve::field_is_static(api, field) {
            continue;
        }
        let fclass = match resolve::field_class(api, field) {
            Some(c) => c,
            None => continue,
        };
        if !resolve::class_full_name(api, fclass).starts_with("System.Collections.Generic.List") {
            continue;
        }
        let p = match crate::hdv::read_field_ptr(api, desc as *const c_void, field) {
            Some(p) if !p.is_null() => p,
            _ => continue,
        };
        let (arr, size) = match list_items(api, p) {
            Some(x) => x,
            None => continue,
        };
        if size == 0 {
            continue;
        }
        // element ints?
        let eclass = match array_element_class(api, arr) {
            Some(c) => c,
            None => continue,
        };
        if resolve::class_full_name(api, eclass) != "System.Int32" {
            continue;
        }
        let data = array_data(arr);
        let mut vals: Vec<i64> = Vec::with_capacity(size.min(1024));
        let mut ok = true;
        for i in 0..size.min(1024) {
            let v = unsafe { std::ptr::read((data as *const u8).add(i * 4) as *const i32) };
            vals.push(v as i64);
            let _ = &mut ok;
        }
        if !ok || vals.is_empty() {
            continue;
        }
        if vals.iter().all(|v| ladder.contains(v)) {
            continue; // the lot ladder, not types
        }
        if vals.len() > best.len() {
            best = vals;
        }
    }
    if best.is_empty() {
        return json!({ "ok": false, "error": "no_types_list" });
    }
    json!({ "ok": true, "types": best })
}
