//! HDV write/action commands — main-thread invokes via the pump.
//! Field/method names arrive per-request from the host (hdv driver config).

use crate::hdv::{get_instance, read_field_i32, read_field_i64};
use crate::il2cpp::Api;
use crate::pump;
use crate::resolve;
use serde_json::{json, Value};
use std::ffi::c_void;

fn jstr(cmd: &Value, key: &str) -> String {
    cmd.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// Invoke a method on the sell-panel instance on the MAIN THREAD.
/// args: JSON values mapped like server::call (string -> il2cpp string,
/// number/bool -> raw slot). Returns the pump job result.
pub fn invoke_on_sell(api: &'static Api, klass_name: &str, method: &str, argc: i32, args: Vec<Value>) -> Value {
    let klass_name = klass_name.to_string();
    let method = method.to_string();
    let klass = match resolve::find_class(api, klass_name.as_str()) {
        Some(k) => k,
        None => return json!({ "ok": false, "error": "class_not_found", "klass": klass_name }),
    };
    if let Some(ci) = api.runtime_class_init {
        unsafe { ci(klass) };
    }
    let method_ptr = match resolve::method_by_name(api, klass, method.as_str(), argc) {
        Some(m) => m,
        None => return json!({ "ok": false, "error": format!("method {method}({argc}) not found") }),
    };
    let is_instance = match api.method_is_instance {
        Some(f) => (unsafe { f(method_ptr) }) != 0,
        None => true,
    };
    let obj: usize = if is_instance {
        match get_instance(api, klass_name.as_str()) {
            Some(i) => i as usize,
            None => return json!({ "ok": false, "error": "no_instance", "klass": klass_name }),
        }
    } else {
        0
    };

    let mut slots: Vec<Vec<u8>> = Vec::new();
    let mut cstrings: Vec<std::ffi::CString> = Vec::new();
    let mut params: Vec<usize> = Vec::new();
    for a in &args {
        if let Some(s) = a.as_str() {
            let cs = std::ffi::CString::new(s).unwrap_or_default();
            match api.string_new {
                Some(f) => {
                    let sptr = unsafe { f(cs.as_ptr()) };
                    slots.push((sptr as usize).to_ne_bytes().to_vec());
                }
                None => return json!({ "ok": false, "error": "string_new export missing" }),
            }
            cstrings.push(cs);
        } else if let Some(n) = a.as_i64() {
            slots.push(n.to_ne_bytes().to_vec());
        } else if let Some(b) = a.as_bool() {
            slots.push(vec![if b { 1 } else { 0 }]);
        } else if a.is_null() {
            slots.push(vec![0u8; 8]);
        } else {
            return json!({ "ok": false, "error": format!("unsupported arg {a}") });
        }
    }
    for s in &slots {
        params.push(s.as_ptr() as usize);
    }

    let method_addr = method_ptr as usize;
    let job = Box::new(move || -> Result<Value, String> {
        let api = crate::api().ok_or("plugin not initialized")?;
        let invoke = api.runtime_invoke.ok_or("runtime_invoke export missing")?;
        let mut exc: *mut crate::il2cpp::Il2CppException = std::ptr::null_mut();
        let params_ptr = if params.is_empty() {
            std::ptr::null_mut()
        } else {
            params.as_ptr() as *mut *mut c_void
        };
        let ret = unsafe {
            invoke(
                method_addr as *const crate::il2cpp::MethodInfo,
                obj as *mut c_void,
                params_ptr,
                &mut exc,
            )
        };
        if !exc.is_null() {
            return Err(format!("{method}: game exception during invoke"));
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

/// sellsetprice — write m_price (Int64 field) then optionally refresh the tax.
/// The field WRITE must also happen on the main thread to be race-free with
/// the game's own reads, so the whole thing is one pump job.
pub fn sell_set_price(api: &'static Api, cmd: &Value) -> Value {
    let klass_name = jstr(cmd, "klass");
    let price_field = jstr(cmd, "sellPriceField");
    let tax_method = jstr(cmd, "taxMethod");
    let price = cmd.get("price").and_then(|p| p.as_i64()).unwrap_or(0);

    let klass = match resolve::find_class(api, &klass_name) {
        Some(k) => k,
        None => return json!({ "ok": false, "error": "class_not_found" }),
    };
    let pf = match resolve::field_by_name_deep(api, klass, &price_field) {
        Some(f) => f,
        None => return json!({ "ok": false, "error": format!("field {price_field} missing") }),
    };
    // resolve instance OFF-thread (gc.choose must not run on main thread)
    let inst = match get_instance(api, &klass_name) {
        Some(i) => i as usize,
        None => return json!({ "ok": false, "error": "no_instance" }),
    };
    let tm: Option<*mut crate::il2cpp::MethodInfo> = if tax_method.is_empty() {
        None
    } else {
        resolve::method_by_name(api, klass, &tax_method, 0)
    };
    let tm_addr = tm.unwrap_or(std::ptr::null_mut()) as usize;

    let pf_const = pf as usize;
    let price_field_owned = price_field.clone();
    let job = Box::new(move || -> Result<Value, String> {
        let api = crate::api().ok_or("plugin not initialized")?;
        let setv = api.field_set_value.ok_or("field_set_value missing")?;
        let bytes: [u8; 8] = price.to_ne_bytes();
        unsafe {
            setv(
                inst as *const crate::il2cpp::Il2CppObject,
                pf_const as *const crate::il2cpp::FieldInfo,
                bytes.as_ptr() as *mut c_void,
            );
        }
        // refresh the tax display so the panel matches (same state the UI produces)
        if tm_addr != 0 {
            let invoke = api.runtime_invoke.ok_or("runtime_invoke missing")?;
            let mut exc: *mut crate::il2cpp::Il2CppException = std::ptr::null_mut();
            unsafe {
                invoke(
                    tm_addr as *const crate::il2cpp::MethodInfo,
                    inst as *mut c_void,
                    std::ptr::null_mut(),
                    &mut exc,
                )
            };
        }
        // read back
        let got = read_field_i64(api, inst as *const c_void, pf_const as *mut crate::il2cpp::FieldInfo);
        Ok(json!({ "ok": true, "price": got, "_field": price_field_owned }))
    });
    match pump::enqueue(job) {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// sellsetlot — invoke OnCbQuantitySelected(index); read back m_exchangeQuantity.
pub fn sell_set_lot(api: &'static Api, cmd: &Value) -> Value {
    let klass_name = jstr(cmd, "klass");
    let setter = jstr(cmd, "setterMethod");
    let qty_field = jstr(cmd, "quantityField");
    let lot_index = cmd.get("lotIndex").and_then(|l| l.as_i64()).unwrap_or(0);

    let r = invoke_on_sell(api, &klass_name, &setter, 1, vec![json!(lot_index)]);
    if r.get("ok").and_then(|o| o.as_bool()) != Some(true) {
        return r;
    }
    // read back the stored index off-thread
    let back = (|| {
        let klass = resolve::find_class(api, &klass_name)?;
        let qf = resolve::field_by_name_deep(api, klass, &qty_field)?;
        let inst = get_instance(api, &klass_name)?;
        read_field_i32(api, inst as *const c_void, qf)
    })();
    json!({ "ok": true, "index": back })
}

#[allow(dead_code)]
/// mylistings count helper for callers that gate on current usage.
pub fn listings_count(api: &'static Api, klass_name: &str, listings_field: &str) -> Option<i64> {
    let klass = resolve::find_class(api, klass_name)?;
    let lf = resolve::field_by_name_deep(api, klass, listings_field)?;
    let inst = get_instance(api, klass_name)?;
    let arr = crate::hdv::read_field_ptr(api, inst as *const c_void, lf)?;
    Some(crate::hdv::array_len(arr) as i64)
}
