fn main() {
    println!("cargo:rerun-if-changed=../../bridge/target/release/dofus_plugin.dll");
    tauri_build::build()
}
