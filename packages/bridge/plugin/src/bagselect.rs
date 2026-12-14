//! bagselect — select a bag item in the HDV sell panel by gid (end-to-end
//! port of the JS agent's `bagselectinv`): find the `lz` wrapper for the gid,
//! build an ItemToSale struct wrapping it, invoke OnSelectItemFromInventory
//! on the main thread. The panel then loads market data and focuses the form.

use crate::hdv::{get_instance, read_field_ptr};
use crate::il2cpp::Api;
use crate::pump;
use crate::resolve;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::ffi::c_void;


fn jstr(cmd: &Value, key: &str) -> String {
    cmd.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// Walk the inventory content array; return the wrapper object whose nested
/// ItemData.id == gid. Runs OFF-thread (liveness + field reads).
fn wrapper_for_gid(
    api: &Api,
    inv: *mut crate::il2cpp::Il2CppObject,
    content_field: &str,
    item_field: &str,
    gid: i32,
) -> Option<(*mut crate::il2cpp::Il2CppObject, usize)> {
    // inventory.<content_field> is a Dictionary<uid, ItemMasks> (same walk as
    // baginventory — live-proven), NOT a List.
    let iclass = unsafe { (api.object_get_class?)(inv) };
    let cf = resolve::field_by_name_deep(api, iclass, content_field)?;
    let dict = read_field_ptr(api, inv as *const c_void, cf)?;
    if dict.is_null() {
        return None;
    }
    let (count, entries) = crate::hdvcmds::dict_entries(api, dict, 4096)?;
    let mut n = 0usize;
    for (_uid_key, vbase) in &entries {
        n += 1;
        // value = ItemMasks object (reference-type value: base IS the pointer)
        let masks = *unsafe { &*(*vbase as *const usize) } as *mut crate::il2cpp::Il2CppObject;
        if masks.is_null() {
            continue;
        }
        let mclass = unsafe { (api.object_get_class?)(masks) };
        let item_f = resolve::field_by_name_deep(api, mclass, item_field)?;
        let wrap = match read_field_ptr(api, masks as *const c_void, item_f) {
            Some(w) if !w.is_null() => w,
            _ => continue,
        };
        let wclass = unsafe { (api.object_get_class?)(wrap) };
        let mut seen = HashSet::new();
        let id = crate::hdv::find_item_id(
            api,
            wclass,
            wrap as *const c_void,
            crate::hdv::ITEM_DATA_CLASS,
            crate::hdv::ITEM_ID_FIELD,
            0,
            &mut seen,
        );
        if id == Some(gid) {
            return Some((wrap, n));
        }
    }
    None
}

pub fn bagselect(api: &'static Api, cmd: &Value) -> Value {
    let klass = jstr(cmd, "klass");
    let inventory_class = jstr(cmd, "inventoryClass");
    let content_field = jstr(cmd, "contentField");
    let item_field = jstr(cmd, "itemField");
    let item_to_sale_class = jstr(cmd, "itemToSaleClass");
    let select_method = jstr(cmd, "selectMethod");
    let wrapper_field = {
        let f = jstr(cmd, "itemWrapperField");
        if f.is_empty() { "itemWrapper".to_string() } else { f }
    };
    let quantity = cmd.get("quantity").and_then(|q| q.as_i64()).unwrap_or(1);
    let gid = match cmd.get("gid").and_then(|g| g.as_i64()) {
        Some(g) => g as i32,
        None => return json!({ "ok": false, "error": "missing gid" }),
    };

    // OFF-thread: resolve instances + find the wrapper (liveness walk).
    let inv = match get_instance(api, &inventory_class) {
        Some(i) => i,
        None => return json!({ "ok": false, "error": "no_inventory_instance" }),
    };
    let (wrap, index) = match wrapper_for_gid(api, inv, &content_field, &item_field, gid) {
        Some(x) => x,
        None => return json!({ "ok": false, "error": format!("gid_not_found:{gid}") }),
    };
    let sell = match get_instance(api, &klass) {
        Some(s) => s,
        None => return json!({ "ok": false, "error": "no_sell_instance" }),
    };
    let its_klass = match resolve::find_class(api, &item_to_sale_class) {
        Some(k) => k,
        None => return json!({ "ok": false, "error": format!("no_class:{item_to_sale_class}") }),
    };
    if let Some(ci) = api.runtime_class_init {
        unsafe { ci(its_klass) };
    }
    let its_size = resolve::class_value_size(api, its_klass).unwrap_or(64);
    let sclass = unsafe { (api.object_get_class.unwrap())(sell) };
    let select_m = resolve::method_by_name(api, sclass, &select_method, 2)
        .or_else(|| resolve::method_by_name(api, sclass, &select_method, 1))
        .or_else(|| resolve::method_by_name(api, sclass, &select_method, -1));
    let select_m = match select_m {
        Some(m) => m,
        None => return json!({ "ok": false, "error": format!("method_not_found:{select_method}") }),
    };
    let sel_argc = match api.method_get_param_count {
        Some(f) => (unsafe { f(select_m) }) as usize,
        None => 1,
    };

    // capture what the main-thread job needs — ALL as plain Send values
    // (usize for pointers, exactly like hdvact; no custom Send wrappers)
    let klass_owned = klass.clone();
    let sell_u = sell as usize;
    let its_klass_u = its_klass as usize;
    let select_m_u = select_m as usize;
    let wrap_u = wrap as usize;
    let mem_alloc_size = its_size;
    let wf_const = wrapper_field.clone();
    let job: Box<dyn FnOnce() -> Result<Value, String> + Send> = Box::new(move || {
        let api = crate::api().ok_or("plugin not initialized")?;
        let alloc = api.alloc.ok_or("il2cpp_alloc missing")?;
        let its_klass = its_klass_u as *const crate::il2cpp::Il2CppClass;
        let select_m = select_m_u as *const crate::il2cpp::MethodInfo;
        let sell = sell_u as *mut c_void;
        let wrap = wrap_u as *mut c_void;
        let mem = unsafe { alloc(mem_alloc_size) };
        if mem.is_null() {
            return Err("alloc failed".into());
        }
        unsafe { std::ptr::write_bytes(mem as *mut u8, 0, mem_alloc_size) };
        let wf = match resolve::field_by_name_deep(api, its_klass, &wf_const) {
            Some(f) => f,
            None => return Err(format!("field {wf_const} not found")),
        };
        // For a freshly-allocated bare struct (il2cpp_alloc), the memory
        // starts at the FIRST FIELD — the reported offset includes the
        // 0x10 object header only for heap objects. A bare value-type alloc
        // has NO header: use the reported offset minus header ONLY if the
        // raw reported offset would overflow the allocation.
        let rep_off = resolve::field_offset(api, wf).unwrap_or(16) as usize;
        let off = if rep_off >= mem_alloc_size { 0 } else { rep_off };
        unsafe {
            std::ptr::write((mem as usize + off) as *mut usize, wrap as usize);
        }
        if let Some(init_f) = resolve::field_by_name_deep(api, its_klass, "isInit") {
            let rep = resolve::field_offset(api, init_f).unwrap_or(24) as usize;
            let io = if rep >= mem_alloc_size { 8 } else { rep };
            unsafe { std::ptr::write((mem as usize + io) as *mut u8, 1) };
        }
        if let Some(qf) = resolve::field_by_name_deep(api, its_klass, "quantity") {
            let rep = resolve::field_offset(api, qf).unwrap_or(28) as usize;
            let qo = if rep >= mem_alloc_size { 12 } else { rep };
            unsafe { std::ptr::write((mem as usize + qo) as *mut i32, quantity as i32) };
        }
        let invoke = api.runtime_invoke.ok_or("runtime_invoke missing")?;
        let mut exc: *mut crate::il2cpp::Il2CppException = std::ptr::null_mut();
        // slot 1 = bool false (double-click flag) when the method takes 2 args
        let mut params: [*mut c_void; 2] = [mem, std::ptr::null_mut()];
        let n_params = if sel_argc >= 2 { 2 } else { 1 };
        unsafe {
            invoke(
                select_m,
                sell,
                if n_params == 2 { params.as_mut_ptr() } else { params.as_mut_ptr() },
                &mut exc,
            );
        }
        if !exc.is_null() {
            return Err("game exception during select invoke".into());
        }
        Ok(json!({
            "ok": true,
            "gid": gid,
            "index": index,
            "quantity": quantity,
            "_klass": klass_owned,
        }))
    });
    match pump::enqueue(job) {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

fn its_klass_parent_or_self(_api: &Api, _sell: *mut crate::il2cpp::Il2CppObject) -> *mut crate::il2cpp::Il2CppClass {
    std::ptr::null_mut()
}
