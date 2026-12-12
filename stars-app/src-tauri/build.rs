fn main() {
    // 如果编译时通过环境变量传入了 STARS_PAYLOAD_SECRET，让 Cargo 感知变动
    println!("cargo:rerun-if-env-changed=STARS_PAYLOAD_SECRET");
    tauri_build::build()
}
