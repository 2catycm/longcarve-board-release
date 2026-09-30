//! YAML 序列化 —— 尽量贴近 Python `yaml.safe_dump(allow_unicode=True, sort_keys=False, width=88)`。
//!
//! 为什么自己写而不用现成的 emitter: 卡片 markdown 是 git 里的事实源,后端每次改卡都会
//! 重写 frontmatter。如果 Rust 写出来的缩进/引号风格与 PyYAML 不同,一次小小的 PATCH
//! 就会在 git diff 里掀起一片噪声(甚至来回切换后端时反复抖动)。所以这里刻意复刻
//! PyYAML 的 block 风格: 嵌套 mapping 缩进 2、序列与父 key 同列(不缩进)、
//! 必要时用单引号、控制字符才用双引号、超宽在空格处折行。
use serde_yaml::{Mapping, Value};

const WIDTH: usize = 88;

pub fn dump_mapping(m: &Mapping) -> String {
    let mut out = String::new();
    emit_mapping(m, 0, &mut out);
    out
}

fn emit_mapping(m: &Mapping, indent: usize, out: &mut String) {
    let pad = " ".repeat(indent);
    for (k, v) in m.iter() {
        let key = key_str(k);
        match v {
            Value::Sequence(seq) => {
                if seq.is_empty() {
                    out.push_str(&format!("{}{}: []\n", pad, key));
                } else {
                    out.push_str(&format!("{}{}:\n", pad, key));
                    for item in seq {
                        emit_seq_item(item, indent, out);
                    }
                }
            }
            Value::Mapping(mm) => {
                if mm.is_empty() {
                    out.push_str(&format!("{}{}: {{}}\n", pad, key));
                } else {
                    out.push_str(&format!("{}{}:\n", pad, key));
                    emit_mapping(mm, indent + 2, out);
                }
            }
            other => {
                let sc = emit_scalar(other);
                let head = format!("{}{}: ", pad, key);
                if head.chars().count() + sc.chars().count() > WIDTH && foldable(&sc) {
                    out.push_str(&fold(&format!("{}{}:", pad, key), &sc, indent + 2));
                } else {
                    out.push_str(&head);
                    out.push_str(&sc);
                    out.push('\n');
                }
            }
        }
    }
}

fn emit_seq_item(v: &Value, indent: usize, out: &mut String) {
    let pad = " ".repeat(indent);
    match v {
        Value::Mapping(mm) => {
            if mm.is_empty() {
                out.push_str(&format!("{}- {{}}\n", pad));
                return;
            }
            let mut sub = String::new();
            emit_mapping(mm, indent + 2, &mut sub);
            // 第一个 key 提到 `- ` 后面: 把首行前 (indent+2) 个空格换成 `{pad}- `
            let mut lines: Vec<&str> = sub.split_inclusive('\n').collect();
            if let Some(first) = lines.first_mut() {
                let trimmed = first.trim_start_matches(' ');
                *first = &first[first.len() - trimmed.len()..];
            }
            for (i, line) in lines.into_iter().enumerate() {
                if i == 0 {
                    out.push_str(&pad);
                    out.push_str("- ");
                }
                out.push_str(line);
            }
        }
        Value::Sequence(_) => {
            // PyYAML 对空序列给 [],非空嵌套序列极罕见,退化为 JSON 风格的 flow
            let sc = serde_yaml::to_string(v).unwrap_or_default();
            out.push_str(&format!("{}- {}\n", pad, sc.trim()));
        }
        other => {
            let sc = emit_scalar(other);
            let head = format!("{}- ", pad);
            if head.chars().count() + sc.chars().count() > WIDTH && foldable(&sc) {
                out.push_str(&fold(&format!("{}-", pad), &sc, indent + 2));
            } else {
                out.push_str(&head);
                out.push_str(&sc);
                out.push('\n');
            }
        }
    }
}

/// 只有在空格处折行才是安全的(引号里的内容不能随便断开)。
fn foldable(sc: &str) -> bool {
    let s = sc.trim_start_matches('\'').trim_end_matches('\'');
    s.contains(' ') && !s.trim().is_empty()
}

fn fold(head: &str, sc: &str, cont_indent: usize) -> String {
    let pad2 = " ".repeat(cont_indent);
    let quoted = sc.starts_with('\'') && sc.ends_with('\'') && sc.len() > 1;
    let inner = if quoted { &sc[1..sc.len() - 1] } else { sc };
    let mut out = format!("{} {}\n", head, first_chunk(inner, head.len() + 1, quoted));
    let mut line_len = 0usize;
    let mut cur = String::new();
    let words: Vec<&str> = inner.split(' ').collect();
    let start = first_chunk_words(inner, head.len() + 1);
    for w in words.iter().skip(start) {
        let add = if cur.is_empty() { w.chars().count() } else { cur.chars().count() + 1 + w.chars().count() };
        if line_len + add > WIDTH && !cur.is_empty() {
            out.push_str(&pad2);
            out.push_str(&wrap_quoted(&cur, quoted));
            out.push('\n');
            line_len = 0;
            cur.clear();
        }
        if !cur.is_empty() {
            cur.push(' ');
        }
        cur.push_str(w);
        line_len = cont_indent + cur.chars().count();
    }
    if !cur.is_empty() {
        out.push_str(&pad2);
        out.push_str(&wrap_quoted(&cur, quoted));
        out.push('\n');
    }
    out
}

fn wrap_quoted(s: &str, quoted: bool) -> String {
    if quoted {
        format!("'{}'", s.replace('\'', "''"))
    } else {
        s.to_string()
    }
}

/// 第一行已经写在 `head` 后面了,这里返回第一行吃掉的单词数。
fn first_chunk_words(inner: &str, head_len: usize) -> usize {
    let mut len = head_len;
    let mut n = 0;
    for w in inner.split(' ') {
        let add = if n == 0 { w.chars().count() } else { 1 + w.chars().count() };
        if len + add > WIDTH && n > 0 {
            break;
        }
        len += add;
        n += 1;
    }
    n.max(1)
}

fn first_chunk(inner: &str, head_len: usize, quoted: bool) -> String {
    let words: Vec<&str> = inner.split(' ').collect();
    let n = first_chunk_words(inner, head_len).min(words.len());
    wrap_quoted(&words[..n].join(" "), quoted)
}

fn key_str(k: &Value) -> String {
    match k {
        Value::String(s) => emit_scalar(k),
        _ => emit_scalar(k),
    }
}

pub fn emit_scalar(v: &Value) -> String {
    match v {
        Value::Null => "null".to_string(),
        Value::Bool(b) => if *b { "true".to_string() } else { "false".to_string() },
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(f) = n.as_f64() {
                // Python repr(1.0) == "1.0",Rust 的 Display 会给 "1"
                if f.fract() == 0.0 && f.abs() < 1e16 {
                    format!("{:.1}", f)
                } else {
                    format!("{}", f)
                }
            } else {
                "null".to_string()
            }
        }
        Value::String(s) => quote_or_plain(s),
        Value::Tagged(t) => emit_scalar(&t.value),
        other => serde_yaml::to_string(other).unwrap_or_default().trim().to_string(),
    }
}

fn quote_or_plain(s: &str) -> String {
    if s.is_empty() {
        return "''".to_string();
    }
    if plain_allowed(s) {
        return s.to_string();
    }
    if s.chars().any(|c| c == '\n' || c == '\r' || c == '\t') || s.chars().any(|c| c.is_control()) {
        double_quote(s)
    } else {
        format!("'{}'", s.replace('\'', "''"))
    }
}

/// PyYAML `analyze_scalar` 的简化版: 判断能否用 plain(不加引号)写进 block context。
fn plain_allowed(s: &str) -> bool {
    let first = s.chars().next().unwrap();
    // YAML 指示符开头一律加引号(否则会被当成结构)
    if "-?:,[]{}#&*!|>'\"%@`".contains(first) {
        return false;
    }
    if first.is_whitespace() {
        return false;
    }
    if s.contains(": ") || s.contains(" #") || s.ends_with(':') {
        return false;
    }
    if s.chars().any(|c| c.is_control()) {
        return false;
    }
    if s.trim() != s {
        return false;
    }
    // 会被 safe_load 解析成非字符串的字面量必须加引号
    !looks_typed(s)
}

fn looks_typed(s: &str) -> bool {
    let low = s.to_lowercase();
    if matches!(
        low.as_str(),
        "true" | "false" | "yes" | "no" | "on" | "off" | "null" | "~" | ".inf" | "-.inf" | ".nan" | "inf" | "nan"
    ) {
        return true;
    }
    if int_like(s) || float_like(s) || timestamp_like(s) {
        return true;
    }
    false
}

fn int_like(s: &str) -> bool {
    let t = s.trim_start_matches(['+', '-']);
    if t.is_empty() {
        return false;
    }
    if let Some(rest) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        return !rest.is_empty() && rest.chars().all(|c| c.is_ascii_hexdigit() || c == '_');
    }
    if let Some(rest) = t.strip_prefix("0o").or_else(|| t.strip_prefix("0O")) {
        return !rest.is_empty() && rest.chars().all(|c| ('0'..='7').contains(&c) || c == '_');
    }
    if let Some(rest) = t.strip_prefix("0b").or_else(|| t.strip_prefix("0B")) {
        return !rest.is_empty() && rest.chars().all(|c| c == '0' || c == '1' || c == '_');
    }
    !t.is_empty() && t.chars().all(|c| c.is_ascii_digit() || c == '_')
}

fn float_like(s: &str) -> bool {
    let t = s.trim_start_matches(['+', '-']);
    if t.is_empty() {
        return false;
    }
    if t == ".inf" || t == ".Inf" || t == ".INF" || t == ".nan" || t == ".NaN" || t == ".NAN" {
        return true;
    }
    if let Some((m, e)) = t.split_once(['e', 'E']) {
        if m.is_empty() || e.is_empty() {
            return false;
        }
        let e = e.trim_start_matches(['+', '-']);
        if e.is_empty() || !e.chars().all(|c| c.is_ascii_digit()) {
            return false;
        }
        let m = m.trim_start_matches(['+', '-']);
        return is_decimalish(m);
    }
    is_decimalish(t)
}

fn is_decimalish(t: &str) -> bool {
    let mut dots = 0;
    let mut digits = 0;
    for c in t.chars() {
        match c {
            '0'..='9' => digits += 1,
            '.' => dots += 1,
            '_' => {}
            _ => return false,
        }
    }
    digits > 0 && dots <= 1
}

fn timestamp_like(s: &str) -> bool {
    // YYYY-MM-DD 或 YYYY-MM-DD[T ]HH:MM:SS(.frac)?(Z|±HH(:MM)?)?
    let b = s.as_bytes();
    if b.len() < 10 {
        return false;
    }
    if !(b[0..4].iter().all(|c| c.is_ascii_digit())
        && b[4] == b'-'
        && b[5..7].iter().all(|c| c.is_ascii_digit())
        && b[7] == b'-'
        && b[8..10].iter().all(|c| c.is_ascii_digit()))
    {
        return false;
    }
    let rest = &s[10..];
    if rest.is_empty() {
        return true;
    }
    let (tpart, _tz): (&str, Option<&str>) = match rest.chars().next() {
        Some('T') | Some('t') | Some(' ') => (&rest[1..], None),
        _ => (rest, None),
    };
    // 时间部分 HH:MM(:SS)
    let mut parts = tpart.split(':');
    let hh = parts.next().unwrap_or("");
    let mm = parts.next().unwrap_or("");
    if hh.len() > 2 || !hh.chars().all(|c| c.is_ascii_digit()) || mm.len() != 2 || !mm.chars().all(|c| c.is_ascii_digit())
    {
        return false;
    }
    let tail = parts.next();
    let (secs, remainder) = match tail {
        Some(t) => {
            let (sec, rem) = match t.find('Z').or_else(|| t.find('z')).or_else(|| t.find('+')).or_else(|| t.rfind('-')) {
                Some(i) => (&t[..i], Some(&t[i..])),
                None => (t, None),
            };
            (sec, rem)
        }
        None => ("", None),
    };
    let sec_ok = secs.is_empty()
        || {
            let s2 = secs.split('.').next().unwrap_or("");
            (s2.len() == 2 || s2.is_empty()) && s2.chars().all(|c| c.is_ascii_digit())
        };
    if !sec_ok {
        return false;
    }
    match remainder {
        None => true,
        Some(r) => {
            r == "Z" || r == "z" || {
                let t2 = r.trim_start_matches(['+', '-']);
                let mut p = t2.split(':');
                let a = p.next().unwrap_or("");
                let b2 = p.next();
                (a.len() == 2 || a.len() == 1)
                    && a.chars().all(|c| c.is_ascii_digit())
                    && b2.map(|x| x.len() == 2 && x.chars().all(|c| c.is_ascii_digit())).unwrap_or(true)
            }
        }
    }
}

fn double_quote(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}
