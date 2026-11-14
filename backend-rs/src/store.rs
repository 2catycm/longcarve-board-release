//! 卡片存储层 —— Python `store.scan()` 的 Rust 版,但带了两层优化:
//!
//! 1. **按 (mtime_ns, size) 缓存已解析的卡片**: 稳态下每个请求只 stat 406 个文件(约 2ms),
//!    不再重新解析 YAML(Python 版每次 0.39s);
//! 2. **快照(Snapshot)一次建好索引**: children / blocks 由 O(n^2) 的全量遍历
//!    变成一次 O(n) 建表;同一份指纹的请求直接复用快照。
//!
//! 磁盘仍是唯一事实来源: 指纹变了(人/agent 改了文件)下一次请求立刻重扫。
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::UNIX_EPOCH;

#[cfg(unix)]
use std::os::unix::fs::MetadataExt;

use serde_yaml::Value;
use walkdir::WalkDir;

use crate::model::{Card, card_filename, dump_card, parse_card};

fn ctime_ns(meta: &std::fs::Metadata) -> i128 {
    #[cfg(unix)]
    {
        meta.ctime() as i128 * 1_000_000_000 + meta.ctime_nsec() as i128
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        0
    }
}

#[derive(Clone)]
struct FileStat {
    path: PathBuf,
    mtime_ns: i128,
    /// 变更时间。**指纹必须带它**: `rsync -a` / `tar -x` / 备份回滚都能把 mtime
    /// 原样复原(等长改写的 size 也不变),而 `utime` 改不了 ctime。
    /// 少了这一项,一次"等长改写 + mtime 复原"就会让索引永久停在旧内容上,
    /// 且因为指纹没变,连 60 秒循环也发现不了(2026-11-15 实测复现,卡 #567)。
    ctime_ns: i128,
    size: u64,
}

struct CacheEntry {
    mtime_ns: i128,
    ctime_ns: i128,
    size: u64,
    card: Arc<Card>,
}

pub struct Snapshot {
    pub cards: HashMap<i64, Arc<Card>>,
    /// 按文件名排序的稳定顺序(与 Python `sorted(rglob)` 一致)
    pub order: Vec<i64>,
    pub children: HashMap<i64, Vec<i64>>,
    pub blocks: HashMap<i64, Vec<i64>>,
    /// 本轮扫描跳过的文件(YAML 坏了 / id 撞车)。静默丢掉一张任务卡很危险,所以报出来。
    pub problems: Vec<ScanProblem>,
    /// id 冲突明细: id -> 所有占用该 id 的文件(含被保留的那张)。供前端同屏展示+自动修复。
    /// 只有真撞号(≥2 个文件同 id)才会出现在这里。
    pub conflicts: HashMap<i64, Vec<ConflictFile>>,
    pub fingerprint: String,
}

/// 冲突文件的一条记录。created 来自 frontmatter(没有就留空),用于前端「按创建时间」裁决。
#[derive(Clone)]
pub struct ConflictFile {
    /// 相对 cards_dir 的路径
    pub rel: String,
    /// 绝对路径(resolve 时直接用)
    pub abs: PathBuf,
    pub title: String,
    /// frontmatter 的 created(ISO 字符串,可能为空)
    pub created: String,
    /// 文件 mtime 纳秒(created 缺失时的兜底排序键)
    pub mtime_ns: i128,
    /// 是否是本轮被保留(进了 cards)的那张 —— 另一张/几张是被忽略的
    pub kept: bool,
}

/// 扫描时发现的异常 —— `/api/stats` 的 `broken_cards` 就是它。
#[derive(Clone)]
pub struct ScanProblem {
    /// 相对 cards_dir 的路径
    pub path: String,
    pub reason: String,
    /// true = 这张卡**没被读进来**(YAML 坏 / id 撞车),必须修,否则它等于不存在;
    /// false = 卡读进来了,但有隐患(文件名前缀与 id 不一致),提醒即可。
    pub fatal: bool,
}

pub struct Store {
    pub cards_dir: PathBuf,
    pub archive_dir: PathBuf,
    cache: Mutex<HashMap<PathBuf, CacheEntry>>,
    snap: RwLock<Option<Arc<Snapshot>>>,
    write_lock: Mutex<()>,
}

impl Store {
    pub fn new(cards_dir: PathBuf) -> Self {
        let archive_dir = cards_dir.join("_archive");
        Self {
            cards_dir,
            archive_dir,
            cache: Mutex::new(HashMap::new()),
            snap: RwLock::new(None),
            write_lock: Mutex::new(()),
        }
    }

    fn list_files(&self) -> Vec<FileStat> {
        let mut out = Vec::new();
        if !self.cards_dir.exists() {
            return out;
        }
        for entry in WalkDir::new(&self.cards_dir)
            .into_iter()
            .filter_map(|e| e.ok())
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path().to_path_buf();
            if !path.extension().map(|e| e == "md").unwrap_or(false) {
                continue;
            }
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name.to_uppercase() == "README.MD" {
                continue;
            }
            if let Ok(rel) = path.strip_prefix(&self.cards_dir) {
                if rel
                    .components()
                    .next()
                    .map(|c| c.as_os_str() == "_archive")
                    .unwrap_or(false)
                {
                    continue;
                }
            }
            let meta = match std::fs::metadata(&path) {
                Ok(m) => m,
                Err(_) => continue,
            };
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos() as i128)
                .unwrap_or(0);
            // Unix 上使用 inode ctime；其他平台退回 0，不影响原有 mtime 检测。
            let ctime_ns = ctime_ns(&meta);
            out.push(FileStat {
                path,
                mtime_ns,
                ctime_ns,
                size: meta.len(),
            });
        }
        // Python: sorted(Path) 在 posix 上按完整路径字符串比较;UTF-8 字节序 == 码位序
        out.sort_by(|a, b| a.path.to_string_lossy().cmp(&b.path.to_string_lossy()));
        out
    }

    fn fingerprint(files: &[FileStat]) -> String {
        let mut h = DefaultHasher::new();
        for f in files {
            f.path.to_string_lossy().hash(&mut h);
            f.mtime_ns.hash(&mut h);
            f.ctime_ns.hash(&mut h);
            f.size.hash(&mut h);
        }
        format!("{:016x}", h.finish())
    }

    pub fn snapshot(&self) -> Arc<Snapshot> {
        let files = self.list_files();
        let fp = Self::fingerprint(&files);
        {
            let r = self.snap.read().unwrap();
            if let Some(s) = r.as_ref() {
                if s.fingerprint == fp {
                    return s.clone();
                }
            }
        }
        let snap = self.build(&files, fp);
        let mut w = self.snap.write().unwrap();
        if let Some(s) = w.as_ref() {
            if s.fingerprint == snap.fingerprint {
                return s.clone();
            }
        }
        *w = Some(snap.clone());
        snap
    }

    fn build(&self, files: &[FileStat], fp: String) -> Arc<Snapshot> {
        let mut cache = self.cache.lock().unwrap();
        let mut cards: HashMap<i64, Arc<Card>> = HashMap::new();
        let mut order: Vec<i64> = Vec::new();
        let mut problems: Vec<ScanProblem> = Vec::new();
        // id -> 占用该 id 的文件列表(含被保留与被忽略的)。扫完只保留 ≥2 个的作为冲突。
        let mut by_id_files: HashMap<i64, Vec<ConflictFile>> = HashMap::new();
        for f in files {
            let rel = f
                .path
                .strip_prefix(&self.cards_dir)
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|_| f.path.to_string_lossy().to_string());
            let hit = cache
                .get(&f.path)
                .filter(|e| {
                    e.mtime_ns == f.mtime_ns && e.ctime_ns == f.ctime_ns && e.size == f.size
                })
                .map(|e| e.card.clone());
            let card = match hit {
                Some(c) => c,
                None => {
                    match parse_card(&f.path) {
                        Some(c) => {
                            let arc = Arc::new(c);
                            cache.insert(
                                f.path.clone(),
                                CacheEntry {
                                    mtime_ns: f.mtime_ns,
                                    ctime_ns: f.ctime_ns,
                                    size: f.size,
                                    card: arc.clone(),
                                },
                            );
                            arc
                        }
                        None => {
                            problems.push(ScanProblem {
                            path: rel,
                            reason: "frontmatter 解析失败或缺少 id(常见原因: YAML 值里有未加引号的冒号)".to_string(),
                            fatal: true,
                        });
                            continue;
                        }
                    }
                }
            };
            // id 与文件名前缀必须一致(文件名是 3 位补零,所以按数值比,不按字符串比)。
            // 不一致**不丢卡** —— 卡还在,只是提醒: 这种文件早晚让人 grep 错、改名改错。
            if let Some(hint) = file_id_hint(&f.path) {
                if hint != card.id {
                    problems.push(ScanProblem {
                        path: rel.clone(),
                        reason: format!(
                            "文件名前缀 {} 与 id {} 不一致(应以 id 为准重命名: board.sh doctor --fix)",
                            hint, card.id
                        ),
                        fatal: false,
                    });
                }
            }
            // id 冲突时保留先扫到的(文件名排序稳定)
            let kept = !cards.contains_key(&card.id);
            // 记录这张文件占用的 id(无论保留还是忽略),供冲突面板用
            by_id_files.entry(card.id).or_default().push(ConflictFile {
                rel: rel.clone(),
                abs: f.path.clone(),
                title: card
                    .meta
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                created: card
                    .meta
                    .get("created")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                mtime_ns: f.mtime_ns,
                kept,
            });
            if kept {
                order.push(card.id);
                cards.insert(card.id, card);
            } else {
                let kept_name = cards
                    .get(&card.id)
                    .and_then(|c| c.path.file_name())
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_string();
                problems.push(ScanProblem {
                    path: rel,
                    reason: format!("id {} 与 {} 重复, 本文件被忽略", card.id, kept_name),
                    fatal: true,
                });
            }
        }
        // 清掉已消失/已归档的缓存条目,免得长跑进程内存里留着幽灵卡
        let live: HashSet<&PathBuf> = files.iter().map(|f| &f.path).collect();
        cache.retain(|p, _| live.contains(p));

        let mut children: HashMap<i64, Vec<i64>> = HashMap::new();
        let mut blocks: HashMap<i64, Vec<i64>> = HashMap::new();
        for id in &order {
            let card = &cards[id];
            if let Some(p) = card.meta.get("parent").and_then(|v| v.as_i64()) {
                children.entry(p).or_default().push(*id);
            }
            for d in card
                .meta
                .get("depends_on")
                .and_then(|v| v.as_sequence())
                .map(|s| s.iter().filter_map(|x| x.as_i64()).collect::<Vec<_>>())
                .unwrap_or_default()
            {
                blocks.entry(d).or_default().push(*id);
            }
        }
        // Python: children 按 (order, id) 排序,blocks 按 id 升序
        for ids in children.values_mut() {
            ids.sort_by_key(|id| {
                let c = &cards[id];
                (order_of(c), *id)
            });
        }
        for ids in blocks.values_mut() {
            ids.sort();
        }
        // 只留真冲突(≥2 文件占同一 id);每组按 created→mtime 升序,方便前端"最早的留着"。
        // created 为空(frontmatter 没写)视为"未知创建时间",排到**最后** —— 这类卡往往是
        // 迁移残留/手搓的,不该因为"空字符串排在最前"而被当成最早、反而保留它、把真卡改号。
        let mut conflicts: HashMap<i64, Vec<ConflictFile>> = HashMap::new();
        for (id, mut group) in by_id_files {
            if group.len() >= 2 {
                group.sort_by(|a, b| {
                    let ka = if a.created.is_empty() {
                        "9999".to_string()
                    } else {
                        a.created.clone()
                    };
                    let kb = if b.created.is_empty() {
                        "9999".to_string()
                    } else {
                        b.created.clone()
                    };
                    ka.cmp(&kb).then(a.mtime_ns.cmp(&b.mtime_ns))
                });
                conflicts.insert(id, group);
            }
        }
        Arc::new(Snapshot {
            cards,
            order,
            children,
            blocks,
            problems,
            conflicts,
            fingerprint: fp,
        })
    }

    /// 写卡片: 落盘 + 让缓存失效(下一次请求必定重读)。
    pub fn write_card(&self, card: &Card) -> std::io::Result<()> {
        let _guard = self.write_lock.lock().unwrap();
        self.write_card_inner(card)
    }

    pub fn update_review<F>(&self, id: i64, update: F) -> Result<Card, crate::handlers::AppError>
    where
        F: FnOnce(&mut Card) -> Result<(), crate::handlers::AppError>,
    {
        let _guard = self.write_lock.lock().unwrap();
        let snapshot = self.snapshot();
        let current = snapshot
            .cards
            .get(&id)
            .ok_or_else(|| crate::handlers::AppError::new(404, "card not found"))?;
        let mut card = crate::model::parse_card(&current.path).ok_or_else(|| {
            crate::handlers::AppError::new(409, "card changed or invalid; reload")
        })?;
        update(&mut card)?;
        self.write_card_inner(&card)
            .map_err(|e| crate::handlers::AppError::new(500, e.to_string()))?;
        Ok(card)
    }

    /// 内部版本: 调用方已经持有 write_lock 时用这个(避免不可重入的 Mutex 自锁)。
    fn write_card_inner(&self, card: &Card) -> std::io::Result<()> {
        let text = dump_card(card);
        atomic_write(&card.path, &text)?;
        self.invalidate(&card.path);
        Ok(())
    }

    fn invalidate(&self, path: &Path) {
        if let Ok(mut c) = self.cache.lock() {
            c.remove(path);
        }
        if let Ok(mut s) = self.snap.write() {
            *s = None;
        }
    }

    /// 已经发出去过的编号。
    ///
    /// **按文件名取号,不按解析结果取。** 解析失败的文件(例如回链写入器自己写坏
    /// frontmatter 的卡)读不进来,但它占的号如果重新发出去,就会变成一次撞号 ——
    /// 而撞号的后果是整张卡被静默丢掉。所以这里认文件名前缀,坏文件也算数。
    ///
    /// 口径: 读得出来的卡认它的 `id`;**读不出来的卡才认文件名前缀** —— 那张卡虽然
    /// 解析失败(frontmatter 写坏了),但它占的号不能重发给别人,否则修好它那天就
    /// 变成一次撞号。至于读得出来、但文件名前缀与 id 对不上的卡(改名改漏了),
    /// 前缀是错的、以 id 为准,那个前缀不占号 —— 交给 `board.sh doctor --fix` 改名。
    fn reserved_ids(&self) -> HashSet<i64> {
        let mut ids = HashSet::new();
        for dir in [&self.cards_dir, &self.archive_dir] {
            if !dir.exists() {
                continue;
            }
            for entry in WalkDir::new(dir).into_iter().filter_map(|e| e.ok()) {
                if !entry.file_type().is_file() {
                    continue;
                }
                match parse_card(entry.path()) {
                    Some(c) => {
                        ids.insert(c.id);
                    }
                    None => {
                        if let Some(hint) = file_id_hint(entry.path()) {
                            ids.insert(hint);
                        }
                    }
                }
            }
        }
        ids
    }

    pub fn next_id(&self) -> i64 {
        self.reserved_ids()
            .iter()
            .cloned()
            .max()
            .map(|m| m + 1)
            .unwrap_or(1)
    }

    pub fn create_card(
        &self,
        mut meta: serde_yaml::Mapping,
        body: &str,
        group: Option<&str>,
    ) -> std::io::Result<Card> {
        let _guard = self.write_lock.lock().unwrap();
        let title = meta
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let group_dir = group
            .unwrap_or(crate::model::DEFAULT_GROUP)
            .trim()
            .trim_matches('/');
        // 服务端是唯一分配者: 分配完立刻查这个号/这个文件有没有被占,占了就 +1 再来。
        // 没有这一步,两个 agent 同时建卡会各自算出同一个 max+1(本仓撞过三对:
        // #358 / #419 / #429,被撞掉的那张卡等于没写)。
        let reserved = self.reserved_ids();
        let mut cid = self.next_id();
        let mut path = self
            .cards_dir
            .join(group_dir)
            .join(card_filename(cid, &title));
        for _ in 0..100 {
            if !reserved.contains(&cid) && !path.exists() {
                break;
            }
            cid += 1;
            path = self
                .cards_dir
                .join(group_dir)
                .join(card_filename(cid, &title));
        }
        if path.exists() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                format!("card file already exists: {}", path.display()),
            ));
        }
        meta.insert(Value::String("id".into()), Value::Number(cid.into()));
        if !meta.contains_key("origin") {
            meta.insert(
                Value::String("origin".into()),
                Value::String("agent".into()),
            );
        }
        if !meta.contains_key("created") {
            meta.insert(
                Value::String("created".into()),
                Value::String(crate::model::now_iso().into()),
            );
        }
        meta.insert(
            Value::String("updated".into()),
            Value::String(crate::model::now_iso().into()),
        );
        let card = Card {
            id: cid,
            meta,
            body: body.to_string(),
            path,
        };
        self.write_card_inner(&card)?;
        Ok(card)
    }

    pub fn archive_card(&self, card: &Card) -> std::io::Result<()> {
        let _guard = self.write_lock.lock().unwrap();
        let rel = card
            .path
            .strip_prefix(&self.cards_dir)
            .unwrap_or(&card.path);
        let mut dest = self.archive_dir.join(rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut n = 1;
        while dest.exists() {
            let stem = card
                .path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("card");
            dest = dest.with_file_name(format!("{}-{}.md", stem, n));
            n += 1;
        }
        std::fs::rename(&card.path, &dest)?;
        self.invalidate(&card.path);
        Ok(())
    }

    /// 解冲突: 把指定路径的卡片重编到一个全新 id(当前最大号 +1 起,保证不再撞)。
    /// 同时改 frontmatter 的 id、按新 id 重命名文件。返回 (旧id, 新id, 新路径)。
    ///
    /// abs_path 必须是当前 cards_dir 下真实存在的 .md 文件。调用方(handler)负责确认
    /// 它确实是某个冲突组的成员,避免误改无辜文件。
    pub fn renumber_card(&self, abs_path: &Path) -> std::io::Result<(i64, i64, PathBuf)> {
        let _guard = self.write_lock.lock().unwrap();
        let mut card = parse_card(abs_path).ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("解析失败: {}", abs_path.display()),
            )
        })?;
        let old_id = card.id;
        // 新号: 全局保留号 +1,再逐个探测避免 race
        let reserved = self.reserved_ids();
        let mut nid = reserved.iter().cloned().max().map(|m| m + 1).unwrap_or(1);
        let title = card
            .meta
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let dir = abs_path.parent().unwrap_or(&self.cards_dir).to_path_buf();
        let mut new_path = dir.join(card_filename(nid, &title));
        for _ in 0..1000 {
            if !reserved.contains(&nid) && !new_path.exists() {
                break;
            }
            nid += 1;
            new_path = dir.join(card_filename(nid, &title));
        }
        // 改 id + updated,写到新文件,删旧文件
        card.id = nid;
        card.meta
            .insert(Value::String("id".into()), Value::Number(nid.into()));
        card.meta.insert(
            Value::String("updated".into()),
            Value::String(crate::model::now_iso().into()),
        );
        card.path = new_path.clone();
        let text = dump_card(&card);
        atomic_write(&new_path, &text)?;
        // 旧文件移除(新旧不同名时);同名则 atomic_write 已覆盖
        if abs_path != new_path {
            std::fs::remove_file(abs_path)?;
        }
        self.invalidate(abs_path);
        self.invalidate(&new_path);
        Ok((old_id, nid, new_path))
    }
}

fn order_of(c: &Card) -> i64 {
    c.meta.get("order").and_then(|v| v.as_i64()).unwrap_or(0)
}

/// 原子写: 先写同目录 tmp 再 rename,避免读请求看到半截文件。
fn atomic_write(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("md.tmp{}", std::process::id()));
    std::fs::write(&tmp, text)?;
    match std::fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// 从文件名取编号: `042_xxx.md` -> 42。文件名是 3 位补零的(`card_filename`),
/// 所以要按数值解析,不能拿字符串去比。没有数字前缀(说明不是卡片文件)返回 None。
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
