//! Vectored Exception Handler — logs the faulting address + owning module +
//! the ACCESS VIOLATION details (read/write/execute, target address) + the
//! faulting instruction bytes BEFORE Unity's crash handler kills the process.
//! This is the ground truth for "the game closed by itself" bugs.

use windows_sys::Win32::System::Diagnostics::Debug::{
    AddVectoredExceptionHandler, EXCEPTION_POINTERS,
};
use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleFileNameA, GetModuleHandleExA, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
    GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
};
use windows_sys::Win32::System::Threading::GetCurrentProcess;

/// Install the handler. Returns true on success.
pub fn install() -> bool {
    unsafe {
        let h = AddVectoredExceptionHandler(1, Some(handler));
        !h.is_null()
    }
}

unsafe extern "system" fn handler(info: *mut EXCEPTION_POINTERS) -> i32 {
    if info.is_null() {
        return 0;
    }
    let record = &(*(*info).ExceptionRecord);
    let code = record.ExceptionCode;
    let addr = record.ExceptionAddress as usize;
    let module = module_name(addr);
    let mut line = format!("VEH: exception 0x{code:08x} at {addr:#x} ({module})");

    if (code as u32) == 0xC000_0005 {
        // EXCEPTION_ACCESS_VIOLATION
        // ExceptionInformation[0]: 0=read, 1=write, 8=execute; [1]: target addr
        let kind = match record.ExceptionInformation[0] {
            0 => "READ".to_string(),
            1 => "WRITE".to_string(),
            8 => "EXEC".to_string(),
            other => format!("OTHER({other})"),
        };
        let target = record.ExceptionInformation[1];
        line.push_str(&format!(" | {kind} fault on {target:#x}"));
        // first instruction bytes (safe via ReadProcessMemory)
        let mut bytes = [0u8; 16];
        let mut read: usize = 0;
        if ReadProcessMemory(
            GetCurrentProcess(),
            addr as _,
            bytes.as_mut_ptr().cast(),
            16,
            &mut read,
        ) != 0
            && read > 0
        {
            let hex: Vec<String> = bytes[..read].iter().map(|b| format!("{b:02x}")).collect();
            line.push_str(&format!(" | insn: {}", hex.join(" ")));
        }
    }
    crate::log(&line);
    0 // EXCEPTION_CONTINUE_SEARCH — let the game's own handler decide
}

/// Best-effort name of the module containing `addr`.
/// CRITICAL: uses GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT — a plain
/// GetModuleHandleEx(FROM_ADDRESS) bumps the module refcount, and since the
/// game throws C++ exceptions constantly, the VEH lookups kept our own DLL
/// permanently loaded: FreeLibrary couldn't unload it and eject/re-inject
/// silently became a no-op.
fn module_name(addr: usize) -> String {
    unsafe {
        let mut h: windows_sys::Win32::Foundation::HMODULE = std::ptr::null_mut();
        if GetModuleHandleExA(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            addr as _,
            &mut h,
        ) == 0
            || h.is_null()
        {
            return "unknown".into();
        }
        let mut buf = [0u8; 260];
        let len = GetModuleFileNameA(h, buf.as_mut_ptr(), buf.len() as u32);
        if len == 0 {
            return "unknown".into();
        }
        let s = String::from_utf8_lossy(&buf[..len as usize]).to_string();
        std::path::Path::new(&s)
            .file_name()
            .map(|f| f.to_string_lossy().to_string())
            .unwrap_or(s)
    }
}
