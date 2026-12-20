// Embeds the application manifest (Common Controls v6 for the takeover TaskDialog, per-monitor v2 DPI awareness,
// asInvoker) into the Windows exe.
fn main() {
    println!("cargo:rerun-if-changed=roomcast-sender.rc");
    println!("cargo:rerun-if-changed=roomcast-sender.exe.manifest");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        embed_resource::compile("roomcast-sender.rc", embed_resource::NONE).manifest_required().unwrap();
    }
}
