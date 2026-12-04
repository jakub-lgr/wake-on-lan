fn main() {
    // Rebuild when the release flag changes, so a release build never keeps a dev setting.
    println!("cargo:rerun-if-env-changed=WOL_RELEASE");
    tauri_build::build()
}
