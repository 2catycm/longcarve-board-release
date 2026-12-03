//! 论文 PDF 预览。只读 BOARD.md 的 `papers:` 白名单，不改卡片、时间线或配置。

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use axum::Json as AxJson;
use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, header};
use axum::response::Response;
use serde_json::{Value as Json, json};
use serde_yaml::Value as Yaml;

use crate::board;
use crate::handlers::{AppError, AppState};
use crate::model::split_frontmatter;

#[derive(Debug, Clone, PartialEq, Eq)]
struct PaperDoc {
    label: String,
    path: String,
}

fn yaml_text(value: Option<&Yaml>) -> String {
    match value {
        Some(Yaml::String(s)) => s.trim().to_string(),
        Some(Yaml::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn parse_papers(frontmatter: &str) -> Vec<PaperDoc> {
    let root = match serde_yaml::from_str::<Yaml>(frontmatter) {
        Ok(Yaml::Mapping(root)) => root,
        _ => return Vec::new(),
    };
    let entries = match root
        .get(&Yaml::String("papers".to_string()))
        .and_then(Yaml::as_sequence)
    {
        Some(entries) => entries,
        None => return Vec::new(),
    };
    entries
        .iter()
        .filter_map(Yaml::as_mapping)
        .filter_map(|entry| {
            let path = yaml_text(entry.get(&Yaml::String("path".to_string())));
            if path.is_empty() {
                return None;
            }
            let fallback = Path::new(&path)
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_else(|| path.clone());
            let label = yaml_text(entry.get(&Yaml::String("label".to_string())));
            Some(PaperDoc {
                label: if label.is_empty() { fallback } else { label },
                path,
            })
        })
        .collect()
}

fn configured_papers(cards_dir: &Path) -> Vec<PaperDoc> {
    let text = match std::fs::read_to_string(board::board_md_path(cards_dir)) {
        Ok(text) => text,
        Err(_) => return Vec::new(),
    };
    match split_frontmatter(&text) {
        Some((frontmatter, _)) => parse_papers(&frontmatter),
        None => Vec::new(),
    }
}

fn absolute_path(repo_root: &Path, configured: &str) -> Result<PathBuf, AppError> {
    let path = Path::new(configured);
    if path.is_absolute()
        || path.components().any(|part| {
            matches!(
                part,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(AppError::new(
            422,
            format!("papers 路径必须相对仓库根且不能包含 '..': {configured}"),
        ));
    }
    Ok(repo_root.join(path))
}

pub(crate) fn ensure_same_origin(headers: &HeaderMap) -> Result<(), AppError> {
    let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    else {
        return Ok(());
    };
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let origin_host = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
        .and_then(|rest| rest.split('/').next())
        .unwrap_or_default();
    if origin_host.is_empty() || host.is_empty() || !origin_host.eq_ignore_ascii_case(host) {
        return Err(AppError::new(403, "论文 PDF 仅允许同源读取"));
    }
    Ok(())
}

fn modified_seconds(metadata: &std::fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

/// 白名单内的论文路径 -> 规范化绝对路径。`..`、绝对路径、逃逸出仓库的路径一律拒绝。
pub(crate) fn resolve_declared(state: &AppState, requested: &str) -> Result<PathBuf, AppError> {
    let declared = configured_papers(&state.store.cards_dir)
        .into_iter()
        .any(|paper| paper.path == requested);
    if !declared {
        return Err(AppError::new(
            403,
            format!("该路径未在 BOARD.md 的 papers: 中声明，拒绝访问: {requested}"),
        ));
    }
    let repo_root = crate::repo_root();
    let absolute = absolute_path(&repo_root, requested)?;
    let canonical_root = std::fs::canonicalize(&repo_root)
        .map_err(|error| AppError::new(500, format!("解析仓库根失败: {error}")))?;
    let canonical = std::fs::canonicalize(&absolute)
        .map_err(|error| AppError::new(404, format!("读 {} 失败: {error}", absolute.display())))?;
    if !canonical.starts_with(&canonical_root) {
        return Err(AppError::new(403, "论文路径不能逃逸出论文仓库"));
    }
    Ok(canonical)
}

fn page_cache() -> &'static Mutex<HashMap<String, Arc<Vec<u8>>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<Vec<u8>>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn page_count_cache() -> &'static Mutex<HashMap<String, u32>> {
    static CACHE: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// `pdfinfo` 的 "Pages:" 行。失败时返回 0，前端退回"未知页数"模式。
fn pdf_pages(path: &Path) -> u32 {
    let Ok(metadata) = std::fs::metadata(path) else {
        return 0;
    };
    let key = format!("{}|{}", path.display(), modified_seconds(&metadata));
    if let Some(hit) = page_count_cache().lock().unwrap().get(&key) {
        return *hit;
    }
    let count = std::process::Command::new("pdfinfo")
        .arg(path)
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| {
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .find_map(|line| line.trim().strip_prefix("Pages:").map(str::trim).map(str::to_string))
                .and_then(|value| value.parse::<u32>().ok())
        })
        .unwrap_or(0);
    page_count_cache().lock().unwrap().insert(key, count);
    count
}

/// GET /api/papers —— 列出 BOARD.md 声明的论文产物及其编译元数据。
pub async fn list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<AxJson<Json>, AppError> {
    ensure_same_origin(&headers)?;
    let repo_root = crate::repo_root();
    let papers = configured_papers(&state.store.cards_dir)
        .iter()
        .map(|paper| {
            let absolute = absolute_path(&repo_root, &paper.path)?;
            let metadata = std::fs::metadata(&absolute)
                .ok()
                .filter(|meta| meta.is_file());
            Ok(json!({
                "label": paper.label,
                "path": paper.path,
                "abs": absolute.to_string_lossy(),
                "exists": metadata.is_some(),
                "size": metadata.as_ref().map(std::fs::Metadata::len).unwrap_or(0),
                "mtime": metadata.as_ref().map(modified_seconds).unwrap_or(0),
                "pages": if metadata.is_some() { pdf_pages(&absolute) } else { 0 },
            }))
        })
        .collect::<Result<Vec<_>, AppError>>()?;
    Ok(AxJson(json!({
        "papers": papers,
        "repo_root": repo_root.to_string_lossy(),
        "board_md": board::board_md_path(&state.store.cards_dir).to_string_lossy(),
    })))
}

/// GET /api/papers/file?path=... —— 仅返回白名单内文件，拒绝任意路径读取。
pub async fn file(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    ensure_same_origin(&headers)?;
    let requested = query.get("path").map(String::as_str).unwrap_or("").trim();
    if requested.is_empty() {
        return Err(AppError::new(422, "缺少 path 参数"));
    }
    let declared = configured_papers(&state.store.cards_dir)
        .into_iter()
        .any(|paper| paper.path == requested);
    if !declared {
        return Err(AppError::new(
            403,
            "该路径未在 BOARD.md 的 papers: 中声明，拒绝访问",
        ));
    }
    let repo_root = crate::repo_root();
    let absolute = absolute_path(&repo_root, requested)?;
    let canonical_root = std::fs::canonicalize(&repo_root)
        .map_err(|error| AppError::new(500, format!("解析仓库根失败: {error}")))?;
    let canonical = std::fs::canonicalize(&absolute)
        .map_err(|error| AppError::new(404, format!("读 {} 失败: {error}", absolute.display())))?;
    if !canonical.starts_with(&canonical_root) {
        return Err(AppError::new(403, "论文路径不能逃逸出论文仓库"));
    }
    if canonical
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("pdf"))
        != Some(true)
    {
        return Err(AppError::new(415, "论文预览仅支持 PDF 文件"));
    }
    let metadata = tokio::fs::metadata(&canonical)
        .await
        .map_err(|error| AppError::new(404, format!("读 {} 失败: {error}", canonical.display())))?;
    if !metadata.is_file() {
        return Err(AppError::new(404, "论文路径不是普通文件"));
    }
    if metadata.len() > 100 * 1024 * 1024 {
        return Err(AppError::new(
            413,
            "PDF 超过 100 MB 预览上限，请直接打开文件",
        ));
    }
    let bytes = tokio::fs::read(&canonical)
        .await
        .map_err(|error| AppError::new(404, format!("读 {} 失败: {error}", canonical.display())))?;
    let mut response = Response::new(Body::from(bytes));
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/pdf"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-cache"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        header::HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}

/// GET /api/papers/page?path=...&page=N&dpi=96 —— 单页 PNG。
///
/// 图片模式比 iframe 内嵌 PDF 更适合"看着某一页给 AI 提问题"：
/// 页面是普通 `<img>`，可以复制到剪贴板，也可以只截这一页。
pub async fn page_image(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    ensure_same_origin(&headers)?;
    let requested = query.get("path").map(String::as_str).unwrap_or("").trim();
    if requested.is_empty() {
        return Err(AppError::new(422, "缺少 path 参数"));
    }
    let page: u32 = query
        .get("page")
        .and_then(|value| value.trim().parse().ok())
        .ok_or_else(|| AppError::new(422, "缺少 page 参数（从 1 起）"))?;
    if page == 0 {
        return Err(AppError::new(422, "page 从 1 开始"));
    }
    let dpi: u32 = query
        .get("dpi")
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or(110)
        .clamp(48, 220);

    let absolute = resolve_declared(&state, requested)?;
    let metadata = std::fs::metadata(&absolute)
        .map_err(|error| AppError::new(404, format!("读 {} 失败: {error}", absolute.display())))?;
    let key = format!(
        "{}|{}|{page}|{dpi}",
        absolute.display(),
        modified_seconds(&metadata)
    );
    if let Some(hit) = page_cache().lock().unwrap().get(&key) {
        return Ok(png_response(hit.clone()));
    }

    // pdftocairo 能把 PNG 写到 stdout（输出名给 `-`），pdftoppm 做不到。
    let out = tokio::task::spawn_blocking(move || {
        std::process::Command::new("pdftocairo")
            .args([
                "-png",
                "-f",
                &page.to_string(),
                "-l",
                &page.to_string(),
                "-r",
                &dpi.to_string(),
                "-singlefile",
            ])
            .arg(&absolute)
            .arg("-")
            .output()
    })
    .await
    .map_err(|error| AppError::new(500, format!("渲染任务失败: {error}")))?
    .map_err(|error| {
        AppError::new(
            503,
            format!("单页渲染需要 poppler 的 pdftocairo，本机没找到: {error}"),
        )
    })?;
    if !out.status.success() {
        return Err(AppError::new(
            500,
            format!(
                "pdftocairo 渲染失败: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }
    if out.stdout.is_empty() {
        return Err(AppError::new(404, format!("第 {page} 页不存在")));
    }

    let bytes = Arc::new(out.stdout);
    {
        let mut cache = page_cache().lock().unwrap();
        if cache.len() > 96 {
            cache.clear();
        }
        cache.insert(key, bytes.clone());
    }
    Ok(png_response(bytes))
}

fn png_response(bytes: Arc<Vec<u8>>) -> Response {
    let mut response = Response::new(Body::from((*bytes).clone()));
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("image/png"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("private, max-age=300"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        header::HeaderValue::from_static("nosniff"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_labels_and_filename_fallback() {
        let papers = parse_papers(
            "title: Demo\npapers:\n  - label: 主稿\n    path: output/main.pdf\n  - path: output/appendix.pdf\n",
        );
        assert_eq!(
            papers,
            vec![
                PaperDoc {
                    label: "主稿".into(),
                    path: "output/main.pdf".into()
                },
                PaperDoc {
                    label: "appendix.pdf".into(),
                    path: "output/appendix.pdf".into()
                },
            ]
        );
    }

    #[test]
    fn ignores_missing_or_malformed_entries() {
        assert!(parse_papers("title: Demo\n").is_empty());
        assert!(parse_papers("papers: [\n").is_empty());
        assert!(parse_papers("papers:\n  - label: 缺路径\n  - path: ''\n").is_empty());
    }

    #[test]
    fn rejects_paths_outside_repository() {
        let root = Path::new("/repo");
        assert!(absolute_path(root, "/etc/passwd").is_err());
        assert!(absolute_path(root, "../outside.pdf").is_err());
        assert!(absolute_path(root, "output/../../outside.pdf").is_err());
        assert_eq!(
            absolute_path(root, "output/main.pdf").ok(),
            Some(PathBuf::from("/repo/output/main.pdf"))
        );
    }

    #[test]
    fn origin_must_match_host_when_present() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::HOST,
            header::HeaderValue::from_static("board.example"),
        );
        assert!(ensure_same_origin(&headers).is_ok());
        headers.insert(
            header::ORIGIN,
            header::HeaderValue::from_static("https://board.example"),
        );
        assert!(ensure_same_origin(&headers).is_ok());
        headers.insert(
            header::ORIGIN,
            header::HeaderValue::from_static("https://attacker.example"),
        );
        assert!(ensure_same_origin(&headers).is_err());
    }
}
