//! Studio 后端入口。
//!
//! Rust 侧职责（PRD §13.2）：
//! 密钥保险箱 · 出网桥接 · 图像处理 · ONNX 推理 · GIF 编码 · SQLite 存储 · 内容寻址资产
//!
//! 安全红线：API Key 永不下发前端，前端只能拿到 has_key 与掩码。

// net / imageops / inference（ONNX 本地模型）均已落地真实实现。
#![allow(dead_code)]

mod assets;
mod cache;
mod catalog;
mod commands;
mod chat;
mod credentials;
mod crypto;
mod fonts;
mod imageops;
mod inference;
mod localfiles;
mod modelcfg;
mod net;
mod projects;
mod skills;
mod storage;
mod usage;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::provider_ping,
            commands::local_model_variant,
            commands::local_models,
            commands::local_model_install,
            commands::local_model_cancel,
            commands::local_model_remove,
            commands::local_infer,
            commands::credential_list,
            commands::credential_set,
            commands::credential_delete,
            commands::credential_test,
            commands::setting_all,
            commands::setting_set,
            commands::catalog_load,
            commands::catalog_save,
            commands::catalog_reset,
            commands::model_layer_get,
            commands::model_layer_set,
            commands::net_fetch,
            commands::net_stream_start,
            commands::net_stream_cancel,
            commands::net_test,
            commands::storage_info,
            commands::fonts_list,
            commands::fonts_face_bytes,
            commands::cache_info,
            commands::cache_clear,
            commands::asset_put,
            commands::asset_mark_internal,
            commands::asset_get,
            commands::asset_thumb,
            commands::asset_export,
            commands::asset_delete,
            commands::local_images_read,
            commands::image_op,
            commands::image_info,
            commands::usage_add,
            commands::usage_list,
            commands::usage_count,
            commands::usage_summary,
            commands::project_list,
            commands::project_get,
            commands::project_create,
            commands::project_save,
            commands::project_rename,
            commands::project_duplicate,
            commands::project_delete,
            commands::chat_list_conversations,
            commands::chat_create_conversation,
            commands::chat_rename_conversation,
            commands::chat_save_conversation_settings,
            commands::chat_delete_conversation,
            commands::chat_touch_conversation,
            commands::chat_messages,
            commands::chat_append_message,
            commands::chat_update_message,
            commands::chat_delete_message,
            commands::asset_list,
            commands::asset_count,
            commands::asset_projects,
            commands::pick_folder,
            commands::default_download_dir,
            commands::skill_list,
            commands::skill_read,
            commands::skill_write,
            commands::skill_preview,
            commands::skill_delete,
            commands::skill_export,
            commands::skill_import,
        ])
        .setup(|app| {
            drop_self_test(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// 拖放自检（仅 debug 构建 + 设置了 `STUDIO_TEST_DROP` 时生效）。
///
/// 真实拖放由 macOS / Windows 触发，人工无法在无人值守环境里模拟；这个钩子直接发出
/// 与 Tauri 原生拖放**同名同载荷**的 `tauri://drag-drop` 事件，用来验证
/// 「原生事件 → 前端监听 → 按路径读字节 → 落到画布」这条链路：
///
/// ```text
/// STUDIO_TEST_DROP="/abs/a.png,/abs/b.jpg" STUDIO_TEST_DROP_POS="900,500" cargo tauri dev
/// ```
///
/// 生产构建（`tauri build`）里不存在这段代码。
#[cfg(debug_assertions)]
fn drop_self_test(app: tauri::AppHandle) {
    use tauri::Emitter;

    let Some(raw) = std::env::var("STUDIO_TEST_DROP").ok().filter(|s| !s.trim().is_empty()) else {
        return;
    };
    let paths: Vec<String> = raw
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let (x, y) = std::env::var("STUDIO_TEST_DROP_POS")
        .ok()
        .and_then(|s| {
            let mut it = s.split(',');
            let x = it.next()?.trim().parse::<f64>().ok()?;
            let y = it.next()?.trim().parse::<f64>().ok()?;
            Some((x, y))
        })
        .unwrap_or((900.0, 500.0));

    let delay = std::env::var("STUDIO_TEST_DROP_DELAY")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(8);

    std::thread::spawn(move || {
        // 等前端挂好监听
        std::thread::sleep(std::time::Duration::from_secs(delay));

        let payload = serde_json::json!({ "paths": paths, "position": { "x": x, "y": y } });
        if let Err(e) = app.emit("tauri://drag-drop", payload) {
            eprintln!("[drop-self-test] 发出事件失败：{e}");
        } else {
            eprintln!("[drop-self-test] 已发出 tauri://drag-drop（{} 个路径，{x},{y}）", paths.len());
        }
    });
}

#[cfg(not(debug_assertions))]
fn drop_self_test(_app: tauri::AppHandle) {}
