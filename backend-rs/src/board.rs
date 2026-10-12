//! 看板自身的配置 —— 来自 `<cards_dir>/../BOARD.md`。
//!
//! 为什么不是环境变量: 标题、阶段、来源排序都是**给人看给人改**的东西,
//! 写在 markdown 里,人和第一次接手的 agent 都知道怎么打开;也不用在
//! 每个 entrypoint 里重新导出一遍 `VITE_BOARD_TITLE` 这类只有内行才知道的开关。
//!
//! 文件缺失、没有 frontmatter、YAML 写坏,三种情况都回退到默认值 ——
//! 配置错了不该让看板起不来。

use serde_json::{json, Value as Json};
use serde_yaml::Value as Yaml;
use std::path::{Path, PathBuf};

use crate::model::{split_frontmatter, DEFAULT_ORIGIN_PRIORITY, VALID_ORIGIN};

pub const DEFAULT_TITLE: &str = "雕龍簡 · LongCarve Board";

/// BOARD.md `related:` 的一项。path 相对仓库根(含 external_input 软链路径)。
#[derive(Clone)]
pub struct RelatedRepo {
    pub name: String,
    pub path: String,
}

/// BOARD.md `papers:` 的一项 —— 论文产物 PDF。label 给人看,path 相对仓库根。
#[derive(Clone)]
pub struct PaperDoc {
    pub label: String,
    pub path: String,
}

pub struct BoardConfig {
    pub title: String,
    pub subtitle: String,
    /// 执行书里"仓库:"那一行的项目名。没配就用 title。
    pub repo_label: String,
    /// /api/next 的并列打破顺序(越靠前越先被推出来)。
    pub origin_priority: Vec<String>,
    /// 本项目允许使用的来源取值词表(BOARD.md 的 `origins:`)。
    /// 缺省是内置的那几档;项目要自定义这套词就在 BOARD.md 里全列出来。
    pub origins: Vec<String>,
    /// 判定"这是别人论文里的编号"的额外关键词 —— 属于项目语料,不属于代码。
    pub external_terms: Vec<String>,
    /// 关联项目(联邦): BOARD.md 的 `related:`。每项是 name + path(相对仓库根,
    /// 通常指向 external_input 下的软链)。看板据此发现并内嵌/跳转兄弟项目的看板。
    pub related: Vec<RelatedRepo>,
    /// 论文产物 PDF: BOARD.md 的 `papers:`。每项 label + path(相对仓库根)。
    /// 「论文」面板据此渲染 PDF 供协作者审阅批注。
    pub papers: Vec<PaperDoc>,
    /// BOARD.md 的正文: 给人和 agent 看的看板说明。
    pub intro: String,
    pub path: PathBuf,
    pub exists: bool,
    /// frontmatter 存在但 YAML 解析失败 —— 值还是默认值,得让人知道。
    pub frontmatter_broken: bool,
}

pub fn board_md_path(cards_dir: &Path) -> PathBuf {
    cards_dir.parent().unwrap_or(cards_dir).join("BOARD.md")
}

fn yaml_str(m: &serde_yaml::Mapping, k: &str) -> Option<String> {
    match m.get(&Yaml::String(k.to_string()))? {
        Yaml::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Yaml::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn yaml_list(m: &serde_yaml::Mapping, k: &str) -> Option<Vec<String>> {
    let seq = m.get(&Yaml::String(k.to_string()))?.as_sequence()?;
    Some(seq.iter().filter_map(|v| v.as_str()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect())
}

/// 解析 BOARD.md 的 `papers:` —— 映射序列,每项取 label/path。
fn parse_papers(m: &serde_yaml::Mapping) -> Vec<PaperDoc> {
    let seq = match m.get(&Yaml::String("papers".to_string())).and_then(|v| v.as_sequence()) {
        Some(s) => s,
        None => return Vec::new(),
    };
    let mut out = Vec::new();
    for item in seq {
        let im = match item.as_mapping() {
            Some(im) => im,
            None => continue,
        };
        let label = yaml_str(im, "label").unwrap_or_default();
        let path = yaml_str(im, "path").unwrap_or_default();
        if path.is_empty() {
            continue;
        }
        // label 缺省用文件名
        let label = if label.is_empty() {
            std::path::Path::new(&path).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| path.clone())
        } else {
            label
        };
        out.push(PaperDoc { label, path });
    }
    out
}

/// 解析 BOARD.md 的 `related:` —— 一个映射序列,每项取 name/path 两字段。
/// 两者缺一(或为空)就跳过那一项: 配错一条关联不该让整块配置失效。
fn parse_related(m: &serde_yaml::Mapping) -> Vec<RelatedRepo> {
    let seq = match m.get(&Yaml::String("related".to_string())).and_then(|v| v.as_sequence()) {
        Some(s) => s,
        None => return Vec::new(),
    };
    let mut out = Vec::new();
    for item in seq {
        let im = match item.as_mapping() {
            Some(im) => im,
            None => continue,
        };
        let name = yaml_str(im, "name").unwrap_or_default();
        let path = yaml_str(im, "path").unwrap_or_default();
        if name.is_empty() || path.is_empty() {
            continue;
        }
        out.push(RelatedRepo { name, path });
    }
    out
}

pub fn load(cards_dir: &Path) -> BoardConfig {
    let path = board_md_path(cards_dir);
    let mut cfg = BoardConfig {
        title: DEFAULT_TITLE.to_string(),
        subtitle: String::new(),
        repo_label: String::new(),
        origin_priority: DEFAULT_ORIGIN_PRIORITY.iter().map(|s| s.to_string()).collect(),
        origins: VALID_ORIGIN.iter().map(|s| s.to_string()).collect(),
        external_terms: Vec::new(),
        related: Vec::new(),
        papers: Vec::new(),
        intro: String::new(),
        path,
        exists: false,
        frontmatter_broken: false,
    };
    let text = match std::fs::read_to_string(&cfg.path) {
        Ok(t) => t,
        Err(_) => return cfg,
    };
    cfg.exists = true;

    match split_frontmatter(&text) {
        None => {
            // 没有 frontmatter 也能当纯说明文档用
            cfg.intro = text.trim_matches('\n').to_string();
        }
        Some((fm, body)) => {
            cfg.intro = body;
            match serde_yaml::from_str::<Yaml>(&fm) {
                Ok(Yaml::Mapping(m)) => {
                    if let Some(v) = yaml_str(&m, "title") {
                        cfg.title = v;
                    }
                    if let Some(v) = yaml_str(&m, "subtitle") {
                        cfg.subtitle = v;
                    }
                    if let Some(v) = yaml_str(&m, "repo_label") {
                        cfg.repo_label = v;
                    }
                    if let Some(v) = yaml_list(&m, "external_terms") {
                        cfg.external_terms = v;
                    }
                    cfg.related = parse_related(&m);
                    cfg.papers = parse_papers(&m);
                    if let Some(order) = yaml_list(&m, "origin_priority") {
                        // 只认合法取值;漏写的接在后面,不会因为少写一个就排序不稳定
                        let kept: Vec<String> =
                            order.into_iter().filter(|o| VALID_ORIGIN.contains(&o.as_str())).collect();
                        let mut prio = kept.clone();
                        for d in DEFAULT_ORIGIN_PRIORITY {
                            if !kept.iter().any(|k| k == d) {
                                prio.push(d.to_string());
                            }
                        }
                        cfg.origin_priority = prio;
                    }
                }
                Ok(_) => cfg.frontmatter_broken = true,
                Err(_) => cfg.frontmatter_broken = true,
            }
        }
    }
    cfg
}

pub fn to_json(c: &BoardConfig) -> Json {
    json!({
        "title": c.title,
        "subtitle": c.subtitle,
        "repo_label": if c.repo_label.is_empty() { c.title.clone() } else { c.repo_label.clone() },
        "origin_priority": c.origin_priority,
        "origins": c.origins,
        "external_terms": c.external_terms,
        "related": c.related.iter().map(|r| json!({"name": r.name, "path": r.path})).collect::<Vec<_>>(),
        "papers": c.papers.iter().map(|p| json!({"label": p.label, "path": p.path})).collect::<Vec<_>>(),
        "intro": c.intro,
        "path": c.path.to_string_lossy(),
        "exists": c.exists,
        "frontmatter_broken": c.frontmatter_broken,
    })
}

/// 把 papers 列表写回 BOARD.md 的 frontmatter。整体替换 `papers:` 段,其余保留。
///
/// 读原文 → 拆 frontmatter → 用 serde_yaml 解析成 Mapping → 替换 papers 键 → 回写。
/// 没有 frontmatter 的 BOARD.md 会被补上一段(只含 papers)。
pub fn write_papers(cards_dir: &Path, items: &[(String, String)]) -> std::io::Result<()> {
    let path = board_md_path(cards_dir);
    let text = std::fs::read_to_string(&path).unwrap_or_default();
    // 构造 papers 的 YAML 值(序列)
    let papers_seq: Vec<Yaml> = items
        .iter()
        .map(|(label, p)| {
            let mut m = serde_yaml::Mapping::new();
            m.insert(Yaml::String("label".into()), Yaml::String(label.clone()));
            m.insert(Yaml::String("path".into()), Yaml::String(p.clone()));
            Yaml::Mapping(m)
        })
        .collect();

    let (fm, body) = match crate::model::split_frontmatter(&text) {
        Some((fm, body)) => (fm, body),
        None => (String::new(), text.clone()),
    };
    // 解析原 frontmatter(空则空映射),替换 papers
    let mut map: serde_yaml::Mapping = if fm.trim().is_empty() {
        serde_yaml::Mapping::new()
    } else {
        match serde_yaml::from_str::<Yaml>(&fm) {
            Ok(Yaml::Mapping(m)) => m,
            _ => serde_yaml::Mapping::new(),
        }
    };
    map.insert(Yaml::String("papers".into()), Yaml::Sequence(papers_seq));
    let new_fm = serde_yaml::to_string(&Yaml::Mapping(map))
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string()))?;
    let out = format!("---\n{}---\n\n{}\n", new_fm, body.trim_matches('\n'));
    atomic_write_board(&path, &out)
}

/// BOARD.md 的原子写(先写 tmp 再 rename)。
fn atomic_write_board(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("md.tmp");
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}
