mod peer;
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(peer::Peer::default())
        .invoke_handler(tauri::generate_handler![
            peer::peer_listen,
            peer::peer_stop,
            peer::peer_set_address,
            peer::peer_pair,
            peer::peer_probe,
            peer::peer_request,
            peer::peer_respond
        ])
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
