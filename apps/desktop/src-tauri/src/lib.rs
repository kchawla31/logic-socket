//! Tauri shell: thin commands over lsock-engine / lsock-mcp. The UI never touches
//! SQLite or the network directly, so the CLI and desktop behave identically.

mod ai;
mod auth;
mod grpc;
mod rt;
mod sync;

use std::collections::HashMap;
use std::sync::Arc;

use base64::Engine as _;
use lsock_core::{
    CookieJar, Doc, Environment, Folder, McpServer, McpTransport, RawDoc, Request, Response,
    Settings, Workspace,
};
use lsock_engine::Engine;
use lsock_mcp::schema::{self, ParamRow};
use lsock_mcp::{Client, InitializeResult, LogEntry, Notification, ProtocolLog, Tool};
use serde::Serialize;
use serde_json::{Value, json};
use tauri::{Emitter, Manager, State};
use tokio::sync::Mutex;

type CmdResult<T> = Result<T, String>;

fn e<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

pub struct AppState {
    engine: Engine,
    mcp: Mutex<HashMap<String, Arc<Client>>>,
    logs: std::sync::Mutex<HashMap<String, ProtocolLog>>,
    runs: std::sync::Mutex<HashMap<String, RunSlot>>,
    ai_runs: std::sync::Mutex<HashMap<String, ai::AiRunSlot>>,
    rt: std::sync::Mutex<HashMap<String, Arc<lsock_realtime::Session>>>,
    grpc_schemas: std::sync::Mutex<HashMap<String, lsock_grpc::Schema>>,
    grpc_calls: std::sync::Mutex<HashMap<String, Arc<std::sync::Mutex<lsock_grpc::StreamCall>>>>,
}

#[derive(Default)]
struct RunSlot {
    cancel: Arc<std::sync::atomic::AtomicBool>,
    summary: Option<lsock_runner::Summary>,
}

impl AppState {
    fn log_for(&self, server_id: &str) -> ProtocolLog {
        self.logs
            .lock()
            .unwrap()
            .entry(server_id.to_string())
            .or_default()
            .clone()
    }
}

// ------------------------------------------------------------------ tree

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TreeNode {
    id: String,
    kind: String,
    name: String,
    method: Option<String>,
    transport: Option<String>,
    sort_key: f64,
    children: Vec<TreeNode>,
}

fn tree(engine: &Engine, parent: &str) -> CmdResult<Vec<TreeNode>> {
    let mut out = vec![];
    for d in engine.store.all_children(parent).map_err(e)? {
        let name = d.data["name"].as_str().unwrap_or("").to_string();
        let sort_key = d.meta.sort_key;
        let node = match d.meta.kind.as_str() {
            "Folder" => TreeNode {
                children: tree(engine, &d.meta.id)?,
                id: d.meta.id,
                kind: "folder".into(),
                sort_key,
                name,
                method: None,
                transport: None,
            },
            "Request" => TreeNode {
                method: d.data["method"].as_str().map(str::to_string),
                id: d.meta.id,
                kind: "request".into(),
                sort_key,
                name,
                transport: None,
                children: vec![],
            },
            "GrpcRequest" => TreeNode {
                transport: d.data["method"].as_str().map(str::to_string),
                id: d.meta.id,
                kind: "grpc".into(),
                sort_key,
                name,
                method: None,
                children: vec![],
            },
            "RealtimeRequest" => TreeNode {
                transport: d.data["kind"].as_str().map(str::to_string),
                id: d.meta.id,
                kind: "realtime".into(),
                sort_key,
                name,
                method: None,
                children: vec![],
            },
            "LlmRequest" => TreeNode {
                transport: d.data["model"].as_str().map(str::to_string),
                id: d.meta.id,
                kind: "llm".into(),
                sort_key,
                name,
                method: None,
                children: vec![],
            },
            "McpServer" => TreeNode {
                transport: d.data["transport"]["kind"].as_str().map(str::to_string),
                id: d.meta.id,
                kind: "mcp".into(),
                sort_key,
                name,
                method: None,
                children: vec![],
            },
            _ => continue,
        };
        out.push(node);
    }
    Ok(out)
}

#[tauri::command]
fn tree_get(state: State<'_, AppState>, workspace_id: String) -> CmdResult<Vec<TreeNode>> {
    tree(&state.engine, &workspace_id)
}

// ------------------------------------------------------------------ workspaces

#[tauri::command]
fn workspace_list(state: State<'_, AppState>) -> CmdResult<Vec<Doc<Workspace>>> {
    let all = state.engine.store.all_of::<Workspace>().map_err(e)?;
    Ok(all
        .into_iter()
        .filter(|w| w.scope != lsock_core::WorkspaceScope::Environment)
        .collect())
}

#[tauri::command]
fn workspace_create(state: State<'_, AppState>, name: String) -> CmdResult<Doc<Workspace>> {
    let w = state
        .engine
        .store
        .insert(
            None,
            Workspace {
                name,
                ..Default::default()
            },
        )
        .map_err(e)?;
    state.engine.base_environment(w.id()).map_err(e)?;
    Ok(w)
}

#[tauri::command]
fn workspace_update(state: State<'_, AppState>, doc: Doc<Workspace>) -> CmdResult<Doc<Workspace>> {
    state.engine.store.update(&doc).map_err(e)
}

/// Delete a collection and every document under it (requests, folders,
/// environments, history, tokens). A Git link is left in place so the file
/// stays in the repository until it is committed as removed.
#[tauri::command]
fn workspace_delete(state: State<'_, AppState>, id: String) -> CmdResult<usize> {
    let _ws: Doc<Workspace> = state.engine.store.get(&id).map_err(e)?;
    state.engine.store.delete(&id).map_err(e)
}

// ------------------------------------------------------------------ generic items

#[tauri::command]
fn doc_get(state: State<'_, AppState>, id: String) -> CmdResult<RawDoc> {
    state
        .engine
        .store
        .raw(&id)
        .map_err(e)?
        .ok_or_else(|| format!("{id} not found"))
}

#[tauri::command]
fn item_delete(state: State<'_, AppState>, id: String) -> CmdResult<usize> {
    state.engine.store.delete(&id).map_err(e)
}

#[tauri::command]
fn item_rename(state: State<'_, AppState>, id: String, name: String) -> CmdResult<()> {
    let mut d = state.engine.store.raw(&id).map_err(e)?.ok_or("not found")?;
    d.data["name"] = Value::String(name);
    state.engine.store.batch(|tx| tx.update_raw(&d)).map_err(e)
}

#[tauri::command]
fn item_move(
    state: State<'_, AppState>,
    id: String,
    parent_id: String,
    sort_key: f64,
) -> CmdResult<()> {
    if id == parent_id
        || state
            .engine
            .store
            .ancestors(&parent_id)
            .map_err(e)?
            .iter()
            .any(|a| a.meta.id == id)
    {
        return Err("cannot move an item into itself".into());
    }
    state
        .engine
        .store
        .batch(|tx| tx.move_to(&id, Some(&parent_id), sort_key))
        .map_err(e)
}

#[tauri::command]
fn item_duplicate(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    let d = state.engine.store.raw(&id).map_err(e)?.ok_or("not found")?;
    let parent = d.meta.parent_id.clone();
    let mut data = d.data.clone();
    data["name"] = Value::String(format!("{} (copy)", data["name"].as_str().unwrap_or("")));
    let store = &state.engine.store;
    let new_id = match d.meta.kind.as_str() {
        "Request" => {
            store
                .insert(
                    parent.as_deref(),
                    serde_json::from_value::<Request>(data).map_err(e)?,
                )
                .map_err(e)?
                .meta
                .id
        }
        "McpServer" => {
            store
                .insert(
                    parent.as_deref(),
                    serde_json::from_value::<McpServer>(data).map_err(e)?,
                )
                .map_err(e)?
                .meta
                .id
        }
        "LlmRequest" => {
            store
                .insert(
                    parent.as_deref(),
                    serde_json::from_value::<lsock_core::LlmRequest>(data).map_err(e)?,
                )
                .map_err(e)?
                .meta
                .id
        }
        "GrpcRequest" => {
            store
                .insert(
                    parent.as_deref(),
                    serde_json::from_value::<lsock_core::GrpcRequest>(data).map_err(e)?,
                )
                .map_err(e)?
                .meta
                .id
        }
        "RealtimeRequest" => {
            store
                .insert(
                    parent.as_deref(),
                    serde_json::from_value::<lsock_core::RealtimeRequest>(data).map_err(e)?,
                )
                .map_err(e)?
                .meta
                .id
        }
        "Folder" => {
            // Deep copy: folder + all requests/folders/servers under it.
            fn copy(store: &lsock_core::Store, src: &str, dst: &str) -> CmdResult<()> {
                for c in store.all_children(src).map_err(e)? {
                    match c.meta.kind.as_str() {
                        "Request" => {
                            store
                                .insert(
                                    Some(dst),
                                    serde_json::from_value::<Request>(c.data).map_err(e)?,
                                )
                                .map_err(e)?;
                        }
                        "McpServer" => {
                            store
                                .insert(
                                    Some(dst),
                                    serde_json::from_value::<McpServer>(c.data).map_err(e)?,
                                )
                                .map_err(e)?;
                        }
                        "LlmRequest" => {
                            store
                                .insert(
                                    Some(dst),
                                    serde_json::from_value::<lsock_core::LlmRequest>(c.data)
                                        .map_err(e)?,
                                )
                                .map_err(e)?;
                        }
                        "GrpcRequest" => {
                            store
                                .insert(
                                    Some(dst),
                                    serde_json::from_value::<lsock_core::GrpcRequest>(c.data)
                                        .map_err(e)?,
                                )
                                .map_err(e)?;
                        }
                        "RealtimeRequest" => {
                            store
                                .insert(
                                    Some(dst),
                                    serde_json::from_value::<lsock_core::RealtimeRequest>(c.data)
                                        .map_err(e)?,
                                )
                                .map_err(e)?;
                        }
                        "Folder" => {
                            let f = store
                                .insert(
                                    Some(dst),
                                    serde_json::from_value::<Folder>(c.data).map_err(e)?,
                                )
                                .map_err(e)?;
                            copy(store, &c.meta.id, f.id())?;
                        }
                        _ => {}
                    }
                }
                Ok(())
            }
            let f = store
                .insert(
                    parent.as_deref(),
                    serde_json::from_value::<Folder>(data).map_err(e)?,
                )
                .map_err(e)?;
            copy(store, &id, f.id())?;
            f.meta.id
        }
        other => return Err(format!("cannot duplicate {other}")),
    };
    Ok(new_id)
}

// ------------------------------------------------------------------ requests / folders / servers

#[tauri::command]
fn request_create(
    state: State<'_, AppState>,
    parent_id: String,
    request: Option<Request>,
) -> CmdResult<Doc<Request>> {
    state
        .engine
        .store
        .insert(Some(&parent_id), request.unwrap_or_default())
        .map_err(e)
}

#[tauri::command]
fn request_update(state: State<'_, AppState>, doc: Doc<Request>) -> CmdResult<Doc<Request>> {
    state.engine.store.update(&doc).map_err(e)
}

#[tauri::command]
fn folder_create(
    state: State<'_, AppState>,
    parent_id: String,
    name: String,
) -> CmdResult<Doc<Folder>> {
    state
        .engine
        .store
        .insert(
            Some(&parent_id),
            Folder {
                name,
                ..Default::default()
            },
        )
        .map_err(e)
}

#[tauri::command]
fn folder_update(state: State<'_, AppState>, doc: Doc<Folder>) -> CmdResult<Doc<Folder>> {
    state.engine.store.update(&doc).map_err(e)
}

#[tauri::command]
fn mcp_server_create(
    state: State<'_, AppState>,
    parent_id: String,
    name: String,
) -> CmdResult<Doc<McpServer>> {
    let s = McpServer {
        name,
        transport: McpTransport::StreamableHttp {
            url: "http://localhost:3333/mcp".into(),
        },
        ..Default::default()
    };
    state.engine.store.insert(Some(&parent_id), s).map_err(e)
}

#[tauri::command]
fn mcp_server_update(state: State<'_, AppState>, doc: Doc<McpServer>) -> CmdResult<Doc<McpServer>> {
    state.engine.store.update(&doc).map_err(e)
}

#[tauri::command]
fn curl_parse(text: String) -> CmdResult<Request> {
    lsock_engine::curl::parse(&text).map_err(e)
}

/// How much of a response body is sent to the window. The full body stays saved.
const DISPLAY_BODY_LIMIT: usize = 128 * 1024;
const DISPLAY_IMAGE_LIMIT: usize = 1536 * 1024;
/// One part of the full body when the user opens it. The window never receives the whole file.
const BODY_PAGE: usize = 96 * 1024;
/// Chunk size for scanning large response bodies off the main thread.
const FIND_CHUNK: usize = 1024 * 1024;
/// Overlap between adjacent scan chunks so matches straddling a chunk boundary are found.
/// Known limit: a single match longer than `FIND_OVERLAP` (64 KiB) that straddles a chunk
/// boundary can be missed.
const FIND_OVERLAP: usize = 64 * 1024;
/// Context bytes requested before a match when building the returned page.
const FIND_PAGE_CONTEXT: u64 = 256;
/// Maximum compiled regex size for full-body scans.
const FIND_REGEX_SIZE_LIMIT: usize = 1 << 20;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ResponseView {
    #[serde(flatten)]
    doc: Doc<Response>,
    /// UTF-8 body (lossy), capped so a large payload does not lock the window.
    body_text: String,
    body_truncated: bool,
    /// Base64 body for images small enough to preview.
    body_image: Option<String>,
    /// The stored file could not be read. `bytes` on the document is the size we expected.
    body_missing: bool,
}

/// Bytes for the window. A body file is read only up to the preview cap.
fn preview_body(engine: &Engine, doc: &Response) -> (Vec<u8>, bool) {
    let image = doc.content_type.starts_with("image/");
    let limit = if image {
        DISPLAY_IMAGE_LIMIT
    } else {
        DISPLAY_BODY_LIMIT
    };
    if let Some(path) = &doc.body_path {
        if image && doc.bytes as usize > DISPLAY_IMAGE_LIMIT {
            return (Vec::new(), !std::path::Path::new(path).is_file());
        }
        let file = match std::fs::File::open(path) {
            Ok(file) => file,
            Err(_) => return (Vec::new(), doc.bytes > 0),
        };
        let mut limited = std::io::Read::take(file, limit as u64);
        let mut buf = Vec::new();
        return match std::io::Read::read_to_end(&mut limited, &mut buf) {
            Ok(_) => (buf, false),
            Err(_) => (Vec::new(), doc.bytes > 0),
        };
    }
    let mut all = engine.response_body(doc);
    if doc.bytes > 0 && all.is_empty() {
        return (Vec::new(), true);
    }
    if image && all.len() > DISPLAY_IMAGE_LIMIT {
        return (Vec::new(), false);
    }
    if all.len() > limit {
        all.truncate(limit);
    }
    (all, false)
}

fn view(engine: &Engine, mut doc: Doc<Response>) -> ResponseView {
    let (bytes, body_missing) = preview_body(engine, &doc);
    doc.body_b64 = None;
    let image = doc.content_type.starts_with("image/");
    let body_image = (image && !bytes.is_empty() && bytes.len() <= DISPLAY_IMAGE_LIMIT)
        .then(|| base64::engine::general_purpose::STANDARD.encode(&bytes));
    ResponseView {
        body_truncated: !body_missing
            && (doc.bytes as usize > DISPLAY_BODY_LIMIT || (image && body_image.is_none())),
        body_missing,
        // Binary image bytes are not useful as text, and a multi-megabyte string locks the webview.
        body_text: if image {
            String::new()
        } else {
            String::from_utf8_lossy(&bytes[..bytes.len().min(DISPLAY_BODY_LIMIT)]).into_owned()
        },
        body_image,
        doc,
    }
}

#[tauri::command]
async fn request_send(state: State<'_, AppState>, request_id: String) -> CmdResult<ResponseView> {
    let resp = state.engine.send(&request_id).await.map_err(e)?;
    Ok(view(&state.engine, resp))
}

#[tauri::command]
async fn graphql_query(
    state: State<'_, AppState>,
    request_id: String,
    query: String,
    variables: Option<Value>,
) -> CmdResult<Value> {
    state
        .engine
        .graphql_query(&request_id, &query, variables)
        .await
        .map_err(e)
}

#[tauri::command]
fn response_list(state: State<'_, AppState>, request_id: String) -> CmdResult<Vec<Value>> {
    Ok(state
        .engine
        .responses(&request_id)
        .map_err(e)?
        .into_iter()
        .map(|r| {
            json!({
                "id": r.meta.id, "created": r.meta.created, "statusCode": r.status_code,
                "statusMessage": r.status_message, "error": r.error, "totalMs": r.timings.total_ms,
                "bytes": r.bytes, "method": r.method, "url": r.url,
            })
        })
        .collect())
}

#[tauri::command]
fn response_get(state: State<'_, AppState>, id: String) -> CmdResult<ResponseView> {
    let doc = state.engine.store.get::<Response>(&id).map_err(e)?;
    Ok(view(&state.engine, doc))
}

fn response_doc(state: &AppState, id: &str) -> CmdResult<Doc<Response>> {
    state.engine.store.get(id).map_err(e)
}

fn missing_body(doc: &Response) -> CmdResult<()> {
    if let Some(path) = &doc.body_path
        && !std::path::Path::new(path).is_file()
    {
        return Err(format!(
            "The full response is not on disk ({path}). Send the request again."
        ));
    }
    Ok(())
}

fn download_name(doc: &Doc<Response>) -> String {
    format!(
        "response-{}.{}",
        doc.meta.id,
        lsock_engine::body_extension(&doc.content_type)
    )
}

fn human_size(n: u64) -> String {
    if n < 1024 {
        format!("{n} B")
    } else if n < 1024 * 1024 {
        format!("{:.1} KB", n as f64 / 1024.0)
    } else {
        format!("{:.1} MB", n as f64 / 1024.0 / 1024.0)
    }
}

/// Copy the full body into Downloads and return that path. The bytes stay out of the window.
#[tauri::command]
fn response_save(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    let doc = response_doc(&state, &id)?;
    missing_body(&doc)?;
    let name = download_name(&doc);
    if let Some(path) = &doc.body_path
        && std::path::Path::new(path).is_file()
    {
        return sync::copy_download(&name, std::path::Path::new(path));
    }
    let bytes = state.engine.response_body(&doc);
    if doc.bytes > 0 && bytes.is_empty() {
        return Err("The full response body is missing. Send the request again.".into());
    }
    sync::write_download(&name, &bytes)
}

/// One part of a saved body. `next_offset` is where the following part starts.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BodyPage {
    offset: u64,
    next_offset: u64,
    total: u64,
    text: String,
}

/// Read one part of the full body. A large file is seeked, not loaded into the window.
#[tauri::command]
fn response_slice(state: State<'_, AppState>, id: String, offset: u64) -> CmdResult<BodyPage> {
    let doc = response_doc(&state, &id)?;
    missing_body(&doc)?;
    let (offset, next_offset, text, total) = if let Some(path) = &doc.body_path
        && std::path::Path::new(path).is_file()
    {
        read_page_file(std::path::Path::new(path), offset)?
    } else {
        let bytes = state.engine.response_body(&doc);
        if doc.bytes > 0 && bytes.is_empty() {
            return Err("The full response body is missing. Send the request again.".into());
        }
        let (offset, next, text) = page_from_bytes(&bytes, offset);
        (offset, next, text, bytes.len() as u64)
    };
    Ok(BodyPage {
        offset,
        next_offset,
        total,
        text,
    })
}

/// Byte index of the character that contains `index`, or the next one when `index` is mid-character.
fn char_start(bytes: &[u8], index: usize) -> usize {
    let mut i = index.min(bytes.len());
    if i >= bytes.len() {
        return bytes.len();
    }
    let mut back = 0;
    while i > 0 && back < 3 && bytes[i] & 0b1100_0000 == 0b1000_0000 {
        i -= 1;
        back += 1;
    }
    while i < bytes.len() && bytes[i] & 0b1100_0000 == 0b1000_0000 {
        i += 1;
    }
    i
}

/// Text for one page. An offset at or past the end returns the last page, not an empty one.
fn page_from_bytes(bytes: &[u8], mut offset: u64) -> (u64, u64, String) {
    let total = bytes.len() as u64;
    if total == 0 {
        return (0, 0, String::new());
    }
    if offset >= total {
        offset = total.saturating_sub(BODY_PAGE as u64);
    }
    let start = char_start(bytes, offset as usize);
    if start >= bytes.len() {
        return (total, total, String::new());
    }
    let end = (start + BODY_PAGE).min(bytes.len());
    let (text, consumed) = lossy_prefix(&bytes[start..end]);
    let mut next = start + consumed;
    if next == start && start < bytes.len() {
        next = start + 1;
    }
    (start as u64, next as u64, text)
}

/// Valid UTF-8 from the front of `bytes`. A trailing split character is left for the next page.
fn lossy_prefix(bytes: &[u8]) -> (String, usize) {
    if bytes.is_empty() {
        return (String::new(), 0);
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => (text.to_owned(), bytes.len()),
        Err(err) => {
            let cut = err.valid_up_to();
            if cut == 0 {
                ("\u{FFFD}".to_owned(), 1)
            } else {
                let text = std::str::from_utf8(&bytes[..cut]).unwrap_or("").to_owned();
                (text, cut)
            }
        }
    }
}

fn read_page_file(path: &std::path::Path, mut offset: u64) -> CmdResult<(u64, u64, String, u64)> {
    let mut file =
        std::fs::File::open(path).map_err(|err| format!("could not read the response: {err}"))?;
    let total = file
        .metadata()
        .map_err(|err| format!("could not read the response: {err}"))?
        .len();
    if total == 0 {
        return Ok((0, 0, String::new(), 0));
    }
    if offset >= total {
        offset = total.saturating_sub(BODY_PAGE as u64);
    }
    let back = offset.saturating_sub(3);
    std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(back))
        .map_err(|err| format!("could not read the response: {err}"))?;
    let want = (offset - back) as usize + BODY_PAGE + 3;
    let mut buf = vec![0u8; want];
    let mut got = 0;
    while got < buf.len() {
        match std::io::Read::read(&mut file, &mut buf[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(format!("could not read the response: {err}")),
        }
    }
    buf.truncate(got);
    let (start, next, text) = page_from_bytes(&buf, offset - back);
    Ok((back + start, back + next, text, total))
}

/// One full-body search hit together with the page to load and UTF-16 indices in that page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct FindHit {
    offset: u64,
    end: u64,
    page_offset: u64,
    char_index: u32,
    char_end: u32,
}

enum FindSource {
    File(std::path::PathBuf),
    Memory(Vec<u8>),
}

/// Search the full response body off the main thread so multi-GB bodies never freeze the window.
#[tauri::command]
async fn response_find(
    state: State<'_, AppState>,
    id: String,
    pattern: String,
    case_sensitive: bool,
    from: u64,
    backwards: bool,
) -> CmdResult<Option<FindHit>> {
    let source = resolve_find_source(&state, &id)?;
    drop(state);
    tauri::async_runtime::spawn_blocking(move || {
        find_in_source(&source, &pattern, case_sensitive, from, backwards)
    })
    .await
    .map_err(|err| format!("search task failed: {err}"))?
}

fn resolve_find_source(state: &AppState, id: &str) -> CmdResult<FindSource> {
    let doc = response_doc(state, id)?;
    missing_body(&doc)?;
    if let Some(path) = &doc.body_path
        && std::path::Path::new(path).is_file()
    {
        return Ok(FindSource::File(std::path::PathBuf::from(path)));
    }
    let bytes = state.engine.response_body(&doc);
    if doc.bytes > 0 && bytes.is_empty() {
        return Err("The full response body is missing. Send the request again.".into());
    }
    Ok(FindSource::Memory(bytes))
}

fn compile_find_regex(pattern: &str, case_sensitive: bool) -> CmdResult<regex::bytes::Regex> {
    regex::bytes::RegexBuilder::new(pattern)
        .case_insensitive(!case_sensitive)
        .multi_line(true)
        .size_limit(FIND_REGEX_SIZE_LIMIT)
        .build()
        .map_err(|_| "That search pattern isn't supported for the full response.".to_string())
}

fn find_in_source(
    source: &FindSource,
    pattern: &str,
    case_sensitive: bool,
    from: u64,
    backwards: bool,
) -> CmdResult<Option<FindHit>> {
    if pattern.is_empty() {
        return Ok(None);
    }
    let re = compile_find_regex(pattern, case_sensitive)?;
    let found = match source {
        FindSource::Memory(bytes) => {
            if backwards {
                scan_bytes_backward(bytes, &re, from, FIND_CHUNK, FIND_OVERLAP)
            } else {
                scan_bytes_forward(bytes, &re, from)
            }
        }
        FindSource::File(path) => {
            if backwards {
                scan_file_backward(path, &re, from, FIND_CHUNK, FIND_OVERLAP)?
            } else {
                scan_file_forward(path, &re, from, FIND_CHUNK, FIND_OVERLAP)?
            }
        }
    };
    let Some((hit_start, hit_end)) = found else {
        return Ok(None);
    };
    build_find_hit(source, hit_start, hit_end).map(Some)
}

fn scan_bytes_forward(bytes: &[u8], re: &regex::bytes::Regex, from: u64) -> Option<(u64, u64)> {
    let total = bytes.len() as u64;
    if from >= total {
        return None;
    }
    re.find_at(bytes, from as usize)
        .map(|m| (m.start() as u64, m.end() as u64))
}

/// Find the last match in `buf` whose start is `>= win_start` and whose end is `<= win_end`.
/// `buf` starts at absolute byte offset `buf_start` (with optional context bytes around
/// `[win_start, win_end)` so `^`, `$` and `\b` anchors inspect neighboring bytes).
fn last_match_in_window(
    buf: &[u8],
    buf_start: u64,
    win_start: u64,
    win_end: u64,
    re: &regex::bytes::Regex,
) -> Option<(u64, u64)> {
    let local_limit = ((win_end - buf_start) as usize).min(buf.len());
    let mut pos = (win_start - buf_start) as usize;
    let mut best = None;
    while pos <= local_limit {
        let Some(m) = re.find_at(buf, pos) else {
            break;
        };
        if m.start() > local_limit {
            break;
        }
        if m.end() <= local_limit {
            best = Some((buf_start + m.start() as u64, buf_start + m.end() as u64));
            pos = if m.end() > m.start() {
                m.end()
            } else {
                m.end() + 1
            };
            continue;
        }
        // Match started inside the window but ran past `win_end` (typical of greedy
        // `\S+` / `.+` / `a+`). Re-match once on the window slice so the longest hit
        // that ends at or before `local_limit` is taken in one step. Stepping
        // `pos = m.start() + 1` on the full buffer is O(n^2) per 1 MiB window.
        //
        // Truncating to `local_limit` drops `$` / `\b` look-around context at
        // `win_end`: the extra bytes after the window are no longer visible.
        if let Some(inner) = re.find_at(&buf[..local_limit], m.start()) {
            best = Some((
                buf_start + inner.start() as u64,
                buf_start + inner.end() as u64,
            ));
            pos = if inner.end() > inner.start() {
                inner.end()
            } else {
                inner.end() + 1
            };
        } else {
            // No match in this window is contained in `..=local_limit` at or after
            // `m.start()`; later starts cannot succeed either.
            break;
        }
    }
    best
}

fn scan_bytes_backward(
    bytes: &[u8],
    re: &regex::bytes::Regex,
    from: u64,
    chunk_size: usize,
    overlap: usize,
) -> Option<(u64, u64)> {
    let total = bytes.len() as u64;
    let mut win_end = from.min(total);
    if win_end == 0 {
        return None;
    }
    while win_end > 0 {
        let win_start = win_end.saturating_sub(chunk_size as u64);
        let buf_start = win_start.saturating_sub(4);
        let buf_end = (win_end + 4).min(total);
        let buf = &bytes[buf_start as usize..buf_end as usize];
        let best = last_match_in_window(buf, buf_start, win_start, win_end, re);
        if win_start == 0 {
            return best;
        }
        let next_win_end = (win_start + overlap as u64).min(win_end - 1);
        if let Some((start, end)) = best
            && (start >= win_start + 4 || end > next_win_end)
        {
            return Some((start, end));
        }
        win_end = next_win_end;
    }
    None
}

fn read_up_to(file: &mut std::fs::File, buf: &mut Vec<u8>, max_bytes: usize) -> CmdResult<bool> {
    let start_len = buf.len();
    buf.resize(start_len + max_bytes, 0);
    let mut got = 0;
    let mut eof = false;
    while got < max_bytes {
        match std::io::Read::read(file, &mut buf[start_len + got..start_len + max_bytes]) {
            Ok(0) => {
                eof = true;
                break;
            }
            Ok(n) => got += n,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(format!("could not read the response: {err}")),
        }
    }
    buf.truncate(start_len + got);
    Ok(eof)
}

fn scan_file_forward(
    path: &std::path::Path,
    re: &regex::bytes::Regex,
    from: u64,
    chunk_size: usize,
    overlap: usize,
) -> CmdResult<Option<(u64, u64)>> {
    let mut file =
        std::fs::File::open(path).map_err(|err| format!("could not read the response: {err}"))?;
    let total = file
        .metadata()
        .map_err(|err| format!("could not read the response: {err}"))?
        .len();
    if from >= total {
        return Ok(None);
    }

    let mut search_from = from;
    let mut buf_start = search_from.saturating_sub(4);
    std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(buf_start))
        .map_err(|err| format!("could not read the response: {err}"))?;
    let mut buf = Vec::with_capacity(chunk_size + 4);

    loop {
        let target_end = (search_from + chunk_size as u64).min(total);
        let cur_end = buf_start + buf.len() as u64;
        let need = target_end.saturating_sub(cur_end) as usize;
        let eof = if need > 0 {
            read_up_to(&mut file, &mut buf, need)?
        } else {
            false
        };
        let buf_end = buf_start + buf.len() as u64;
        let reached_end = eof || buf_end >= total;

        let local_start = (search_from - buf_start) as usize;
        let next_search_from = buf_end.saturating_sub(overlap as u64).max(search_from + 1);
        if local_start <= buf.len()
            && let Some(m) = re.find_at(&buf, local_start)
        {
            let abs_start = buf_start + m.start() as u64;
            let abs_end = buf_start + m.end() as u64;
            if reached_end || abs_end + 4 <= buf_end || abs_start < next_search_from {
                return Ok(Some((abs_start, abs_end)));
            }
        }

        if reached_end {
            return Ok(None);
        }

        let next_buf_start = next_search_from.saturating_sub(4);
        if next_buf_start > buf_start {
            let drop_len = (next_buf_start - buf_start) as usize;
            if drop_len >= buf.len() {
                buf.clear();
                std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(next_buf_start))
                    .map_err(|err| format!("could not read the response: {err}"))?;
            } else {
                buf.drain(..drop_len);
            }
            buf_start = next_buf_start;
        }
        search_from = next_search_from;
    }
}

fn scan_file_backward(
    path: &std::path::Path,
    re: &regex::bytes::Regex,
    from: u64,
    chunk_size: usize,
    overlap: usize,
) -> CmdResult<Option<(u64, u64)>> {
    let mut file =
        std::fs::File::open(path).map_err(|err| format!("could not read the response: {err}"))?;
    let total = file
        .metadata()
        .map_err(|err| format!("could not read the response: {err}"))?
        .len();
    let mut win_end = from.min(total);
    if win_end == 0 {
        return Ok(None);
    }

    let mut buf = Vec::with_capacity(chunk_size + 8);
    while win_end > 0 {
        let win_start = win_end.saturating_sub(chunk_size as u64);
        let buf_start = win_start.saturating_sub(4);
        let buf_end = (win_end + 4).min(total);
        buf.clear();
        std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(buf_start))
            .map_err(|err| format!("could not read the response: {err}"))?;
        read_up_to(&mut file, &mut buf, (buf_end - buf_start) as usize)?;
        let actual_win_end = win_end.min(buf_start + buf.len() as u64);
        let best = if win_start <= actual_win_end {
            last_match_in_window(&buf, buf_start, win_start, actual_win_end, re)
        } else {
            None
        };
        if win_start == 0 {
            return Ok(best);
        }
        let next_win_end = (win_start + overlap as u64).min(win_end - 1);
        if let Some((start, end)) = best
            && (start >= win_start + 4 || end > next_win_end)
        {
            return Ok(Some((start, end)));
        }
        win_end = next_win_end;
    }
    Ok(None)
}

fn find_page(source: &FindSource, offset: u64) -> CmdResult<(u64, u64, String)> {
    match source {
        FindSource::File(path) => {
            let (start, next, text, _total) = read_page_file(path, offset)?;
            Ok((start, next, text))
        }
        FindSource::Memory(bytes) => Ok(page_from_bytes(bytes, offset)),
    }
}

fn utf16_offset(text: &str, byte_offset: usize) -> u32 {
    let mut boundary = byte_offset.min(text.len());
    while boundary > 0 && !text.is_char_boundary(boundary) {
        boundary -= 1;
    }
    text[..boundary].encode_utf16().count() as u32
}

fn page_char_range(start: u64, next: u64, text: &str, hit_start: u64, hit_end: u64) -> (u32, u32) {
    let text_utf16_len = text.encode_utf16().count() as u32;
    let page_bytes = next.saturating_sub(start) as usize;
    if page_bytes == text.len() {
        let rel_start = hit_start.saturating_sub(start) as usize;
        let rel_end = hit_end.min(next).saturating_sub(start) as usize;
        (utf16_offset(text, rel_start), utf16_offset(text, rel_end))
    } else {
        // `lossy_prefix` replaced one leading invalid byte with U+FFFD.
        let char_index = if hit_start <= start {
            0
        } else {
            text_utf16_len
        };
        let char_end = if hit_end <= start { 0 } else { text_utf16_len };
        (char_index, char_end)
    }
}

fn build_find_hit(source: &FindSource, hit_start: u64, hit_end: u64) -> CmdResult<FindHit> {
    let first = find_page(source, hit_start.saturating_sub(FIND_PAGE_CONTEXT))?;
    let (page_offset, next, text) = if hit_start >= first.0 && hit_start < first.1 {
        first
    } else {
        find_page(source, hit_start)?
    };
    let (char_index, char_end) = page_char_range(page_offset, next, &text, hit_start, hit_end);
    Ok(FindHit {
        offset: hit_start,
        end: hit_end,
        page_offset,
        char_index,
        char_end,
    })
}

/// Open an image body in the default app. Text bodies are read with `response_slice`.
#[tauri::command]
fn response_open(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    let doc = response_doc(&state, &id)?;
    missing_body(&doc)?;
    let path = if let Some(stored) = &doc.body_path
        && std::path::Path::new(stored).is_file()
    {
        let ext = std::path::Path::new(stored)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");
        if ext == lsock_engine::body_extension(&doc.content_type) {
            stored.clone()
        } else {
            sync::copy_download(&download_name(&doc), std::path::Path::new(stored))?
        }
    } else {
        let bytes = state.engine.response_body(&doc);
        if doc.bytes > 0 && bytes.is_empty() {
            return Err("The full response body is missing. Send the request again.".into());
        }
        sync::write_download(&download_name(&doc), &bytes)?
    };
    open_file(&path)?;
    Ok(path)
}

fn open_file(path: &str) -> CmdResult<()> {
    let mut cmd = if cfg!(target_os = "macos") {
        let mut c = std::process::Command::new("open");
        c.arg(path);
        c
    } else if cfg!(target_os = "windows") {
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "start", "", path]);
        c
    } else {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(path);
        c
    };
    let status = cmd
        .status()
        .map_err(|err| format!("could not open the response: {err}"))?;
    if !status.success() {
        return Err(format!("could not open the response ({status})"));
    }
    Ok(())
}

/// Full response text, only when it is small enough to put on the clipboard.
#[tauri::command]
fn response_copy_text(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    const COPY_LIMIT: u64 = 1024 * 1024;
    let doc = response_doc(&state, &id)?;
    missing_body(&doc)?;
    if doc.bytes > COPY_LIMIT {
        return Err(format!(
            "This response is {}, which is too large to put on the clipboard. Save a copy and open that file.",
            human_size(doc.bytes)
        ));
    }
    let bytes = state.engine.response_body(&doc);
    if doc.bytes > 0 && bytes.is_empty() {
        return Err("The full response body is missing. Send the request again.".into());
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[tauri::command]
fn response_clear(state: State<'_, AppState>, request_id: String) -> CmdResult<()> {
    let docs = state.engine.responses(&request_id).map_err(e)?;
    for doc in &docs {
        if let Some(path) = &doc.body_path {
            let _ = std::fs::remove_file(path);
        }
    }
    state
        .engine
        .store
        .batch(|tx| {
            for doc in &docs {
                tx.delete(doc.id())?;
            }
            Ok(())
        })
        .map_err(e)
}

// ------------------------------------------------------------------ environments

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnvList {
    base: Doc<Environment>,
    subs: Vec<Doc<Environment>>,
    active_id: Option<String>,
}

#[tauri::command]
fn env_list(state: State<'_, AppState>, workspace_id: String) -> CmdResult<EnvList> {
    let ws = state
        .engine
        .store
        .get::<Workspace>(&workspace_id)
        .map_err(e)?;
    Ok(EnvList {
        base: state.engine.base_environment(&workspace_id).map_err(e)?,
        subs: state.engine.sub_environments(&workspace_id).map_err(e)?,
        active_id: ws.active_environment_id.clone(),
    })
}

#[tauri::command]
fn env_create(
    state: State<'_, AppState>,
    workspace_id: String,
    name: String,
) -> CmdResult<Doc<Environment>> {
    let base = state.engine.base_environment(&workspace_id).map_err(e)?;
    state
        .engine
        .store
        .insert(
            Some(base.id()),
            Environment {
                name,
                ..Default::default()
            },
        )
        .map_err(e)
}

#[tauri::command]
fn env_update(state: State<'_, AppState>, doc: Doc<Environment>) -> CmdResult<Doc<Environment>> {
    // secret values are (re)encrypted before they reach the database
    state.engine.update_environment(&doc).map_err(e)
}

#[tauri::command]
fn env_set_active(
    state: State<'_, AppState>,
    workspace_id: String,
    env_id: Option<String>,
) -> CmdResult<()> {
    let mut ws = state
        .engine
        .store
        .get::<Workspace>(&workspace_id)
        .map_err(e)?;
    ws.active_environment_id = env_id;
    state.engine.store.update(&ws).map(|_| ()).map_err(e)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    rendered: Option<String>,
    error: Option<String>,
    refs: Vec<lsock_templating::VarRef>,
}

#[tauri::command]
fn render_preview(state: State<'_, AppState>, id: String, text: String) -> CmdResult<Preview> {
    let (r, refs) = state.engine.preview(&id, &text).map_err(e)?;
    Ok(match r {
        Ok(s) => Preview {
            rendered: Some(s),
            error: None,
            refs,
        },
        Err(err) => Preview {
            rendered: None,
            error: Some(err.to_string()),
            refs,
        },
    })
}

#[derive(Serialize)]
struct VarInfo {
    name: String,
    value: Value,
    source: String,
}

#[tauri::command]
fn context_vars(state: State<'_, AppState>, id: String) -> CmdResult<Vec<VarInfo>> {
    let ctx = state.engine.context(&id).map_err(e)?;
    Ok(ctx
        .vars
        .iter()
        .map(|(k, v)| VarInfo {
            name: k.clone(),
            value: v.clone(),
            source: ctx.sources.get(k).cloned().unwrap_or_default(),
        })
        .collect())
}

#[tauri::command]
fn cookies_get(state: State<'_, AppState>, workspace_id: String) -> CmdResult<Doc<CookieJar>> {
    state.engine.cookie_jar(&workspace_id).map_err(e)
}

#[tauri::command]
fn cookies_update(state: State<'_, AppState>, doc: Doc<CookieJar>) -> CmdResult<Doc<CookieJar>> {
    state.engine.store.update(&doc).map_err(e)
}

#[tauri::command]
fn settings_get(state: State<'_, AppState>) -> CmdResult<Doc<Settings>> {
    state.engine.store.settings().map_err(e)
}

#[tauri::command]
fn settings_update(state: State<'_, AppState>, doc: Doc<Settings>) -> CmdResult<Doc<Settings>> {
    state.engine.store.update(&doc).map_err(e)
}

// ------------------------------------------------------------------ MCP

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct McpStatus {
    connected: bool,
    server: Option<InitializeResult>,
    session_id: Option<String>,
}

#[tauri::command]
async fn mcp_connect<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppState>,
    server_id: String,
) -> CmdResult<McpStatus> {
    if let Some(old) = state.mcp.lock().await.remove(&server_id) {
        old.close().await;
    }
    let opts = state
        .engine
        .mcp_connect_options(&server_id)
        .await
        .map_err(e)?;
    let log = state.log_for(&server_id);
    let mut rx = log.subscribe();
    let sid = server_id.clone();
    let app2 = app.clone();
    tokio::spawn(async move {
        while let Ok(entry) = rx.recv().await {
            let _ = app2.emit("mcp-log", json!({ "serverId": sid, "entry": entry }));
        }
    });
    let client = Client::connect_with_log(opts, log).await.map_err(e)?;
    let status = McpStatus {
        connected: true,
        server: Some(client.server().clone()),
        session_id: client.session_id(),
    };
    state.mcp.lock().await.insert(server_id, Arc::new(client));
    Ok(status)
}

#[tauri::command]
async fn mcp_disconnect(state: State<'_, AppState>, server_id: String) -> CmdResult<()> {
    if let Some(c) = state.mcp.lock().await.remove(&server_id) {
        c.close().await;
    }
    Ok(())
}

#[tauri::command]
async fn mcp_status(state: State<'_, AppState>, server_id: String) -> CmdResult<McpStatus> {
    Ok(match state.mcp.lock().await.get(&server_id) {
        Some(c) => McpStatus {
            connected: true,
            server: Some(c.server().clone()),
            session_id: c.session_id(),
        },
        None => McpStatus {
            connected: false,
            server: None,
            session_id: None,
        },
    })
}

async fn client(state: &AppState, server_id: &str) -> CmdResult<Arc<Client>> {
    state
        .mcp
        .lock()
        .await
        .get(server_id)
        .cloned()
        .ok_or_else(|| "Not connected — press Connect first".to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolView {
    #[serde(flatten)]
    tool: Tool,
    display_name: String,
    /// Read / Create / Update / Delete and where it came from; absent when unknown.
    action: Option<lsock_mcp::action::Classified>,
    params: Vec<ParamRow>,
    output_params: Vec<ParamRow>,
    example: Value,
}

/// Have the server's AI provider label tools it has not labelled yet. Returns how
/// many tools were sent (0 when the server has no provider set or all are cached).
#[tauri::command]
async fn mcp_classify_tools(state: State<'_, AppState>, server_id: String) -> CmdResult<usize> {
    let c = client(&state, &server_id).await?;
    let tools = c.list_tools().await.map_err(e)?.items;
    state
        .engine
        .mcp_classify_tools(&server_id, &tools)
        .await
        .map_err(e)
}

#[tauri::command]
async fn mcp_list(state: State<'_, AppState>, server_id: String, kind: String) -> CmdResult<Value> {
    let c = client(&state, &server_id).await?;
    let out = match kind.as_str() {
        "tools" => {
            let l = c.list_tools().await.map_err(e)?;
            let actions = state
                .engine
                .mcp_tool_actions(&server_id, &l.items)
                .map_err(e)?;
            let items: Vec<ToolView> = l
                .items
                .into_iter()
                .map(|t| ToolView {
                    display_name: t.display_name().to_string(),
                    action: actions.get(&t.name).copied(),
                    params: schema::param_rows(&t.input_schema),
                    output_params: t
                        .output_schema
                        .as_ref()
                        .map(schema::param_rows)
                        .unwrap_or_default(),
                    example: schema::example_args(&t.input_schema),
                    tool: t,
                })
                .collect();
            json!({ "items": items, "pages": l.pages, "elapsedMs": l.elapsed_ms })
        }
        "resources" => serde_json::to_value(c.list_resources().await.map_err(e)?).map_err(e)?,
        "templates" => {
            serde_json::to_value(c.list_resource_templates().await.map_err(e)?).map_err(e)?
        }
        "prompts" => serde_json::to_value(c.list_prompts().await.map_err(e)?).map_err(e)?,
        other => return Err(format!("unknown list kind {other}")),
    };
    Ok(out)
}

#[tauri::command]
async fn mcp_call_tool(
    state: State<'_, AppState>,
    server_id: String,
    name: String,
    args: Value,
) -> CmdResult<Value> {
    let c = client(&state, &server_id).await?;
    let t = std::time::Instant::now();
    let r = c.call_tool(&name, args).await.map_err(e)?;
    Ok(json!({ "result": r, "latencyMs": t.elapsed().as_secs_f64() * 1000.0 }))
}

#[tauri::command]
async fn mcp_read_resource(
    state: State<'_, AppState>,
    server_id: String,
    uri: String,
) -> CmdResult<Value> {
    client(&state, &server_id)
        .await?
        .read_resource(&uri)
        .await
        .map_err(e)
}

#[tauri::command]
async fn mcp_get_prompt(
    state: State<'_, AppState>,
    server_id: String,
    name: String,
    args: Value,
) -> CmdResult<Value> {
    client(&state, &server_id)
        .await?
        .get_prompt(&name, args)
        .await
        .map_err(e)
}

#[tauri::command]
async fn mcp_ping(state: State<'_, AppState>, server_id: String) -> CmdResult<f64> {
    client(&state, &server_id).await?.ping().await.map_err(e)
}

#[tauri::command]
fn mcp_validate(schema: Value, args: Value) -> Vec<String> {
    schema::validate(&schema, &args)
}

#[tauri::command]
fn mcp_log(state: State<'_, AppState>, server_id: String) -> Vec<LogEntry> {
    state.log_for(&server_id).entries()
}

#[tauri::command]
fn mcp_log_clear(state: State<'_, AppState>, server_id: String) {
    state.log_for(&server_id).clear();
}

#[tauri::command]
async fn mcp_notifications(
    state: State<'_, AppState>,
    server_id: String,
) -> CmdResult<Vec<Notification>> {
    Ok(match state.mcp.lock().await.get(&server_id) {
        Some(c) => c.notifications(),
        None => vec![],
    })
}

// ------------------------------------------------------------------ runner

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunRequest {
    /// Client-chosen id so events can't arrive before the UI knows it.
    run_id: Option<String>,
    request_ids: Vec<String>,
    iterations: u32,
    delay_ms: u64,
    bail: bool,
    /// CSV or JSON data file contents.
    data_text: Option<String>,
}

#[tauri::command]
async fn runner_start<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppState>,
    run: RunRequest,
) -> CmdResult<String> {
    let data = match run.data_text.as_deref().filter(|t| !t.trim().is_empty()) {
        Some(t) => lsock_runner::parse_data(t).map_err(e)?,
        None => vec![],
    };
    if run.request_ids.is_empty() {
        return Err("Select at least one request to run".into());
    }
    let run_id = run
        .run_id
        .clone()
        .filter(|r| !r.is_empty())
        .unwrap_or_else(|| lsock_core::new_id("run"));
    let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
    state.runs.lock().unwrap().insert(
        run_id.clone(),
        RunSlot {
            cancel: cancel.clone(),
            summary: None,
        },
    );
    let opts = lsock_runner::RunOptions {
        iterations: run.iterations.max(1),
        delay_ms: run.delay_ms,
        data,
        bail: run.bail,
        cancel: Some(cancel),
        ..Default::default()
    };
    let engine = state.engine.clone();
    let id = run_id.clone();
    tauri::async_runtime::spawn(async move {
        let summary = lsock_runner::run(&engine, &run.request_ids, &opts, |ev| {
            let _ = app.emit("runner-event", json!({ "runId": id, "event": ev }));
        })
        .await;
        if let Some(state) = app.try_state::<AppState>()
            && let Some(slot) = state.runs.lock().unwrap().get_mut(&id)
        {
            slot.summary = Some(summary);
        }
    });
    Ok(run_id)
}

#[tauri::command]
fn runner_cancel(state: State<'_, AppState>, run_id: String) {
    if let Some(slot) = state.runs.lock().unwrap().get(&run_id) {
        slot.cancel.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Write a finished run's report to `dir` (default: Downloads) and return the path.
#[tauri::command]
fn runner_export(
    state: State<'_, AppState>,
    run_id: String,
    reporter: String,
    dir: Option<String>,
) -> CmdResult<String> {
    let runs = state.runs.lock().unwrap();
    let summary = runs
        .get(&run_id)
        .and_then(|s| s.summary.as_ref())
        .ok_or("The run has not finished yet")?;
    let text = lsock_runner::report::render(summary, &reporter).ok_or("Unknown report format")?;
    let ext = match reporter.as_str() {
        "junit" => "xml",
        "json" => "json",
        _ => "txt",
    };
    let home = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .unwrap_or_default();
    let dir = match dir {
        Some(d) => std::path::PathBuf::from(d),
        None => [home.join("Downloads"), home.clone()]
            .into_iter()
            .find(|d| d.is_dir())
            .unwrap_or(home),
    };
    let stamp = chrono_like_stamp();
    let path = dir.join(format!("logic-socket-run-{stamp}.{ext}"));
    std::fs::write(&path, text).map_err(e)?;
    Ok(path.to_string_lossy().into_owned())
}

fn chrono_like_stamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    secs.to_string()
}

// ------------------------------------------------------------------ app

fn seed_if_empty(engine: &Engine) -> lsock_core::store::Result<()> {
    if !engine.store.all_of::<Workspace>()?.is_empty() {
        return Ok(());
    }
    let ws = engine.store.insert(
        None,
        Workspace {
            name: "My Collection".into(),
            ..Default::default()
        },
    )?;
    let mut base =
        engine
            .base_environment(ws.id())
            .map_err(|_| lsock_core::StoreError::NotFound {
                kind: "Environment",
                id: "base".into(),
            })?;
    base.data
        .insert("base_url".into(), "https://httpbin.org".into());
    engine.store.update(&base)?;
    let folder = engine.store.insert(
        Some(ws.id()),
        Folder {
            name: "Examples".into(),
            ..Default::default()
        },
    )?;
    engine.store.insert(
        Some(folder.id()),
        Request {
            name: "Get JSON".into(),
            url: "${base_url}/json".into(),
            ..Default::default()
        },
    )?;
    engine.store.insert(
        Some(folder.id()),
        Request {
            name: "Post body".into(),
            method: "POST".into(),
            url: "${base_url}/post".into(),
            body: lsock_core::Body {
                mime_type: Some(lsock_core::mime::JSON.into()),
                text: Some("{\n  \"id\": \"{% uuid 'v4' %}\",\n  \"hello\": \"world\"\n}".into()),
                ..Default::default()
            },
            ..Default::default()
        },
    )?;
    Ok(())
}

/// Every event the backend emits to the UI (the dev web bridge forwards these).
pub const APP_EVENTS: &[&str] = &[
    "db-changed",
    "mcp-log",
    "runner-event",
    "llm-event",
    "rt-event",
    "grpc-event",
];

/// Register state, events and commands. Shared by `run` and the IPC tests.
pub fn build<R: tauri::Runtime>(builder: tauri::Builder<R>, engine: Engine) -> tauri::Builder<R> {
    builder
        .manage(AppState {
            engine: engine.clone(),
            mcp: Mutex::default(),
            logs: Default::default(),
            runs: Default::default(),
            ai_runs: Default::default(),
            rt: Default::default(),
            grpc_schemas: Default::default(),
            grpc_calls: Default::default(),
        })
        .invoke_handler(tauri::generate_handler![
            tree_get,
            workspace_list,
            workspace_create,
            workspace_update,
            workspace_delete,
            doc_get,
            item_delete,
            item_rename,
            item_move,
            item_duplicate,
            request_create,
            request_update,
            folder_create,
            folder_update,
            mcp_server_create,
            mcp_server_update,
            curl_parse,
            request_send,
            graphql_query,
            response_list,
            response_get,
            response_save,
            response_open,
            response_slice,
            response_find,
            response_copy_text,
            response_clear,
            env_list,
            env_create,
            env_update,
            env_set_active,
            render_preview,
            context_vars,
            cookies_get,
            cookies_update,
            settings_get,
            settings_update,
            mcp_connect,
            mcp_disconnect,
            mcp_status,
            mcp_list,
            mcp_call_tool,
            mcp_read_resource,
            mcp_get_prompt,
            mcp_ping,
            mcp_validate,
            mcp_log,
            mcp_log_clear,
            mcp_notifications,
            runner_start,
            runner_cancel,
            runner_export,
            ai::llm_provider_list,
            ai::llm_provider_create,
            ai::llm_provider_update,
            ai::llm_provider_delete,
            ai::llm_provider_set_key,
            ai::llm_models,
            ai::llm_request_create,
            ai::llm_request_update,
            ai::llm_runs,
            ai::llm_run_start,
            ai::llm_approve,
            ai::llm_cancel,
            rt::rt_create,
            rt::rt_update,
            rt::rt_connect,
            rt::rt_status,
            rt::rt_send,
            rt::rt_disconnect,
            rt::rt_log,
            auth::oauth2_status,
            auth::oauth2_authorize,
            auth::oauth2_clear,
            auth::oauth2_reveal,
            auth::oauth2_submit_callback,
            auth::mcp_oauth_sign_in,
            mcp_classify_tools,
            grpc::proto_file_list,
            grpc::proto_file_create,
            grpc::proto_file_update,
            grpc::grpc_create,
            grpc::grpc_update,
            grpc::grpc_methods,
            grpc::grpc_invoke,
            grpc::grpc_stream_start,
            grpc::grpc_send,
            grpc::grpc_commit,
            grpc::grpc_cancel,
            grpc::grpc_log,
            sync::import_preview,
            sync::import_apply,
            sync::fetch_text,
            sync::export_workspace,
            sync::save_to_downloads,
            sync::reveal_path,
            sync::code_targets,
            sync::code_generate,
            sync::mcp_code_generate,
            sync::env_set_var,
            sync::env_reveal,
            sync::vault_status,
            sync::vault_export_key,
            sync::vault_import_key,
            sync::vault_reset,
            sync::git_repo_list,
            sync::git_default_dir,
            sync::git_open,
            sync::git_clone,
            sync::git_repo_update,
            sync::git_set_token,
            sync::git_remove,
            sync::git_link,
            sync::git_unlink,
            sync::git_status,
            sync::git_diff,
            sync::git_commit,
            sync::git_pull,
            sync::git_push,
            sync::git_resolve,
            sync::git_abort_merge,
            sync::git_discard,
            sync::git_log,
            sync::git_branches,
            sync::git_checkout,
        ])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Forward database changes to the UI as `db-changed` (keeps every view in sync).
/// Called right after building, so it doesn't depend on the event loop starting.
pub fn connect_events<R: tauri::Runtime>(app: &tauri::App<R>) {
    let handle = app.handle().clone();
    app.state::<AppState>()
        .engine
        .store
        .subscribe(move |changes| {
            let _ = handle.emit("db-changed", changes);
        });
}

pub fn run() {
    let engine = Engine::open(lsock_engine::default_data_dir())
        .expect("could not open the logic-socket database");
    let _ = seed_if_empty(&engine);
    let app = build(tauri::Builder::default(), engine)
        .build(tauri::generate_context!())
        .expect("error while building logic-socket");
    connect_events(&app);
    app.run(|_, _| {});
}

#[cfg(test)]
mod ipc_tests;

#[cfg(test)]
mod response_display {
    use base64::Engine as _;

    use super::{
        BODY_PAGE, DISPLAY_BODY_LIMIT, DISPLAY_IMAGE_LIMIT, page_from_bytes, read_page_file, view,
    };
    use lsock_core::{Doc, Meta, Response};
    use lsock_engine::Engine;

    fn doc_with_body(bytes: &[u8], content_type: &str) -> Doc<Response> {
        Doc {
            meta: Meta {
                id: "res_1".into(),
                kind: "Response".into(),
                parent_id: None,
                sort_key: 0.0,
                created: 1,
                modified: 1,
            },
            body: Response {
                content_type: content_type.into(),
                body_b64: Some(base64::engine::general_purpose::STANDARD.encode(bytes)),
                bytes: bytes.len() as u64,
                ..Response::default()
            },
        }
    }

    #[test]
    fn display_cap_large_json_is_a_short_slice() {
        let engine = Engine::in_memory();
        let payload = vec![b'{'; DISPLAY_BODY_LIMIT + 50];
        let shown = view(&engine, doc_with_body(&payload, "application/json"));
        assert!(shown.body_truncated);
        assert!(shown.body_text.len() <= DISPLAY_BODY_LIMIT);
        assert!(shown.body_image.is_none());
        assert!(shown.doc.body_b64.is_none());
    }

    #[test]
    fn display_cap_small_json_is_complete() {
        let engine = Engine::in_memory();
        let shown = view(
            &engine,
            doc_with_body(br#"{"ok":true}"#, "application/json"),
        );
        assert!(!shown.body_truncated);
        assert_eq!(shown.body_text, r#"{"ok":true}"#);
        assert!(shown.body_image.is_none());
    }

    #[test]
    fn display_cap_large_image_is_not_sent_to_the_window() {
        let engine = Engine::in_memory();
        let payload = vec![0u8; DISPLAY_IMAGE_LIMIT + 1];
        let shown = view(&engine, doc_with_body(&payload, "image/png"));
        assert!(shown.body_truncated);
        assert!(shown.body_text.is_empty());
        assert!(shown.body_image.is_none());
    }

    #[test]
    fn display_cap_image_over_the_text_cap_still_previews() {
        let engine = Engine::in_memory();
        let payload = vec![1u8; DISPLAY_BODY_LIMIT + 10];
        let shown = view(&engine, doc_with_body(&payload, "image/png"));
        assert!(shown.body_truncated);
        assert!(shown.body_text.is_empty());
        assert!(shown.body_image.is_some());
    }

    #[test]
    fn page_keeps_a_character_that_would_split() {
        let mut bytes = vec![b'a'; BODY_PAGE - 1];
        bytes.extend_from_slice("é".as_bytes());
        let (start, next, text) = page_from_bytes(&bytes, 0);
        assert_eq!(start, 0);
        assert_eq!(next, (BODY_PAGE - 1) as u64);
        assert!(text.chars().all(|c| c == 'a'));
        let (start, next, text) = page_from_bytes(&bytes, next);
        assert_eq!(start, (BODY_PAGE - 1) as u64);
        assert_eq!(text, "é");
        assert_eq!(next, bytes.len() as u64);
    }

    #[test]
    fn page_at_the_end_is_the_last_part() {
        let bytes = vec![b'x'; BODY_PAGE + 20];
        let (start, next, text) = page_from_bytes(&bytes, bytes.len() as u64);
        assert_eq!(start, 20);
        assert_eq!(next, bytes.len() as u64);
        assert_eq!(text.len(), BODY_PAGE);
        assert!(text.chars().all(|c| c == 'x'));
    }

    #[test]
    fn page_from_a_file_reads_one_part_then_the_end() {
        let mut bytes = vec![b'b'; BODY_PAGE + 10];
        bytes.extend_from_slice("é".as_bytes());
        let path = std::env::temp_dir().join(format!("lsock-page-{}", std::process::id()));
        std::fs::write(&path, &bytes).unwrap();
        let (start, next, text, total) = read_page_file(&path, 0).unwrap();
        assert_eq!(total, bytes.len() as u64);
        assert_eq!(start, 0);
        assert_eq!(next, BODY_PAGE as u64);
        assert_eq!(text.len(), BODY_PAGE);
        let (start, next, text, _) = read_page_file(&path, bytes.len() as u64).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(next, bytes.len() as u64);
        assert!(start < next);
        assert!(text.ends_with('é'));
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;

    use base64::Engine as _;
    use lsock_core::Response;
    use lsock_engine::Engine;
    use serde_json::{Value, json};
    use tauri::WebviewWindowBuilder;
    use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder, mock_context, noop_assets};
    use tauri::webview::InvokeRequest;

    use super::{
        AppState, BODY_PAGE, FIND_CHUNK, FindSource, build, connect_events, find_in_source,
    };
    use tauri::Manager as _;

    struct FindHarness {
        app: tauri::App<tauri::test::MockRuntime>,
        w: tauri::WebviewWindow<tauri::test::MockRuntime>,
    }

    impl FindHarness {
        fn new() -> Self {
            let app = build(mock_builder(), Engine::in_memory())
                .build(mock_context(noop_assets()))
                .unwrap();
            connect_events(&app);
            let w = WebviewWindowBuilder::new(&app, "main", Default::default())
                .build()
                .unwrap();
            Self { app, w }
        }

        fn insert_memory_response(&self, bytes: &[u8]) -> String {
            let doc = self
                .app
                .state::<AppState>()
                .engine
                .store
                .insert(
                    None,
                    Response {
                        content_type: "text/plain".into(),
                        body_b64: Some(base64::engine::general_purpose::STANDARD.encode(bytes)),
                        bytes: bytes.len() as u64,
                        ..Response::default()
                    },
                )
                .unwrap();
            doc.meta.id
        }

        fn insert_file_response(&self, path: &std::path::Path, bytes_len: u64) -> String {
            let doc = self
                .app
                .state::<AppState>()
                .engine
                .store
                .insert(
                    None,
                    Response {
                        content_type: "text/plain".into(),
                        body_path: Some(path.to_string_lossy().into_owned()),
                        bytes: bytes_len,
                        ..Response::default()
                    },
                )
                .unwrap();
            doc.meta.id
        }

        fn call(&self, cmd: &str, args: Value) -> Result<Value, Value> {
            get_ipc_response(
                &self.w,
                InvokeRequest {
                    cmd: cmd.into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: "tauri://localhost".parse().unwrap(),
                    body: tauri::ipc::InvokeBody::Json(args),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|b| b.deserialize::<Value>().unwrap())
        }

        fn ok(&self, cmd: &str, args: Value) -> Value {
            self.call(cmd, args)
                .unwrap_or_else(|e| panic!("{cmd} failed: {e}"))
        }
    }

    fn utf16_slice(text: &str, start: u32, end: u32) -> String {
        let units: Vec<u16> = text.encode_utf16().collect();
        String::from_utf16(&units[start as usize..end as usize]).unwrap()
    }

    #[test]
    fn response_find_forward_backward_memory_and_file() {
        // 1. In-memory forward and backward find (through the async Tauri command).
        let h = FindHarness::new();
        let mem_body = b"alpha needle beta needle gamma needle delta";
        let mem_id = h.insert_memory_response(mem_body);

        let first = h.ok(
            "response_find",
            json!({
                "id": mem_id,
                "pattern": "needle",
                "caseSensitive": true,
                "from": 0,
                "backwards": false,
            }),
        );
        assert_eq!(first["offset"], 6);
        assert_eq!(first["end"], 12);

        let second = h.ok(
            "response_find",
            json!({
                "id": mem_id,
                "pattern": "needle",
                "caseSensitive": true,
                "from": 12,
                "backwards": false,
            }),
        );
        assert_eq!(second["offset"], 18);
        assert_eq!(second["end"], 24);

        let third = h.ok(
            "response_find",
            json!({
                "id": mem_id,
                "pattern": "needle",
                "caseSensitive": true,
                "from": 24,
                "backwards": false,
            }),
        );
        assert_eq!(third["offset"], 31);
        assert_eq!(third["end"], 37);

        let none_after = h.ok(
            "response_find",
            json!({
                "id": mem_id,
                "pattern": "needle",
                "caseSensitive": true,
                "from": 37,
                "backwards": false,
            }),
        );
        assert!(none_after.is_null());

        let back_last = h.ok(
            "response_find",
            json!({
                "id": mem_id,
                "pattern": "needle",
                "caseSensitive": true,
                "from": mem_body.len(),
                "backwards": true,
            }),
        );
        assert_eq!(back_last["offset"], 31);
        assert_eq!(back_last["end"], 37);

        let back_mid = h.ok(
            "response_find",
            json!({
                "id": mem_id,
                "pattern": "needle",
                "caseSensitive": true,
                "from": 31,
                "backwards": true,
            }),
        );
        assert_eq!(back_mid["offset"], 18);
        assert_eq!(back_mid["end"], 24);

        let back_first = h.ok(
            "response_find",
            json!({
                "id": mem_id,
                "pattern": "needle",
                "caseSensitive": true,
                "from": 18,
                "backwards": true,
            }),
        );
        assert_eq!(back_first["offset"], 6);
        assert_eq!(back_first["end"], 12);

        let back_none = h.ok(
            "response_find",
            json!({
                "id": mem_id,
                "pattern": "needle",
                "caseSensitive": true,
                "from": 6,
                "backwards": true,
            }),
        );
        assert!(back_none.is_null());

        // 2. Temp file larger than 2 * FIND_CHUNK: forward and backward across chunks via IPC.
        let total = FIND_CHUNK * 2 + 128 * 1024;
        let mut file_bytes = vec![b'a'; total];
        let pos1 = 500usize;
        let pos2 = FIND_CHUNK + 20_000;
        let pos3 = FIND_CHUNK * 2 + 100_000;
        file_bytes[pos1..pos1 + 6].copy_from_slice(b"MARKER");
        file_bytes[pos2..pos2 + 6].copy_from_slice(b"MARKER");
        file_bytes[pos3..pos3 + 6].copy_from_slice(b"MARKER");

        let mut tmp = tempfile::NamedTempFile::new().unwrap();
        tmp.write_all(&file_bytes).unwrap();
        tmp.flush().unwrap();
        let file_id = h.insert_file_response(tmp.path(), file_bytes.len() as u64);

        let f1 = h.ok(
            "response_find",
            json!({
                "id": file_id,
                "pattern": "MARKER",
                "caseSensitive": true,
                "from": 0,
                "backwards": false,
            }),
        );
        assert_eq!(f1["offset"], pos1 as u64);
        assert_eq!(f1["end"], (pos1 + 6) as u64);

        let f2 = h.ok(
            "response_find",
            json!({
                "id": file_id,
                "pattern": "MARKER",
                "caseSensitive": true,
                "from": pos1 + 6,
                "backwards": false,
            }),
        );
        assert_eq!(f2["offset"], pos2 as u64);
        assert_eq!(f2["end"], (pos2 + 6) as u64);

        let f3 = h.ok(
            "response_find",
            json!({
                "id": file_id,
                "pattern": "MARKER",
                "caseSensitive": true,
                "from": pos2 + 6,
                "backwards": false,
            }),
        );
        assert_eq!(f3["offset"], pos3 as u64);
        assert_eq!(f3["end"], (pos3 + 6) as u64);

        let f_none = h.ok(
            "response_find",
            json!({
                "id": file_id,
                "pattern": "MARKER",
                "caseSensitive": true,
                "from": pos3 + 6,
                "backwards": false,
            }),
        );
        assert!(f_none.is_null());

        // Backward walk across chunks from EOF.
        let b3 = h.ok(
            "response_find",
            json!({
                "id": file_id,
                "pattern": "MARKER",
                "caseSensitive": true,
                "from": total,
                "backwards": true,
            }),
        );
        assert_eq!(b3["offset"], pos3 as u64);

        let b2 = h.ok(
            "response_find",
            json!({
                "id": file_id,
                "pattern": "MARKER",
                "caseSensitive": true,
                "from": pos3,
                "backwards": true,
            }),
        );
        assert_eq!(b2["offset"], pos2 as u64);

        let b1 = h.ok(
            "response_find",
            json!({
                "id": file_id,
                "pattern": "MARKER",
                "caseSensitive": true,
                "from": pos2,
                "backwards": true,
            }),
        );
        assert_eq!(b1["offset"], pos1 as u64);

        let b_none = h.ok(
            "response_find",
            json!({
                "id": file_id,
                "pattern": "MARKER",
                "caseSensitive": true,
                "from": pos1,
                "backwards": true,
            }),
        );
        assert!(b_none.is_null());
    }

    #[test]
    fn response_find_chunk_boundary_multibyte_and_errors() {
        // 1. Match straddling a chunk boundary in a file > 2 * FIND_CHUNK (forward & backward).
        let total = FIND_CHUNK * 2 + 64 * 1024;
        let mut bytes = vec![b'x'; total];
        let straddle_word = "héllo";
        let straddle_bytes = straddle_word.as_bytes(); // 6 bytes: h + \xc3\xa9 + llo
        // Place "héllo" right across the first FIND_CHUNK boundary so `é` itself straddles it.
        let fwd_boundary = FIND_CHUNK - 2;
        bytes[fwd_boundary..fwd_boundary + straddle_bytes.len()].copy_from_slice(straddle_bytes);
        // Also place one across the backward chunk boundary `total - FIND_CHUNK`.
        let bwd_boundary = total - FIND_CHUNK - 2;
        bytes[bwd_boundary..bwd_boundary + straddle_bytes.len()].copy_from_slice(straddle_bytes);

        let mut tmp = tempfile::NamedTempFile::new().unwrap();
        tmp.write_all(&bytes).unwrap();
        tmp.flush().unwrap();
        let file_source = FindSource::File(tmp.path().to_path_buf());

        // Forward find across FIND_CHUNK boundary.
        let hit_fwd = find_in_source(&file_source, "héllo", true, 0, false)
            .unwrap()
            .expect("should find match straddling forward chunk boundary");
        assert_eq!(hit_fwd.offset, fwd_boundary as u64);
        assert_eq!(hit_fwd.end, (fwd_boundary + straddle_bytes.len()) as u64);
        assert_eq!(
            std::str::from_utf8(&bytes[hit_fwd.offset as usize..hit_fwd.end as usize]),
            Ok("héllo")
        );

        // Backward find across backward chunk boundary (`total - FIND_CHUNK`).
        let hit_bwd = find_in_source(&file_source, "héllo", true, total as u64, true)
            .unwrap()
            .expect("should find match straddling backward chunk boundary");
        assert_eq!(hit_bwd.offset, bwd_boundary as u64);
        assert_eq!(hit_bwd.end, (bwd_boundary + straddle_bytes.len()) as u64);
        assert_eq!(
            std::str::from_utf8(&bytes[hit_bwd.offset as usize..hit_bwd.end as usize]),
            Ok("héllo")
        );

        // 2. Multibyte UTF-8 (`héllo` + 4-byte emoji) gives offsets on character boundaries.
        let utf8_text = "😀café héllo world";
        let mem_source = FindSource::Memory(utf8_text.as_bytes().to_vec());
        let mb_hit = find_in_source(&mem_source, "héllo", true, 0, false)
            .unwrap()
            .expect("should find héllo");
        assert!(utf8_text.is_char_boundary(mb_hit.offset as usize));
        assert!(utf8_text.is_char_boundary(mb_hit.end as usize));
        assert_eq!(
            &utf8_text[mb_hit.offset as usize..mb_hit.end as usize],
            "héllo"
        );
        assert_eq!(mb_hit.end - mb_hit.offset, 6);
        assert_eq!(mb_hit.char_end - mb_hit.char_index, 5);

        // 3. `from` at or past the end returns None (memory and file).
        let mem_len = utf8_text.len() as u64;
        assert_eq!(
            find_in_source(&mem_source, "héllo", true, mem_len, false).unwrap(),
            None
        );
        assert_eq!(
            find_in_source(&mem_source, "héllo", true, mem_len + 100, false).unwrap(),
            None
        );
        assert_eq!(
            find_in_source(&file_source, "héllo", true, total as u64, false).unwrap(),
            None
        );
        assert_eq!(
            find_in_source(&file_source, "héllo", true, total as u64 + 500, false).unwrap(),
            None
        );
        assert_eq!(
            find_in_source(&mem_source, "héllo", true, 0, true).unwrap(),
            None
        );
        assert_eq!(
            find_in_source(&file_source, "héllo", true, 0, true).unwrap(),
            None
        );

        // 4. Invalid regex pattern (and unsupported lookbehind) returns Err.
        let err = find_in_source(&mem_source, "(unclosed", true, 0, false).unwrap_err();
        assert_eq!(
            err,
            "That search pattern isn't supported for the full response."
        );
        let lookbehind_err = find_in_source(&file_source, "(?<=a)b", true, 0, false).unwrap_err();
        assert_eq!(
            lookbehind_err,
            "That search pattern isn't supported for the full response."
        );

        // 5. Case-insensitive flag works (ASCII and Unicode).
        assert_eq!(
            find_in_source(&mem_source, "HÉLLO", true, 0, false).unwrap(),
            None
        );
        let ci_hit = find_in_source(&mem_source, "HÉLLO", false, 0, false)
            .unwrap()
            .expect("case-insensitive search should match héllo");
        assert_eq!(ci_hit.offset, mb_hit.offset);
        assert_eq!(ci_hit.end, mb_hit.end);

        let ci_file_hit = find_in_source(&file_source, "HÉLLO", false, 0, false)
            .unwrap()
            .expect("case-insensitive file search should match héllo");
        assert_eq!(ci_file_hit.offset, fwd_boundary as u64);

        // 6. Missing body error matches `response_slice` (both missing file and empty inline body).
        let h = FindHarness::new();
        let missing_path = std::env::temp_dir().join("lsock-definitely-missing-body-file.bin");
        let _ = std::fs::remove_file(&missing_path);
        let missing_file_id = h.insert_file_response(&missing_path, 42);
        let err_file = h
            .call(
                "response_find",
                json!({
                    "id": missing_file_id,
                    "pattern": "x",
                    "caseSensitive": true,
                    "from": 0,
                    "backwards": false,
                }),
            )
            .unwrap_err();
        assert!(
            err_file
                .as_str()
                .unwrap_or("")
                .contains("The full response is not on disk")
        );

        let missing_inline_doc = h
            .app
            .state::<AppState>()
            .engine
            .store
            .insert(
                None,
                Response {
                    content_type: "text/plain".into(),
                    body_b64: None,
                    body_path: None,
                    bytes: 42,
                    ..Response::default()
                },
            )
            .unwrap();
        let err_inline = h
            .call(
                "response_find",
                json!({
                    "id": missing_inline_doc.meta.id,
                    "pattern": "x",
                    "caseSensitive": true,
                    "from": 0,
                    "backwards": false,
                }),
            )
            .unwrap_err();
        assert_eq!(
            err_inline.as_str().unwrap_or(""),
            "The full response body is missing. Send the request again."
        );
    }

    #[test]
    fn response_find_char_index_matches_slice() {
        let h = FindHarness::new();

        // Helper verifying FindHit's pageOffset/charIndex/charEnd agree with response_slice.
        let assert_agrees =
            |id: &str, pattern: &str, from: u64, backwards: bool, expected: &str| {
                let hit = h.ok(
                    "response_find",
                    json!({
                        "id": id,
                        "pattern": pattern,
                        "caseSensitive": true,
                        "from": from,
                        "backwards": backwards,
                    }),
                );
                assert!(!hit.is_null(), "expected match for {pattern}");
                let page_offset = hit["pageOffset"].as_u64().unwrap();
                let char_index = hit["charIndex"].as_u64().unwrap() as u32;
                let char_end = hit["charEnd"].as_u64().unwrap() as u32;
                let page = h.ok("response_slice", json!({ "id": id, "offset": page_offset }));
                assert_eq!(page["offset"].as_u64().unwrap(), page_offset);
                let text = page["text"].as_str().unwrap();
                assert_eq!(utf16_slice(text, char_index, char_end), expected);
                hit
            };

        // 1. Plain body with multibyte UTF-8 & 4-byte emoji before the hit (memory and file).
        let mut plain = String::new();
        for _ in 0..100 {
            plain.push_str("😀é");
        }
        plain.push_str("FINDME_héllo_end");
        let plain_bytes = plain.as_bytes();
        let plain_mem_id = h.insert_memory_response(plain_bytes);
        assert_agrees(&plain_mem_id, "FINDME_héllo", 0, false, "FINDME_héllo");

        let mut plain_file = tempfile::NamedTempFile::new().unwrap();
        plain_file.write_all(plain_bytes).unwrap();
        plain_file.flush().unwrap();
        let plain_file_id = h.insert_file_response(plain_file.path(), plain_bytes.len() as u64);
        assert_agrees(&plain_file_id, "FINDME_héllo", 0, false, "FINDME_héllo");

        // 2. Body with an invalid UTF-8 byte between `hit.offset - 256` and `hit.offset`
        //    (exercises the fallback to `page_offset = hit.offset`).
        let mut bad = vec![b'a'; 120];
        bad.push(0xFF); // invalid UTF-8 byte cuts the first page at offset 120
        bad.extend_from_slice(b"middle_bytes_");
        let bad_hit_offset = bad.len() as u64;
        bad.extend_from_slice("héllo_after_bad".as_bytes());
        bad.extend_from_slice(&vec![b'z'; 300]);

        let bad_mem_id = h.insert_memory_response(&bad);
        let hit_mem = assert_agrees(&bad_mem_id, "héllo_after_bad", 0, false, "héllo_after_bad");
        assert_eq!(hit_mem["pageOffset"].as_u64().unwrap(), bad_hit_offset);
        assert_eq!(hit_mem["charIndex"].as_u64().unwrap(), 0);

        let mut bad_file = tempfile::NamedTempFile::new().unwrap();
        bad_file.write_all(&bad).unwrap();
        bad_file.flush().unwrap();
        let bad_file_id = h.insert_file_response(bad_file.path(), bad.len() as u64);
        let hit_file = assert_agrees(&bad_file_id, "héllo_after_bad", 0, false, "héllo_after_bad");
        assert_eq!(hit_file["pageOffset"].as_u64().unwrap(), bad_hit_offset);
        assert_eq!(hit_file["charIndex"].as_u64().unwrap(), 0);

        // 3. Hit in the last 96 KB (`BODY_PAGE`) of a body larger than `BODY_PAGE`,
        //    with multibyte characters around `hit.offset - 256` to exercise `char_start` snapping.
        let mut large = vec![b'a'; BODY_PAGE + 4096];
        // Put multibyte characters across the context window ~256 bytes before the hit.
        let ctx_pos = BODY_PAGE + 3500;
        let ctx = "é😀".repeat(60);
        large[ctx_pos..ctx_pos + ctx.len()].copy_from_slice(ctx.as_bytes());
        let tail_hit_pos = BODY_PAGE + 3950;
        let tail_needle = "TAIL_héllo_HIT";
        large[tail_hit_pos..tail_hit_pos + tail_needle.len()]
            .copy_from_slice(tail_needle.as_bytes());

        let large_mem_id = h.insert_memory_response(&large);
        let tail_mem_hit = assert_agrees(&large_mem_id, tail_needle, 0, false, tail_needle);
        assert_eq!(
            tail_mem_hit["offset"].as_u64().unwrap(),
            tail_hit_pos as u64
        );

        let mut large_file = tempfile::NamedTempFile::new().unwrap();
        large_file.write_all(&large).unwrap();
        large_file.flush().unwrap();
        let large_file_id = h.insert_file_response(large_file.path(), large.len() as u64);
        let tail_file_hit = assert_agrees(&large_file_id, tail_needle, 0, false, tail_needle);
        assert_eq!(
            tail_file_hit["offset"].as_u64().unwrap(),
            tail_hit_pos as u64
        );

        // 4. Match running past the end of BODY_PAGE clamps charEnd to the page's UTF-16 length.
        let long_run = vec![b'q'; BODY_PAGE + 500];
        let long_id = h.insert_memory_response(&long_run);
        let long_hit = h.ok(
            "response_find",
            json!({
                "id": long_id,
                "pattern": "q+",
                "caseSensitive": true,
                "from": 0,
                "backwards": false,
            }),
        );
        let long_page = h.ok(
            "response_slice",
            json!({ "id": long_id, "offset": long_hit["pageOffset"] }),
        );
        let long_text = long_page["text"].as_str().unwrap();
        assert_eq!(long_hit["charIndex"].as_u64().unwrap(), 0);
        assert_eq!(
            long_hit["charEnd"].as_u64().unwrap(),
            long_text.encode_utf16().count() as u64
        );
    }

    #[test]
    fn response_find_backward_greedy_run_is_bounded() {
        // Backward `\S+` over a temp file > 2 * FIND_CHUNK of one no-whitespace run,
        // `from` mid-body. Must return a hit ending at or before `from` in bounded
        // time (the old last_match_in_window retry was O(n^2) per window).
        let total = FIND_CHUNK * 2 + 128 * 1024;
        let bytes = vec![b'A'; total];
        let mut tmp = tempfile::NamedTempFile::new().unwrap();
        tmp.write_all(&bytes).unwrap();
        tmp.flush().unwrap();
        let file_source = FindSource::File(tmp.path().to_path_buf());
        let from = (FIND_CHUNK + 50_000) as u64;
        let started = std::time::Instant::now();
        let hit = find_in_source(&file_source, r"\S+", true, from, true)
            .unwrap()
            .expect("greedy backward find should hit the run ending at `from`");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "backward greedy scan took {:?}, expected bounded time",
            started.elapsed()
        );
        assert!(hit.end <= from, "hit.end={} > from={}", hit.end, from);
        assert!(hit.offset < hit.end);
        assert_eq!(hit.end, from);
    }
}
