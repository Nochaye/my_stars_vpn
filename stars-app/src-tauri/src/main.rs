// 在 Windows 发布版隐藏命令行黑框
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    xingdoupeng_lib::run()
}
