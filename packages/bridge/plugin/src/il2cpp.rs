//! Thin hand-rolled FFI to the IL2CPP C API exported by `GameAssembly.dll`.
//! No bindgen / libclang needed — the surface is small, stable, and matches
//! exactly what `frida-il2cpp-bridge` uses under the hood (see API.md).
//!
//! Every export is optional: a weird Unity build / obfuscator can strip
//! individual exports, so we degrade gracefully instead of crashing.

use std::ffi::{c_char, c_int, c_void};
use std::mem;

use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleA, GetProcAddress};
use windows_sys::Win32::System::ProcessStatus::{GetModuleInformation, MODULEINFO};
use windows_sys::Win32::System::Threading::GetCurrentProcess;

// ---- opaque il2cpp types ----------------------------------------------------

pub type Il2CppDomain = c_void;
pub type Il2CppAssembly = c_void;
pub type Il2CppImage = c_void;
pub type Il2CppClass = c_void;
pub type Il2CppObject = c_void;
pub type Il2CppType = c_void;
pub type Il2CppException = c_void;
pub type FieldInfo = c_void;
pub type MethodInfo = c_void;

pub type ObjectCallback =
    unsafe extern "C" fn(objects: *mut *mut Il2CppObject, count: c_int, userdata: *mut c_void);
pub type ReallocCallback =
    unsafe extern "C" fn(ptr: *mut c_void, size: usize, userdata: *mut c_void) -> *mut c_void;

/// Resolved IL2CPP exports for the running game.
pub struct Api {
    /// GameAssembly.dll base + size — used to spot code pointers (method pointers).
    pub base: usize,
    pub size: usize,

    pub domain_get: Option<unsafe extern "C" fn() -> *mut Il2CppDomain>,
    pub domain_get_assemblies:
        Option<unsafe extern "C" fn(*mut Il2CppDomain, *mut usize) -> *const *const Il2CppAssembly>,
    pub assembly_get_image: Option<unsafe extern "C" fn(*const Il2CppAssembly) -> *mut Il2CppImage>,
    pub image_get_class_count: Option<unsafe extern "C" fn(*const Il2CppImage) -> usize>,
    pub image_get_class: Option<unsafe extern "C" fn(*const Il2CppImage, usize) -> *mut Il2CppClass>,

    pub class_get_name: Option<unsafe extern "C" fn(*const Il2CppClass) -> *const c_char>,
    pub class_get_namespace: Option<unsafe extern "C" fn(*const Il2CppClass) -> *const c_char>,
    pub class_get_parent: Option<unsafe extern "C" fn(*const Il2CppClass) -> *mut Il2CppClass>,
    pub class_get_fields: Option<unsafe extern "C" fn(*const Il2CppClass, *mut *mut c_void) -> *mut FieldInfo>,
    pub class_get_field_from_name: Option<unsafe extern "C" fn(*const Il2CppClass, *const c_char) -> *mut FieldInfo>,
    pub class_get_methods: Option<unsafe extern "C" fn(*const Il2CppClass, *mut *mut c_void) -> *mut MethodInfo>,
    pub class_get_method_from_name: Option<unsafe extern "C" fn(*const Il2CppClass, *const c_char, c_int) -> *mut MethodInfo>,
    pub class_is_valuetype: Option<unsafe extern "C" fn(*const Il2CppClass) -> i32>,
    pub class_is_inflated: Option<unsafe extern "C" fn(*const Il2CppClass) -> i32>,
    pub class_value_size: Option<unsafe extern "C" fn(*const Il2CppClass, *mut u32) -> usize>,
    pub class_from_type: Option<unsafe extern "C" fn(*const Il2CppType) -> *mut Il2CppClass>,
    pub class_get_element_class: Option<unsafe extern "C" fn(*const Il2CppClass) -> *mut Il2CppClass>,
    pub runtime_class_init: Option<unsafe extern "C" fn(*const Il2CppClass)>,

    pub object_get_class: Option<unsafe extern "C" fn(*const Il2CppObject) -> *mut Il2CppClass>,
    pub object_unbox: Option<unsafe extern "C" fn(*mut Il2CppObject) -> *mut c_void>,

    pub field_get_name: Option<unsafe extern "C" fn(*const FieldInfo) -> *const c_char>,
    pub field_get_flags: Option<unsafe extern "C" fn(*const FieldInfo) -> u32>,
    pub field_get_type: Option<unsafe extern "C" fn(*const FieldInfo) -> *mut Il2CppType>,
    pub field_get_value: Option<unsafe extern "C" fn(*const Il2CppObject, *const FieldInfo, *mut c_void)>,
    pub field_get_offset: Option<unsafe extern "C" fn(*const FieldInfo) -> i32>,
    pub field_set_value: Option<unsafe extern "C" fn(*const Il2CppObject, *const FieldInfo, *mut c_void)>,
    pub field_static_get_value: Option<unsafe extern "C" fn(*const FieldInfo, *mut c_void)>,
    pub object_new: Option<unsafe extern "C" fn(*const Il2CppClass) -> *mut Il2CppObject>,
    pub gchandle_new: Option<unsafe extern "C" fn(*mut Il2CppObject, bool) -> u32>,

    pub method_get_name: Option<unsafe extern "C" fn(*const MethodInfo) -> *const c_char>,
    pub method_get_param_count: Option<unsafe extern "C" fn(*const MethodInfo) -> u32>,
    pub method_get_param: Option<unsafe extern "C" fn(*const MethodInfo, u32) -> *mut Il2CppType>,
    pub method_is_instance: Option<unsafe extern "C" fn(*const MethodInfo) -> c_int>,
    pub runtime_invoke: Option<
        unsafe extern "C" fn(
            *const MethodInfo,
            *mut c_void,
            *mut *mut c_void,
            *mut *mut Il2CppException,
        ) -> *mut Il2CppObject,
    >,

    pub string_new: Option<unsafe extern "C" fn(*const c_char) -> *mut Il2CppObject>,
    pub value_box: Option<unsafe extern "C" fn(*const Il2CppClass, *mut c_void) -> *mut Il2CppObject>,
    pub alloc: Option<unsafe extern "C" fn(usize) -> *mut c_void>,
    pub free: Option<unsafe extern "C" fn(*mut c_void)>,

    // Thread attachment — REQUIRED before calling any il2cpp API from a thread
    // that is not the Unity main thread (the bridge does this in Il2Cpp.perform).
    pub thread_attach: Option<unsafe extern "C" fn(*mut Il2CppDomain) -> *mut c_void>,
    pub thread_detach: Option<unsafe extern "C" fn(*mut c_void)>,

    // gc.choose equivalent — Unity >= 2021.2 liveness API (exact names the
    // frida-il2cpp-bridge uses; verified in its lib/exports.ts).
    pub liveness_allocate_struct: Option<
        unsafe extern "C" fn(
            *const Il2CppClass,
            c_int,
            Option<ObjectCallback>,
            *mut c_void,
            Option<ReallocCallback>,
        ) -> *mut c_void,
    >,
    pub liveness_from_statics: Option<unsafe extern "C" fn(*mut c_void)>,
    pub liveness_finalize: Option<unsafe extern "C" fn(*mut c_void)>,
    pub liveness_free_struct: Option<unsafe extern "C" fn(*mut c_void)>,
    pub stop_gc_world: Option<unsafe extern "C" fn()>,
    pub start_gc_world: Option<unsafe extern "C" fn()>,
}

impl Api {
    /// Resolve every export from the loaded GameAssembly.dll.
    pub fn load() -> Result<Api, String> {
        unsafe {
            let ga = GetModuleHandleA(b"GameAssembly.dll\0".as_ptr());
            if ga.is_null() {
                return Err("GameAssembly.dll is not loaded".into());
            }
            let mut info: MODULEINFO = mem::zeroed();
            if GetModuleInformation(
                GetCurrentProcess(),
                ga,
                &mut info,
                mem::size_of::<MODULEINFO>() as u32,
            ) == 0
            {
                return Err("GetModuleInformation failed".into());
            }
            let base = info.lpBaseOfDll as usize;
            let size = info.SizeOfImage as usize;

            let sym = |name: &[u8]| -> Option<usize> {
                let fp = GetProcAddress(ga, name.as_ptr());
                fp.map(|f| f as usize)
            };

            Ok(Api {
                base,
                size,
                domain_get: sym(b"il2cpp_domain_get\0").map(|p| mem::transmute(p)),
                domain_get_assemblies: sym(b"il2cpp_domain_get_assemblies\0").map(|p| mem::transmute(p)),
                assembly_get_image: sym(b"il2cpp_assembly_get_image\0").map(|p| mem::transmute(p)),
                image_get_class_count: sym(b"il2cpp_image_get_class_count\0").map(|p| mem::transmute(p)),
                image_get_class: sym(b"il2cpp_image_get_class\0").map(|p| mem::transmute(p)),
                class_get_name: sym(b"il2cpp_class_get_name\0").map(|p| mem::transmute(p)),
                class_get_namespace: sym(b"il2cpp_class_get_namespace\0").map(|p| mem::transmute(p)),
                class_get_parent: sym(b"il2cpp_class_get_parent\0").map(|p| mem::transmute(p)),
                class_get_fields: sym(b"il2cpp_class_get_fields\0").map(|p| mem::transmute(p)),
                class_get_field_from_name: sym(b"il2cpp_class_get_field_from_name\0").map(|p| mem::transmute(p)),
                class_get_methods: sym(b"il2cpp_class_get_methods\0").map(|p| mem::transmute(p)),
                class_get_method_from_name: sym(b"il2cpp_class_get_method_from_name\0").map(|p| mem::transmute(p)),
                class_is_valuetype: sym(b"il2cpp_class_is_valuetype\0").map(|p| mem::transmute(p)),
                class_is_inflated: sym(b"il2cpp_class_is_inflated\0").map(|p| mem::transmute(p)),
                class_value_size: sym(b"il2cpp_class_value_size\0").map(|p| mem::transmute(p)),
                class_from_type: sym(b"il2cpp_class_from_type\0").map(|p| mem::transmute(p)),
                class_get_element_class: sym(b"il2cpp_class_get_element_class\0").map(|p| mem::transmute(p)),
                runtime_class_init: sym(b"il2cpp_runtime_class_init\0").map(|p| mem::transmute(p)),
                object_get_class: sym(b"il2cpp_object_get_class\0").map(|p| mem::transmute(p)),
                object_unbox: sym(b"il2cpp_object_unbox\0").map(|p| mem::transmute(p)),
                field_get_name: sym(b"il2cpp_field_get_name\0").map(|p| mem::transmute(p)),
                field_get_flags: sym(b"il2cpp_field_get_flags\0").map(|p| mem::transmute(p)),
                field_get_type: sym(b"il2cpp_field_get_type\0").map(|p| mem::transmute(p)),
                field_get_value: sym(b"il2cpp_field_get_value\0").map(|p| mem::transmute(p)),
                field_get_offset: sym(b"il2cpp_field_get_offset\0").map(|p| mem::transmute(p)),
                field_set_value: sym(b"il2cpp_field_set_value\0").map(|p| mem::transmute(p)),
                object_new: sym(b"il2cpp_object_new\0").map(|p| mem::transmute(p)),
                gchandle_new: sym(b"il2cpp_gchandle_new\0").map(|p| mem::transmute(p)),
                field_static_get_value: sym(b"il2cpp_field_static_get_value\0").map(|p| mem::transmute(p)),
                method_get_name: sym(b"il2cpp_method_get_name\0").map(|p| mem::transmute(p)),
                method_get_param_count: sym(b"il2cpp_method_get_param_count\0").map(|p| mem::transmute(p)),
                method_get_param: sym(b"il2cpp_method_get_param\0").map(|p| mem::transmute(p)),
                method_is_instance: sym(b"il2cpp_method_is_instance\0").map(|p| mem::transmute(p)),
                runtime_invoke: sym(b"il2cpp_runtime_invoke\0").map(|p| mem::transmute(p)),
                string_new: sym(b"il2cpp_string_new\0").map(|p| mem::transmute(p)),
                value_box: sym(b"il2cpp_value_box\0").map(|p| mem::transmute(p)),
                alloc: sym(b"il2cpp_alloc\0").map(|p| mem::transmute(p)),
                free: sym(b"il2cpp_free\0").map(|p| mem::transmute(p)),
                thread_attach: sym(b"il2cpp_thread_attach\0").map(|p| mem::transmute(p)),
                thread_detach: sym(b"il2cpp_thread_detach\0").map(|p| mem::transmute(p)),
                liveness_allocate_struct: sym(b"il2cpp_unity_liveness_allocate_struct\0")
                    .map(|p| mem::transmute(p)),
                liveness_from_statics: sym(b"il2cpp_unity_liveness_calculation_from_statics\0")
                    .map(|p| mem::transmute(p)),
                liveness_finalize: sym(b"il2cpp_unity_liveness_finalize\0").map(|p| mem::transmute(p)),
                liveness_free_struct: sym(b"il2cpp_unity_liveness_free_struct\0").map(|p| mem::transmute(p)),
                stop_gc_world: sym(b"il2cpp_stop_gc_world\0").map(|p| mem::transmute(p)),
                start_gc_world: sym(b"il2cpp_start_gc_world\0").map(|p| mem::transmute(p)),
            })
        }
    }

    /// Count of resolved exports (for the `ping` status).
    pub fn resolved_count(&self) -> usize {
        let mut n = 0;
        macro_rules! c { ($f:ident) => { if self.$f.is_some() { n += 1; } } }
        c!(domain_get); c!(domain_get_assemblies); c!(assembly_get_image); c!(image_get_class_count);
        c!(image_get_class); c!(class_get_name); c!(class_get_namespace); c!(class_get_parent);
        c!(class_get_fields); c!(class_get_field_from_name); c!(class_get_methods);
        c!(class_get_methods); c!(class_get_method_from_name); c!(class_is_valuetype);
        c!(class_is_inflated); c!(class_value_size);
        c!(class_from_type); c!(class_get_element_class); c!(runtime_class_init); c!(object_get_class); c!(object_unbox);
        c!(field_get_name); c!(field_get_flags); c!(field_get_type); c!(field_get_value);
        c!(field_get_offset);
        c!(field_set_value); c!(field_static_get_value); c!(object_new); c!(gchandle_new); c!(method_get_name); c!(method_get_param_count); c!(method_get_param);
        c!(method_is_instance); c!(runtime_invoke); c!(string_new); c!(value_box); c!(alloc); c!(free);
        c!(thread_attach); c!(thread_detach);
        c!(liveness_allocate_struct); c!(liveness_from_statics); c!(liveness_finalize);
        c!(liveness_free_struct); c!(stop_gc_world); c!(start_gc_world);
        n
    }
}
