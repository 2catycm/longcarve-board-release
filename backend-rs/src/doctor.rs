//! `board-rs doctor` —— 卡片编号体检(`./board.sh doctor [--fix]`)。
//!
//! 为什么需要它: 建卡时号由服务端分配(唯一分配者 + 冲突重试),但人和 agent 也会
//! **手写** markdown 卡片,于是会出三种毛病:
//!
//! - 忘了写 `id` —— 这张卡读不进来,等于没写;
//! - 抄了个已经存在的号 —— 撞号,被撞掉的那张会被静默丢掉;
//! - 改名后文件名前缀与 `id` 不一致 —— 卡还在,但迟早让人 grep 错、改名改错。
//!
//! 修法分寸(与卡 #483 的决策一致):
//! - 缺号      -> `--fix` 补号(重写 frontmatter + 按 id 命名文件);
//! - 前缀不一致 -> `--fix` 按 id 重命名文件(**不动 id**,`Board: #id` 回链仍然有效);
//! - 撞号      -> **只报不动手**: 哪张卡留原号要人来定,因为回链写在 git 提交信息里,
//!                改不了的那一侧才是正主。
use std::path::{Path, PathBuf};

use serde_yaml::{Mapping, Value};
use walkdir::WalkDir;

use crate::model::{Card, card_filename, dump_card, split_frontmatter};

struct Entry {
    path: PathBuf,
    /// frontmatter 里的 id
    id: Option<i64>,
    /// 文件名前缀解析出的编号
    hint: Option<i64>,
    meta: Option<Mapping>,
    body: String,
    /// frontmatter 拆不出来 / YAML 坏了
    broken: bool,
}

pub fn run(cards_dir: &Path, fix: bool) -> i32 {
    let mut entries = collect(cards_dir);
    entries.sort_by(|a, b| a.path.cmp(&b.path));

    let mut next = entries
        .iter()
        .filter_map(|e| e.hint)
        .max()
        .map(|m| m + 1)
        .unwrap_or(1);
    // 归档目录里的号也占着,不能发重复
    let archive = cards_dir.join("_archive");
    if archive.exists() {
        for e in WalkDir::new(&archive).into_iter().filter_map(|e| e.ok()) {
            if e.file_type().is_file() {
                if let Some(id) = file_id_hint(e.path()) {
                    next = next.max(id + 1);
                }
            }
        }
    }

    let mut problems = 0;
    let mut fixed = 0;

    // 1) 撞号: 只报。按路径排序,第一个算正主,其余要人工定夺。
    let mut seen: std::collections::HashMap<i64, PathBuf> = std::collections::HashMap::new();
    for e in &entries {
        let Some(id) = e.id else { continue };
        if let Some(keep) = seen.get(&id) {
            problems += 1;
            println!(
                "[撞号] #{} 同时被 {} 与 {} 占用 —— 回链写在 git 提交里的那张留原号,另一张请手工改号(见卡 #483)",
                id,
                rel(cards_dir, keep),
                rel(cards_dir, &e.path)
            );
        } else {
            seen.insert(id, e.path.clone());
        }
    }

    // 2) 坏的 / 缺号 / 前缀不一致
    let mut i = 0;
    while i < entries.len() {
        let e = &entries[i];
        let relp = rel(cards_dir, &e.path);
        if e.broken {
            problems += 1;
            println!(
                "[坏] {} —— frontmatter 解析失败,doctor 无从下手,请手工修 YAML",
                relp
            );
            i += 1;
            continue;
        }
        match e.id {
            None => {
                problems += 1;
                if fix {
                    let cid = next;
                    next += 1;
                    let mut meta = e.meta.clone().unwrap_or_default();
                    meta.insert(Value::String("id".into()), Value::Number(cid.into()));
                    let title = meta
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let mut dest = e
                        .path
                        .parent()
                        .unwrap_or(cards_dir)
                        .join(card_filename(cid, &title));
                    if dest == e.path {
                        dest = e.path.with_file_name(format!("{}_{}.md", cid, "untitled"));
                    }
                    let card = Card {
                        id: cid,
                        meta,
                        body: e.body.clone(),
                        path: dest.clone(),
                    };
                    match std::fs::write(&dest, dump_card(&card)) {
                        Ok(()) => {
                            if dest != e.path {
                                let _ = std::fs::remove_file(&e.path);
                            }
                            fixed += 1;
                            println!("[补号] {} -> #{} ({})", relp, cid, rel(cards_dir, &dest));
                        }
                        Err(err) => println!("[补号失败] {} —— {}", relp, err),
                    }
                } else {
                    println!("[缺号] {} —— 加 `--fix` 可自动补号", relp);
                }
            }
            Some(id) if e.hint != Some(id) => {
                problems += 1;
                if fix {
                    let title = e
                        .meta
                        .as_ref()
                        .and_then(|m| m.get("title"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let dest = e
                        .path
                        .parent()
                        .unwrap_or(cards_dir)
                        .join(card_filename(id, &title));
                    match std::fs::rename(&e.path, &dest) {
                        Ok(()) => {
                            fixed += 1;
                            println!(
                                "[改名] {} -> {}(id 不变, #{} 的回链仍然有效)",
                                relp,
                                rel(cards_dir, &dest),
                                id
                            );
                        }
                        Err(err) => println!("[改名失败] {} —— {}", relp, err),
                    }
                } else {
                    let hint_txt = e
                        .hint
                        .map(|h| h.to_string())
                        .unwrap_or_else(|| "无".to_string());
                    println!(
                        "[不一致] {} —— 文件名前缀 {} 与 id {} 不一致,加 `--fix` 按 id 重命名",
                        relp, hint_txt, id
                    );
                }
            }
            _ => {}
        }
        i += 1;
    }

    if problems == 0 {
        println!("doctor: 卡片编号没有问题(共 {} 张)", entries.len());
        return 0;
    }
    if fix {
        println!(
            "doctor: 报出 {} 处,已修 {} 处(撞号需人工定夺,未动)",
            problems, fixed
        );
    } else {
        println!(
            "doctor: 报出 {} 处;加 `--fix` 可自动补号与按 id 重命名(撞号仍需人工)",
            problems
        );
    }
    1
}

fn collect(cards_dir: &Path) -> Vec<Entry> {
    let mut out = Vec::new();
    if !cards_dir.exists() {
        return out;
    }
    for e in WalkDir::new(cards_dir).into_iter().filter_map(|e| e.ok()) {
        if !e.file_type().is_file() {
            continue;
        }
        let path = e.path().to_path_buf();
        if !path.to_string_lossy().ends_with(".md") {
            continue;
        }
        if path.components().any(|c| c.as_os_str() == "_archive") {
            continue;
        }
        let text = match std::fs::read_to_string(&path) {
            Ok(t) => t,
            Err(_) => continue,
        };
        let hint = file_id_hint(&path);
        let (meta, body, broken) = match split_frontmatter(&text) {
            Some((fm, body)) => match serde_yaml::from_str::<Mapping>(&fm) {
                Ok(m) => (Some(m), body, false),
                Err(_) => (None, body, true),
            },
            None => (None, String::new(), true),
        };
        let id = meta
            .as_ref()
            .and_then(|m| m.get("id"))
            .and_then(crate::model::as_i64);
        out.push(Entry {
            path,
            id,
            hint,
            meta,
            body,
            broken,
        });
    }
    out
}

/// 从文件名取编号: `042_xxx.md` -> 42(文件名 3 位补零,按数值解析)。
fn file_id_hint(path: &Path) -> Option<i64> {
    let name = path.file_name()?.to_string_lossy();
    if !name.ends_with(".md") {
        return None;
    }
    let digits: String = name.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() || !name[digits.len()..].starts_with('_') {
        return None;
    }
    digits.parse().ok()
}

fn rel(base: &Path, p: &Path) -> String {
    p.strip_prefix(base)
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_else(|_| p.to_string_lossy().to_string())
}
