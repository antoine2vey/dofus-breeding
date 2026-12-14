//! Name-based resolution — the obfuscation-proof recipe from API.md:
//! reference everything by its READABLE name, walk the metadata to resolve it,
//! and never hardcode an obfuscated name.

use std::collections::HashSet;
use std::ffi::{c_char, c_void, CStr};
use std::ptr;

use crate::il2cpp::{Api, FieldInfo, Il2CppClass, Il2CppDomain, Il2CppImage, MethodInfo};

/// Field attribute flags: `static` (FIELD_ATTRIBUTE_STATIC).
pub const FIELD_STATIC: u32 = 0x0010;

fn cstr<'a>(p: *const c_char) -> Option<&'a str> {
    if p.is_null() {
        return None;
    }
    unsafe { CStr::from_ptr(p).to_str().ok() }
}

pub fn class_name(api: &Api, klass: *const Il2CppClass) -> Option<String> {
    let f = api.class_get_name?;
    cstr(unsafe { f(klass) }).map(|s| s.to_string())
}

/// Full `namespace.name` of a class (or bare name when there is no namespace).
pub fn class_full_name(api: &Api, klass: *const Il2CppClass) -> String {
    let ns = match api.class_get_namespace {
        Some(f) => cstr(unsafe { f(klass) }).unwrap_or("").to_string(),
        None => String::new(),
    };
    let n = class_name(api, klass).unwrap_or_else(|| "?".into());
    if ns.is_empty() {
        n
    } else {
        format!("{ns}.{n}")
    }
}

/// Search every assembly/image for a class by full `ns.name` or bare name.
pub fn find_class(api: &Api, full_or_name: &str) -> Option<*mut Il2CppClass> {
    let domain: *mut Il2CppDomain = unsafe { (api.domain_get?)() };
    if domain.is_null() {
        return None;
    }
    let mut size = 0usize;
    let assemblies = unsafe { (api.domain_get_assemblies?)(domain, &mut size) };
    if assemblies.is_null() {
        return None;
    }
    for i in 0..size {
        let asm = unsafe { *assemblies.add(i) };
        let image: *mut Il2CppImage = unsafe { (api.assembly_get_image?)(asm) };
        if image.is_null() {
            continue;
        }
        let count = unsafe { (api.image_get_class_count?)(image) };
        for j in 0..count {
            let klass = unsafe { (api.image_get_class?)(image, j) };
            if klass.is_null() {
                continue;
            }
            if class_full_name(api, klass) == full_or_name
                || class_name(api, klass).as_deref() == Some(full_or_name)
            {
                return Some(klass);
            }
        }
    }
    None
}

pub fn field_name(api: &Api, field: *mut FieldInfo) -> Option<String> {
    let f = api.field_get_name?;
    cstr(unsafe { f(field) }).map(|s| s.to_string())
}

/// The class of a field's type (valuetypes like Int32 included).
/// NOTE: no runtime_class_init here — see class_value_size.
pub fn field_class(api: &Api, field: *mut FieldInfo) -> Option<*mut Il2CppClass> {
    let t = unsafe { (api.field_get_type?)(field) };
    if t.is_null() {
        return None;
    }
    let c = unsafe { (api.class_from_type?)(t) };
    if c.is_null() {
        return None;
    }
    Some(c)
}

pub fn field_is_valuetype(api: &Api, field: *mut FieldInfo) -> bool {
    match field_class(api, field) {
        Some(c) => match api.class_is_valuetype {
            Some(f) => (unsafe { f(c) }) != 0,
            None => false,
        },
        None => false,
    }
}

pub fn field_is_static(api: &Api, field: *mut FieldInfo) -> bool {
    match api.field_get_flags {
        Some(f) => (unsafe { f(field) }) & FIELD_STATIC != 0,
        None => false,
    }
}

/// Size in bytes of a field's value: class size for valuetypes, pointer for refs.
pub fn field_value_size(api: &Api, field: *mut FieldInfo) -> usize {
    if field_is_valuetype(api, field) {
        match field_class(api, field) {
            Some(c) => class_value_size(api, c).unwrap_or(4),
            None => 4,
        }
    } else {
        std::mem::size_of::<usize>()
    }
}

/// Byte size of a value type (struct) — for array stride / struct buffers.
/// NOTE: no runtime_class_init here — initializing GENERIC classes (Dictionary
/// Entry, List<T>...) from a foreign thread triggers runtime instantiation and
/// can fault (jinfo_get_method); the JS bridge walks these without init.
pub fn class_value_size(api: &Api, klass: *const Il2CppClass) -> Option<usize> {
    let f = api.class_value_size?;
    let mut align: u32 = 0;
    Some(unsafe { f(klass, &mut align) })
}

#[allow(dead_code)]
pub fn class_is_valuetype(api: &Api, klass: *const Il2CppClass) -> bool {
    match api.class_is_valuetype {
        Some(f) => (unsafe { f(klass) }) != 0,
        None => false,
    }
}

/// All instance fields of a class, walking the parent chain (depth <= 12),
/// de-duplicated by name. Mirrors the agent's `classFieldsDeep`.
pub fn class_fields_deep(api: &Api, klass: *const Il2CppClass) -> Vec<*mut FieldInfo> {
    let mut out: Vec<*mut FieldInfo> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut k = klass;
    for _ in 0..12 {
        if k.is_null() {
            break;
        }
        if class_name(api, k).as_deref() == Some("Object") {
            break;
        }
        if let Some(iter_fn) = api.class_get_fields {
            let mut iter: *mut c_void = ptr::null_mut();
            loop {
                let field = unsafe { iter_fn(k, &mut iter) };
                if field.is_null() {
                    break;
                }
                if field_is_static(api, field) {
                    continue;
                }
                if let Some(nm) = field_name(api, field) {
                    if seen.insert(nm) {
                        out.push(field);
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

/// The byte offset of a field within its declaring struct/class.
pub fn field_offset(api: &Api, field: *mut FieldInfo) -> Option<usize> {
    let f = unsafe { (api.field_get_offset?)(field) };
    if f < 0 {
        return None;
    }
    Some(f as usize)
}

/// A heap object/array pointer must be plausible: not null, not a tiny
/// integer-like value (0xa style garbage), not beyond the user range.
pub fn plausible_ptr(p: *const c_void) -> bool {
    if p.is_null() {
        return false;
    }
    let v = p as usize;
    v >= 0x1_0000 && v < 0x0000_8000_0000_0000
}

/// Find an instance field by name, walking the parent chain.
/// Fast path: `il2cpp_class_get_field_from_name` (name-hash lookup — avoids
/// `class_get_fields` iteration which can fault on generic classes).
pub fn field_by_name_deep(api: &Api, klass: *const Il2CppClass, name: &str) -> Option<*mut FieldInfo> {
    if let Some(f) = api.class_get_field_from_name {
        let cname = std::ffi::CString::new(name).ok()?;
        let fi = unsafe { f(klass as *mut _, cname.as_ptr()) };
        if !fi.is_null() {
            return Some(fi);
        }
    }
    for f in class_fields_deep(api, klass) {
        if field_name(api, f).as_deref() == Some(name) {
            return Some(f);
        }
    }
    None
}

/// Find a method by name (and optional exact arg count) walking the parent chain.
/// `argc < 0` matches any arity (first hit wins).
pub fn method_by_name(
    api: &Api,
    klass: *const Il2CppClass,
    name: &str,
    argc: i32,
) -> Option<*mut MethodInfo> {
    let mut k = klass;
    for _ in 0..12 {
        if k.is_null() {
            break;
        }
        if class_name(api, k).as_deref() == Some("Object") {
            break;
        }
        if let Some(iter_fn) = api.class_get_methods {
            let mut iter: *mut c_void = ptr::null_mut();
            loop {
                let m = unsafe { iter_fn(k, &mut iter) };
                if m.is_null() {
                    break;
                }
                let nm = match api.method_get_name {
                    Some(f) => cstr(unsafe { f(m) }).unwrap_or("").to_string(),
                    None => String::new(),
                };
                if nm == name {
                    if argc < 0 {
                        return Some(m);
                    }
                    let n = match api.method_get_param_count {
                        Some(f) => (unsafe { f(m) }) as i32,
                        None => -1,
                    };
                    if n == argc {
                        return Some(m);
                    }
                }
            }
        }
        k = match api.class_get_parent {
            Some(f) => unsafe { f(k) },
            None => break,
        };
    }
    None
}

/// The native code address of a method: offset 0 of the MethodInfo struct is
/// `methodPointer` on every standard il2cpp build — prefer it, and only scan
/// further as a fallback (some exotic builds/layouts differ). Returns the
/// chosen offset alongside the address for logging.
pub fn method_pointer(api: &Api, m: *mut MethodInfo) -> Option<(usize, usize)> {
    if m.is_null() {
        return None;
    }
    unsafe {
        let p = m as *const u8;
        // 1) the documented layout: methodPointer at offset 0
        let v0 = *(p as *const usize);
        if v0 >= api.base && v0 < api.base + api.size {
            return Some((0, v0));
        }
        // 2) fallback: first qword inside GameAssembly.dll (bridge-style scan)
        for off in (8..256usize).step_by(8) {
            let v = *(p.add(off) as *const usize);
            if v >= api.base && v < api.base + api.size {
                return Some((off, v));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fake Api with only the module range set (all exports None — zeroed).
    fn fake_api(base: usize, size: usize) -> Api {
        let mut api: Api = unsafe { std::mem::zeroed() };
        api.base = base;
        api.size = size;
        api
    }

    #[test]
    fn method_pointer_prefers_offset_zero() {
        let api = fake_api(0x10000, 0x1000);
        // fake MethodInfo: qword@0 inside the module, qword@8 outside
        let mut buf = [0usize; 8];
        buf[0] = 0x10500;
        buf[1] = 0x9999;
        let (off, addr) = method_pointer(&api, buf.as_ptr() as *mut MethodInfo).unwrap();
        assert_eq!(off, 0, "methodPointer must be read at offset 0");
        assert_eq!(addr, 0x10500);
    }

    #[test]
    fn method_pointer_falls_back_to_scan() {
        let api = fake_api(0x10000, 0x1000);
        // qword@0 outside the module, qword@8 inside -> scan fallback picks @8
        let mut buf = [0usize; 8];
        buf[1] = 0x10500;
        let (off, addr) = method_pointer(&api, buf.as_ptr() as *mut MethodInfo).unwrap();
        assert_eq!(off, 8);
        assert_eq!(addr, 0x10500);
    }

    #[test]
    fn method_pointer_null_method_returns_none() {
        let api = fake_api(0x10000, 0x1000);
        assert!(method_pointer(&api, std::ptr::null_mut()).is_none());
    }
}
