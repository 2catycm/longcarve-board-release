# Python(FastAPI)后端 · 2026-08-05 抽仓版本

2026-09-30 起本仓的实现换成 **Rust(axum)** `backend-rs/`,这份 Python 实现不再维护。

留在这里是让它还能被查到:端点语义、卡片字段语义都在这里定义过,Rust 版是照着写的
对照件。**新功能不要在这里加**,也不必删(它不参与构建)。

与 Rust 版的差异,Rust 版都在源码注释里标了出处(例如 `main.rs` 的 `repo_root()`、
`store.rs` 的 mtime 缓存都写着对应的 Python 行为)。
