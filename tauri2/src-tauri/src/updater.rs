//! 在线更新：查询远端业务版本 Tag → 按最新 Tag 或用户指定 Tag 下载 GitHub zip → 剥顶层目录
//! → 排除受保护路径 → 备份 → 覆盖业务目录 → 依赖清单有变化则自动重跑依赖安装 → 服务在运行则重启。
//!
//! 首次初始化（[`crate::bootstrap::fetch_code_blocking`]）复用本模块的安全解压
//! [`extract_archive`]：两条路径共用同一套路径穿越防护与顶层目录剥离逻辑。
//!
//! 安全要点：
//! - **路径穿越防护**：zip 条目名必须经过 [`resolve_entry_path`] 校验（拒绝 `..`、
//!   绝对路径、盘符），落盘前再断言目标仍在临时目录内；
//! - **受保护路径**：判定前先经 [`normalize_rel_path`] 归一化（折叠 `//`、`.`、`..`
//!   并做大小写折叠），避免被 `shipping-auto//.pw-profile/...` 之类的写法绕过；
//! - **可回滚**：覆盖前把将被覆盖的现存文件全量备份到 `appData/backups/<timestamp>/`，
//!   中途失败自动回滚；成功后只保留最近一次备份。
//!
//! 受保护数据（绝不覆盖/删除）：
//! - `shipping-auto/.pw-profile/`（浏览器登录态）
//! - `packing-auto/.pw-profile/`（浏览器登录态）
//! - `.web-runs/`（运行日志）
//! - `login-auto/shots/`、`shipping-auto/shots/`、`packing-auto/shots/`（截图）
//! - `.login-state.json`
//! - 任意层级的 `node_modules/` 与 `.git/`

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::bootstrap;
use crate::config;
use crate::proc_util;
use crate::service::{self, Phase};

/// 受保护目录前缀（相对业务目录、小写、`/` 分隔、以 `/` 结尾）。
const PROTECTED_PREFIXES: &[&str] = &[
    "shipping-auto/.pw-profile/",
    "shipping-auto/shots/",
    "packing-auto/.pw-profile/",
    "packing-auto/shots/",
    ".web-runs/",
    "login-auto/shots/",
];

/// 受保护文件（小写）。
const PROTECTED_FILES: &[&str] = &[".login-state.json"];

/// 任意层级都排除的目录名。
const EXCLUDED_DIRS: &[&str] = &["node_modules", ".git"];

/// 业务目录已知的顶层条目：顶层与它们同名时不视为压缩包根目录（D6）。
const KNOWN_TOP_LEVEL: &[&str] = &[
    "web",
    "shared",
    "shipping-auto",
    "packing-auto",
    "login-auto",
    ".web-runs",
    ".git",
    "node_modules",
];

/// 单个版本标签相对于本地版本的关系（用于前端展示升级/当前/回退提示）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum VersionRelation {
    Newer,
    Current,
    Older,
}

/// 远端可用的业务版本 Tag 条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionTag {
    /// Git 原始标签名（如 `v1.0.22`），用于拼装 `/archive/refs/tags/<tag>.zip`
    pub tag: String,
    /// 去掉前导 `v` 后的展示版本号（如 `1.0.22`）
    pub version: String,
    /// 相对当前本地版本的关系；本地版本未知时为 `None`
    pub relation: Option<VersionRelation>,
    /// 该版本 Tag 的描述（来自 Git 附注标签说明或对应提交主题），未知时为 `None`
    pub description: Option<String>,
}

/// 更新检查结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub has_update: bool,
    pub local_version: String,
    pub remote_version: Option<String>,
    pub latest_tag: Option<String>,
    pub available_tags: Vec<VersionTag>,
    pub message: Option<String>,
}

/// 执行更新 / 切换版本后的返回结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResult {
    /// 实际安装的 Git Tag 名（如 `v1.0.22`）
    pub tag: String,
    /// 更新完成后本地 `package.json` 读出的版本号
    pub local_version: String,
}

/// 全局更新互斥锁：防止并发执行两次覆盖式更新把业务目录写乱。
static UPDATING: AtomicBool = AtomicBool::new(false);

struct UpdateGuard;

impl UpdateGuard {
    fn acquire() -> anyhow::Result<Self> {
        if UPDATING.swap(true, AtomicOrdering::SeqCst) {
            anyhow::bail!("更新正在进行中，请等待当前更新完成。");
        }
        Ok(Self)
    }
}

impl Drop for UpdateGuard {
    fn drop(&mut self) {
        UPDATING.store(false, AtomicOrdering::SeqCst);
    }
}

/// 覆盖计划项。
struct CopyPlan {
    src: PathBuf,
    rel: String,
    /// 覆盖前的旧文件备份路径；`None` 表示目标是新文件（回滚时删除即可）
    backup: Option<PathBuf>,
}

/// 生成 `dest` 同目录下的临时文件路径（用于「先写临时文件再 rename」的原子替换）。
fn sibling_temp_path(dest: &Path) -> PathBuf {
    let name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temp_name = format!(".{name}.autoupdate.tmp");
    match dest.parent() {
        Some(parent) => parent.join(temp_name),
        None => PathBuf::from(temp_name),
    }
}

/// 向前端发送更新过程日志。
fn emit_log(app: &AppHandle, line: &str) {
    service::append_log_line(app, &format!("[update] {line}"));
    let _ = app.emit("update-log", line.to_string());
}

/// 构造 HTTP 客户端。
fn http_client(timeout: Duration) -> anyhow::Result<reqwest::blocking::Client> {
    reqwest::blocking::Client::builder()
        .user_agent(concat!("auto-console-shell/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(timeout.min(Duration::from_secs(8)))
        .timeout(timeout)
        .build()
        .map_err(|e| anyhow::anyhow!("创建 HTTP 客户端失败：{e}"))
}

/// 同步 GET 原始字节（用于 Git Smart HTTP `info/refs`）。
fn fetch_bytes(url: &str, accept: Option<&str>) -> anyhow::Result<Vec<u8>> {
    let client = http_client(Duration::from_secs(15))?;
    let mut req = client.get(url);
    if let Some(header) = accept {
        req = req.header("Accept", header);
    }
    req.send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.bytes())
        .map(|b| b.to_vec())
        .map_err(|e| anyhow::anyhow!("网络请求失败：{e}"))
}

/// 同步 POST 原始字节（用于 Git Smart HTTP `git-upload-pack`）。
fn post_bytes(
    url: &str,
    body: &[u8],
    content_type: &str,
    accept: &str,
) -> anyhow::Result<Vec<u8>> {
    let client = http_client(Duration::from_secs(20))?;
    client
        .post(url)
        .header("Content-Type", content_type)
        .header("Accept", accept)
        .body(body.to_vec())
        .send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.bytes())
        .map(|b| b.to_vec())
        .map_err(|e| anyhow::anyhow!("网络请求失败：{e}"))
}

/// 同步 GET 文本（用于 GitHub API / jsDelivr API）。
fn fetch_text(url: &str, accept: Option<&str>) -> anyhow::Result<String> {
    let client = http_client(Duration::from_secs(15))?;
    let mut req = client.get(url);
    if let Some(header) = accept {
        req = req.header("Accept", header);
    }
    req.send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.text())
        .map_err(|e| anyhow::anyhow!("网络请求失败：{e}"))
}

/// 从远端 `package.json` 文本中解析 `version` 字段。
#[cfg(test)]
fn parse_package_version(body: &str) -> anyhow::Result<String> {
    serde_json::from_str::<serde_json::Value>(body)
        .map_err(|e| anyhow::anyhow!("远端 package.json 格式无效：{e}"))?
        .get("version")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| anyhow::anyhow!("远端 package.json 缺少 version 字段"))
}

/// 归一化仓库地址已移入 [`config`]（仓库地址现在是写死的常量）。

/// 读取本地业务 package.json 的 version。
pub fn read_local_version(dir: &Path) -> String {
    fs::read_to_string(dir.join("package.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(|s| s.to_string()))
        .unwrap_or_else(|| "未知".into())
}

// ---------------------------------------------------------------------------
// 版本比较（D12：semver 解析 + 非标准串容错）
// ---------------------------------------------------------------------------

/// 版本串归一化：去 `v` 前缀与首尾空白、核心段补零到三段、多余段丢弃（视作 build metadata）。
fn normalize_version(v: &str) -> String {
    let trimmed = v.trim();
    let trimmed = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let (core, suffix) = match trimmed.find(|c: char| c == '-' || c == '+') {
        Some(idx) => trimmed.split_at(idx),
        None => (trimmed, ""),
    };
    let parts: Vec<&str> = core.split('.').collect();
    let mut core_parts: Vec<&str> = parts.iter().take(3).copied().collect();
    while core_parts.len() < 3 {
        core_parts.push("0");
    }
    format!("{}{}", core_parts.join("."), suffix)
}

/// 回退比较：按 `.`/`-`/`+` 切分取数字逐段比较（用于 semver 解析失败的非标准版本串）。
fn compare_numeric(a: &str, b: &str) -> Ordering {
    let parse = |v: &str| -> Vec<u64> {
        v.split(|c: char| c == '.' || c == '-' || c == '+')
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let (pa, pb) = (parse(a), parse(b));
    let len = pa.len().max(pb.len());
    for i in 0..len {
        let x = pa.get(i).copied().unwrap_or(0);
        let y = pb.get(i).copied().unwrap_or(0);
        if x != y {
            return x.cmp(&y);
        }
    }
    Ordering::Equal
}

/// 版本比较：优先用 semver 语义（正确处理预发布标签），解析失败时回退到数字比较。
///
/// 容错：忽略 `v` 前缀与首尾空白、`1.0` 自动补零为 `1.0.0`。
///
/// 注意必须用 `cmp_precedence`：`Version` 的 `Ord` 是派生实现，会把 build metadata
/// 也比进去（`1.0.0+build.5 > 1.0.0`），而 semver 规定 build metadata 不参与排序。
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let (na, nb) = (normalize_version(a), normalize_version(b));
    match (semver::Version::parse(&na), semver::Version::parse(&nb)) {
        (Ok(va), Ok(vb)) => va.cmp_precedence(&vb),
        _ => compare_numeric(&na, &nb),
    }
}

// ---------------------------------------------------------------------------
// Tag 校验、过滤、排序与多源解析
// ---------------------------------------------------------------------------

/// 校验 Git Tag 名是否安全合法（防止拼入 URL 时出现路径穿越、查询参数注入等风险）。
pub(crate) fn validate_tag_name(tag: &str) -> Result<String, String> {
    let trimmed = tag.trim();
    if trimmed.is_empty() {
        return Err("版本标签不能为空".to_string());
    }
    if trimmed.len() > 128 {
        return Err(format!("版本标签过长：{}", trimmed.len()));
    }
    if trimmed.starts_with('.') || trimmed.starts_with('-') || trimmed.ends_with('.') {
        return Err(format!("版本标签格式不合法：{trimmed}"));
    }
    if trimmed.contains("..") {
        return Err(format!("版本标签不得包含连续点号：{trimmed}"));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
    {
        return Err(format!("版本标签包含不允许的字符：{trimmed}"));
    }
    Ok(trimmed.to_string())
}

/// 判断一个 Git Tag 是否属于业务代码版本标签（如 `v1.0.22`、`v2.0.0-rc.1`），
/// 自动排除桌面壳 Release 标签（`shell-v1.0.3`）、日期标签（`2026-12-25`）及其他非版本标签。
///
/// 返回 `(原始 tag 名, 去掉前导 v 的版本号)`。
pub(crate) fn parse_business_tag(tag: &str) -> Option<(String, String)> {
    let clean = validate_tag_name(tag).ok()?;
    let ver = clean
        .strip_prefix('v')
        .or_else(|| clean.strip_prefix('V'))
        .unwrap_or(&clean);
    let (core, _) = match ver.find(|c: char| c == '-' || c == '+') {
        Some(idx) => ver.split_at(idx),
        None => (ver, ""),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if !(2..=3).contains(&parts.len()) {
        return None;
    }
    if !parts
        .iter()
        .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let normalized = normalize_version(ver);
    semver::Version::parse(&normalized).ok()?;
    let version = ver.to_string();
    Some((clean, version))
}

/// 判断本地版本串是否可作为有效 semver 参与关系判定（过滤 `"未知"` / `"未初始化"`）。
fn is_valid_local_version(local: &str) -> bool {
    parse_business_tag(local).is_some()
}

/// 过滤出合法的业务版本 Tag，去重并按版本号从高到低排序。
pub(crate) fn filter_and_sort_business_tags(
    raw_tags: Vec<String>,
    local_version: Option<&str>,
) -> Vec<VersionTag> {
    let valid_local = local_version.filter(|v| is_valid_local_version(v));
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut tags: Vec<VersionTag> = Vec::new();

    for raw in raw_tags {
        let Some((tag, version)) = parse_business_tag(&raw) else {
            continue;
        };
        if !seen.insert(tag.clone()) {
            continue;
        }
        let relation = valid_local.map(|local| match compare_versions(&version, local) {
            Ordering::Greater => VersionRelation::Newer,
            Ordering::Equal => VersionRelation::Current,
            Ordering::Less => VersionRelation::Older,
        });
        tags.push(VersionTag { tag, version, relation, description: None });
    }

    tags.sort_by(|a, b| {
        compare_versions(&b.version, &a.version).then_with(|| b.tag.cmp(&a.tag))
    });
    tags
}

/// 解析到的远端 Tag 元数据（供 `check_update` 拉取描述使用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RemoteTagRef {
    pub tag: String,
    /// `refs/tags/<tag>` 本身指向的 OID（附注标签为 tag 对象，轻量标签为 commit）
    pub oid: Option<String>,
    /// 解引用后的提交 OID（附注标签来自 `^{}`，轻量标签与 `oid` 相同；GitHub API 亦提供）
    pub commit_oid: Option<String>,
}

/// 解析 Git Smart HTTP `info/refs?service=git-upload-pack` 响应中的全部 Tag 引用与 OID。
pub(crate) fn parse_git_info_refs_entries(body: &[u8]) -> anyhow::Result<Vec<RemoteTagRef>> {
    let mut pos = 0usize;
    let mut saw_git_data = false;
    let mut refs_order: Vec<(String, Option<String>, Option<String>)> = Vec::new();
    let mut refs_index: BTreeMap<String, usize> = BTreeMap::new();

    while pos + 4 <= body.len() {
        let len_str = std::str::from_utf8(&body[pos..pos + 4])
            .map_err(|_| anyhow::anyhow!("info/refs 响应格式无效（非 UTF-8 长度头）"))?;
        let len = usize::from_str_radix(len_str, 16)
            .map_err(|_| anyhow::anyhow!("info/refs 响应格式无效（非 Git pkt-line）"))?;
        if len <= 2 {
            pos += 4;
            continue;
        }
        if len < 4 || pos + len > body.len() {
            anyhow::bail!("info/refs 响应截断或帧长度异常");
        }
        let payload = &body[pos + 4..pos + len];
        pos += len;

        let line_bytes = match payload.iter().position(|&b| b == 0) {
            Some(idx) => &payload[..idx],
            None => payload,
        };
        let line = std::str::from_utf8(line_bytes)
            .unwrap_or("")
            .trim_end_matches(&['\r', '\n'][..]);

        if line == "# service=git-upload-pack" {
            saw_git_data = true;
            continue;
        }
        if let Some((oid, ref_name)) = line.split_once(' ') {
            if (oid.len() == 40 || oid.len() == 64)
                && oid.bytes().all(|b| b.is_ascii_hexdigit())
            {
                saw_git_data = true;
                if let Some(raw_tag) = ref_name.strip_prefix("refs/tags/") {
                    if let Some(tag) = raw_tag.strip_suffix("^{}") {
                        if !tag.is_empty() {
                            let idx = match refs_index.get(tag) {
                                Some(&idx) => idx,
                                None => {
                                    let idx = refs_order.len();
                                    refs_order.push((tag.to_string(), None, None));
                                    refs_index.insert(tag.to_string(), idx);
                                    idx
                                }
                            };
                            refs_order[idx].2 = Some(oid.to_ascii_lowercase());
                        }
                    } else if !raw_tag.is_empty() {
                        let idx = match refs_index.get(raw_tag) {
                            Some(&idx) => idx,
                            None => {
                                let idx = refs_order.len();
                                refs_order.push((raw_tag.to_string(), None, None));
                                refs_index.insert(raw_tag.to_string(), idx);
                                idx
                            }
                        };
                        refs_order[idx].1 = Some(oid.to_ascii_lowercase());
                    }
                }
            }
        }
    }

    if !saw_git_data {
        anyhow::bail!("info/refs 响应未包含有效的 Git 引用数据");
    }
    let entries = refs_order
        .into_iter()
        .filter_map(|(tag, oid, peeled)| {
            let commit_oid = peeled.or_else(|| oid.clone());
            oid.as_ref()?;
            Some(RemoteTagRef { tag, oid, commit_oid })
        })
        .collect();
    Ok(entries)
}

/// 解析 Git Smart HTTP `info/refs?service=git-upload-pack` 响应中的全部 Tag 名。
///
/// 按 Git pkt-line 帧格式解析，自动拒绝 HTML 错误页或截断响应，并跳过附注标签解引用项（`^{}`）。
#[cfg(test)]
pub(crate) fn parse_git_info_refs_tags(body: &[u8]) -> anyhow::Result<Vec<String>> {
    Ok(parse_git_info_refs_entries(body)?
        .into_iter()
        .map(|entry| entry.tag)
        .collect())
}

/// 解析 GitHub REST API `/repos/<owner>/<repo>/tags` 返回的 Tag 列表与提交 SHA。
fn parse_github_tags_api_entries(body: &str) -> anyhow::Result<Vec<RemoteTagRef>> {
    let arr = serde_json::from_str::<serde_json::Value>(body)
        .map_err(|e| anyhow::anyhow!("GitHub Tags API 响应 JSON 无效：{e}"))?
        .as_array()
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("GitHub Tags API 响应不是数组（可能被限流或拦截）"))?;
    let mut entries = Vec::with_capacity(arr.len());
    for item in arr {
        if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                let commit_oid = item
                    .get("commit")
                    .and_then(|c| c.get("sha"))
                    .and_then(|s| s.as_str())
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty());
                entries.push(RemoteTagRef {
                    tag: trimmed.to_string(),
                    oid: None,
                    commit_oid,
                });
            }
        }
    }
    Ok(entries)
}

/// 解析 GitHub REST API `/repos/<owner>/<repo>/tags` 返回的 Tag 列表。
#[cfg(test)]
pub(crate) fn parse_github_tags_api(body: &str) -> anyhow::Result<Vec<String>> {
    Ok(parse_github_tags_api_entries(body)?
        .into_iter()
        .map(|entry| entry.tag)
        .collect())
}

/// 解析 jsDelivr Data API `/v1/packages/gh/<owner>/<repo>` 返回的版本列表。
///
/// jsDelivr 会把 GitHub 上的 `v1.0.22` 标签归一化为 `"1.0.22"`，这里按本仓库 `v<version>`
/// 标签约定为纯数字起头的版本补回 `v` 前缀（非数字起头的如 `shell-v1.0.3` 保持原样供后续过滤）。
pub(crate) fn parse_jsdelivr_tags_api(body: &str) -> anyhow::Result<Vec<String>> {
    let root = serde_json::from_str::<serde_json::Value>(body)
        .map_err(|e| anyhow::anyhow!("jsDelivr API 响应 JSON 无效：{e}"))?;
    let versions = root
        .get("versions")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow::anyhow!("jsDelivr API 响应缺少 versions 数组"))?;
    let mut tags = Vec::with_capacity(versions.len());
    for item in versions {
        if let Some(ver) = item.get("version").and_then(|v| v.as_str()) {
            let trimmed = ver.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.as_bytes().first().is_some_and(|b| b.is_ascii_digit()) {
                tags.push(format!("v{trimmed}"));
            } else {
                tags.push(trimmed.to_string());
            }
        }
    }
    Ok(tags)
}

#[derive(Clone, Copy)]
enum TagSourceKind {
    GitInfoRefs,
    GitHubApi,
    JsDelivrApi,
}

struct TagSource {
    kind: TagSourceKind,
    url: String,
}

/// 构造远端 Tag 列表候选源（优先级：Git Smart HTTP 直连与镜像 → GitHub API → jsDelivr CDN）。
fn tag_list_sources() -> Vec<TagSource> {
    let mut sources: Vec<TagSource> = config::git_info_refs_urls()
        .into_iter()
        .map(|url| TagSource { kind: TagSourceKind::GitInfoRefs, url })
        .collect();
    if let Some(url) = config::github_tags_api_url() {
        sources.push(TagSource { kind: TagSourceKind::GitHubApi, url });
    }
    if let Some(url) = config::jsdelivr_tags_api_url() {
        sources.push(TagSource { kind: TagSourceKind::JsDelivrApi, url });
    }
    sources
}

struct FetchedRemoteTags {
    entries: Vec<RemoteTagRef>,
    /// 若通过 `GitInfoRefs` 获取成功，记录其 URL 以便优先同源请求 `git-upload-pack`
    info_refs_url: Option<String>,
}

/// 从多个候选源按顺序获取远端原始 Tag 列表，返回第一个成功源的结果。
fn fetch_remote_tags(log: &dyn Fn(&str)) -> anyhow::Result<FetchedRemoteTags> {
    let sources = tag_list_sources();
    let total = sources.len();
    let mut errors: Vec<String> = Vec::with_capacity(total);
    for (idx, source) in sources.iter().enumerate() {
        let n = idx + 1;
        log(&format!("获取版本标签（源 {n}/{total}）：{}", source.url));
        let res = match source.kind {
            TagSourceKind::GitInfoRefs => fetch_bytes(&source.url, None)
                .and_then(|b| parse_git_info_refs_entries(&b))
                .map(|entries| FetchedRemoteTags {
                    entries,
                    info_refs_url: Some(source.url.clone()),
                }),
            TagSourceKind::GitHubApi => fetch_text(&source.url, Some("application/vnd.github+json"))
                .and_then(|t| parse_github_tags_api_entries(&t))
                .map(|entries| FetchedRemoteTags {
                    entries,
                    info_refs_url: None,
                }),
            TagSourceKind::JsDelivrApi => {
                fetch_text(&source.url, Some("application/json"))
                    .and_then(|t| parse_jsdelivr_tags_api(&t))
                    .map(|tags| FetchedRemoteTags {
                        entries: tags
                            .into_iter()
                            .map(|tag| RemoteTagRef { tag, oid: None, commit_oid: None })
                            .collect(),
                        info_refs_url: None,
                    })
            }
        };
        match res {
            Ok(fetched) => return Ok(fetched),
            Err(err) => {
                if n < total {
                    log(&format!("源 {n}/{total} 失败（{err}），尝试下一个源..."));
                } else {
                    log(&format!("源 {n}/{total} 失败（{err}）。"));
                }
                errors.push(format!("[{n}/{total}] {}：{err}", source.url));
            }
        }
    }
    anyhow::bail!("所有 {total} 个标签源均失败：\n{}", errors.join("\n"))
}

/// 获取远端最新的业务版本 Tag（供首次初始化与默认升级使用）。
pub(crate) fn resolve_latest_business_tag(
    log: &dyn Fn(&str),
) -> anyhow::Result<Option<VersionTag>> {
    let fetched = fetch_remote_tags(log)?;
    let raw: Vec<String> = fetched.entries.into_iter().map(|e| e.tag).collect();
    let tags = filter_and_sort_business_tags(raw, None);
    Ok(tags.into_iter().next())
}

// ---------------------------------------------------------------------------
// Tag 描述解析：Git Smart HTTP pack + GitHub Commits API 兜底
// ---------------------------------------------------------------------------

/// 清洗并提取单行 Tag/提交描述，去掉重复的前导 `<tag>:` / `<version>:` 前缀。
pub(crate) fn normalize_tag_description(tag: &str, raw_message: &str) -> Option<String> {
    let first_line = raw_message
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with("-----BEGIN PGP SIGNATURE-----"))?;

    let trimmed_tag = tag.trim();
    let version = trimmed_tag
        .strip_prefix('v')
        .or_else(|| trimmed_tag.strip_prefix('V'))
        .unwrap_or(trimmed_tag);

    let mut body = first_line;
    let lower_line = first_line.to_ascii_lowercase();
    for prefix in [trimmed_tag, version] {
        if prefix.is_empty() {
            continue;
        }
        let lower_prefix = prefix.to_ascii_lowercase();
        if lower_line.starts_with(&lower_prefix) {
            let rest = &first_line[prefix.len()..];
            let valid_boundary = rest.is_empty()
                || rest.starts_with(':')
                || rest.starts_with('：')
                || rest.starts_with('-')
                || rest.chars().next().is_some_and(char::is_whitespace);
            if valid_boundary {
                body = rest.trim_start_matches(|c: char| {
                    c == ':' || c == '：' || c == '-' || c.is_whitespace()
                });
                break;
            }
        }
    }

    let cleaned = body.trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

fn encode_pkt_line(payload: &str) -> Vec<u8> {
    let total = payload.len() + 4;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(format!("{total:04x}").as_bytes());
    out.extend_from_slice(payload.as_bytes());
    out
}

/// 构造 `git-upload-pack` 请求体：仅拉取目标 Tag 与其提交对象（`filter tree:0` + `deepen 1`）。
fn build_upload_pack_tag_request(oids: &[String]) -> Vec<u8> {
    let mut body = Vec::new();
    for (idx, oid) in oids.iter().enumerate() {
        if idx == 0 {
            body.extend_from_slice(&encode_pkt_line(&format!("want {oid} no-progress filter\n")));
        } else {
            body.extend_from_slice(&encode_pkt_line(&format!("want {oid}\n")));
        }
    }
    body.extend_from_slice(&encode_pkt_line("filter tree:0\n"));
    body.extend_from_slice(&encode_pkt_line("deepen 1\n"));
    body.extend_from_slice(b"0000");
    body.extend_from_slice(&encode_pkt_line("done\n"));
    body
}

/// 最小 SHA-1 实现（RFC 3174），仅用于计算 Git `commit` 对象 OID 以匹配轻量级标签。
fn git_object_sha1_hex(kind: &str, data: &[u8]) -> String {
    let header = format!("{kind} {}\0", data.len());
    let total_len = (header.len() + data.len()) as u64;
    let mut msg = Vec::with_capacity(header.len() + data.len() + 72);
    msg.extend_from_slice(header.as_bytes());
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&(total_len * 8).to_be_bytes());

    let mut h: [u32; 5] = [0x6745_2301, 0xEFCD_AB89, 0x98BA_DCFE, 0x1032_5476, 0xC3D2_E1F0];
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for (idx, word) in chunk.chunks_exact(4).enumerate() {
            w[idx] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDCu32),
                _ => (b ^ c ^ d, 0xCA62_C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    format!("{:08x}{:08x}{:08x}{:08x}{:08x}", h[0], h[1], h[2], h[3], h[4])
}

pub(crate) struct ParsedPackObjects {
    /// `tag_name -> (target_commit_oid, raw_tag_message)`
    tag_objects: BTreeMap<String, (Option<String>, String)>,
    /// `commit_oid -> raw_commit_message`
    commit_messages: BTreeMap<String, String>,
}

fn locate_pack_offset(body: &[u8]) -> anyhow::Result<usize> {
    let mut pos = 0usize;
    while pos + 4 <= body.len() {
        if &body[pos..pos + 4] == b"PACK" {
            return Ok(pos);
        }
        let Ok(len_str) = std::str::from_utf8(&body[pos..pos + 4]) else {
            anyhow::bail!("git-upload-pack 响应格式无效（未找到 PACK 头）");
        };
        let Ok(len) = usize::from_str_radix(len_str, 16) else {
            anyhow::bail!("git-upload-pack 响应格式无效（非 Git pkt-line 或 PACK）");
        };
        if len <= 2 {
            pos += 4;
            continue;
        }
        if len < 4 || pos + len > body.len() {
            anyhow::bail!("git-upload-pack 响应截断或帧长度异常");
        }
        pos += len;
    }
    anyhow::bail!("git-upload-pack 响应未包含 PACK 数据");
}

fn inflate_pack_entry(input: &[u8]) -> anyhow::Result<(Vec<u8>, usize)> {
    const MAX_OBJECT_BYTES: usize = 4 * 1024 * 1024;
    let mut decomp = flate2::Decompress::new(true);
    let mut out = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let before_in = decomp.total_in() as usize;
        if before_in > input.len() {
            anyhow::bail!("PACK 对象输入越界");
        }
        let status = decomp
            .decompress(&input[before_in..], &mut buf, flate2::FlushDecompress::None)
            .map_err(|e| anyhow::anyhow!("PACK 对象解压失败：{e}"))?;
        let produced = decomp.total_out() as usize - out.len();
        if out.len() + produced > MAX_OBJECT_BYTES {
            anyhow::bail!("PACK 对象体积超过上限");
        }
        out.extend_from_slice(&buf[..produced]);
        match status {
            flate2::Status::StreamEnd => return Ok((out, decomp.total_in() as usize)),
            flate2::Status::Ok | flate2::Status::BufError => {
                if decomp.total_in() as usize == before_in && produced == 0 {
                    anyhow::bail!("PACK 对象解压提前结束或数据截断");
                }
            }
        }
    }
}

/// 解析 `git-upload-pack` 返回的 PACK 流，提取附注标签说明与提交说明。
pub(crate) fn parse_pack_tag_descriptions(body: &[u8]) -> anyhow::Result<ParsedPackObjects> {
    let pack_start = locate_pack_offset(body)?;
    let pack = &body[pack_start..];
    if pack.len() < 12 || &pack[..4] != b"PACK" {
        anyhow::bail!("PACK 头部不完整");
    }
    let version = u32::from_be_bytes([pack[4], pack[5], pack[6], pack[7]]);
    if version != 2 && version != 3 {
        anyhow::bail!("不支持的 PACK 版本：{version}");
    }
    let count = u32::from_be_bytes([pack[8], pack[9], pack[10], pack[11]]) as usize;
    let mut pos = 12usize;
    let mut tag_objects = BTreeMap::new();
    let mut commit_messages = BTreeMap::new();

    for _ in 0..count {
        if pos >= pack.len() {
            anyhow::bail!("PACK 对象数量与实际数据不符（提前结束）");
        }
        let mut byte = pack[pos];
        pos += 1;
        let otype = (byte >> 4) & 7;
        while (byte & 0x80) != 0 {
            if pos >= pack.len() {
                anyhow::bail!("PACK 对象头部截断");
            }
            byte = pack[pos];
            pos += 1;
        }
        if otype == 6 {
            // OBJ_OFS_DELTA：跳过变长负偏移
            loop {
                if pos >= pack.len() {
                    anyhow::bail!("PACK OFS_DELTA 偏移截断");
                }
                let d = pack[pos];
                pos += 1;
                if (d & 0x80) == 0 {
                    break;
                }
            }
        } else if otype == 7 {
            // OBJ_REF_DELTA：跳过 20 字节基对象 OID
            if pos + 20 > pack.len() {
                anyhow::bail!("PACK REF_DELTA 基对象截断");
            }
            pos += 20;
        }

        let (data, consumed) = inflate_pack_entry(&pack[pos..])?;
        pos += consumed;

        match otype {
            4 => {
                let text = String::from_utf8_lossy(&data);
                let (header, message) = text.split_once("\n\n").unwrap_or((&text, ""));
                let mut tag_name: Option<String> = None;
                let mut target_oid: Option<String> = None;
                for line in header.lines() {
                    if let Some(name) = line.strip_prefix("tag ") {
                        tag_name = Some(name.trim().to_string());
                    } else if let Some(obj) = line.strip_prefix("object ") {
                        target_oid = Some(obj.trim().to_ascii_lowercase());
                    }
                }
                if let Some(name) = tag_name.filter(|n| !n.is_empty()) {
                    tag_objects.insert(name, (target_oid, message.to_string()));
                }
            }
            1 => {
                let sha = git_object_sha1_hex("commit", &data);
                let text = String::from_utf8_lossy(&data);
                let message = text.split_once("\n\n").map(|(_, m)| m).unwrap_or("");
                commit_messages.insert(sha, message.to_string());
            }
            _ => {}
        }
    }

    Ok(ParsedPackObjects { tag_objects, commit_messages })
}

fn upload_pack_urls_preferring(info_refs_url: Option<&str>) -> Vec<String> {
    let mut urls = Vec::new();
    if let Some(refs_url) = info_refs_url {
        if let Some(base) = refs_url.strip_suffix("/info/refs?service=git-upload-pack") {
            urls.push(format!("{base}/git-upload-pack"));
        }
    }
    for url in config::git_upload_pack_urls() {
        if !urls.contains(&url) {
            urls.push(url);
        }
    }
    urls
}

fn fetch_descriptions_via_upload_pack(
    tags: &[VersionTag],
    ref_map: &BTreeMap<String, &RemoteTagRef>,
    info_refs_url: Option<&str>,
) -> anyhow::Result<BTreeMap<String, String>> {
    let mut wants: Vec<String> = Vec::new();
    let mut seen_oids: BTreeSet<String> = BTreeSet::new();
    for item in tags {
        if let Some(entry) = ref_map.get(&item.tag) {
            if let Some(oid) = &entry.oid {
                if seen_oids.insert(oid.clone()) {
                    wants.push(oid.clone());
                }
            }
        }
    }
    if wants.is_empty() {
        return Ok(BTreeMap::new());
    }

    let req_body = build_upload_pack_tag_request(&wants);
    let urls = upload_pack_urls_preferring(info_refs_url);
    let (_, parsed) = proc_util::try_urls(
        &urls,
        |url| {
            let bytes = post_bytes(
                url,
                &req_body,
                "application/x-git-upload-pack-request",
                "application/x-git-upload-pack-result",
            )?;
            parse_pack_tag_descriptions(&bytes)
        },
        |_, _, _| {},
        |_, _, _, _| {},
    )?;

    let mut descriptions = BTreeMap::new();
    for item in tags {
        let mut desc: Option<String> = None;
        let mut target_commit = ref_map
            .get(&item.tag)
            .and_then(|e| e.commit_oid.clone());

        if let Some((tag_target, raw_msg)) = parsed.tag_objects.get(&item.tag) {
            desc = normalize_tag_description(&item.tag, raw_msg);
            if target_commit.is_none() {
                target_commit = tag_target.clone();
            }
        }
        if desc.is_none() {
            if let Some(commit_sha) = &target_commit {
                if let Some(raw_commit_msg) = parsed.commit_messages.get(commit_sha) {
                    desc = normalize_tag_description(&item.tag, raw_commit_msg);
                }
            }
        }
        if let Some(text) = desc {
            descriptions.insert(item.tag.clone(), text);
        }
    }
    Ok(descriptions)
}

fn parse_github_commits_api(body: &str) -> anyhow::Result<BTreeMap<String, String>> {
    let arr = serde_json::from_str::<serde_json::Value>(body)
        .map_err(|e| anyhow::anyhow!("GitHub Commits API 响应 JSON 无效：{e}"))?
        .as_array()
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("GitHub Commits API 响应不是数组"))?;
    let mut map = BTreeMap::new();
    for item in arr {
        let sha = item
            .get("sha")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase());
        let message = item
            .get("commit")
            .and_then(|c| c.get("message"))
            .and_then(|m| m.as_str());
        if let (Some(sha), Some(msg)) = (sha, message) {
            if !sha.is_empty() {
                map.insert(sha, msg.to_string());
            }
        }
    }
    Ok(map)
}

fn enrich_tag_descriptions(
    tags: &mut [VersionTag],
    entries: &[RemoteTagRef],
    info_refs_url: Option<&str>,
    log: &dyn Fn(&str),
) {
    if tags.is_empty() {
        return;
    }
    let ref_map: BTreeMap<String, &RemoteTagRef> =
        entries.iter().map(|e| (e.tag.clone(), e)).collect();

    let has_git_oids = tags
        .iter()
        .any(|t| ref_map.get(&t.tag).and_then(|e| e.oid.as_ref()).is_some());
    if has_git_oids {
        match fetch_descriptions_via_upload_pack(tags, &ref_map, info_refs_url) {
            Ok(descs) => {
                for item in tags.iter_mut() {
                    if let Some(d) = descs.get(&item.tag) {
                        item.description = Some(d.clone());
                    }
                }
            }
            Err(err) => {
                log(&format!("获取 Tag 说明失败（不影响版本切换）：{err}"));
            }
        }
    }

    let needs_commit_fallback = tags.iter().any(|t| {
        t.description.is_none()
            && ref_map
                .get(&t.tag)
                .and_then(|e| e.commit_oid.as_ref())
                .is_some()
    });
    if needs_commit_fallback {
        if let Some(url) = config::github_commits_api_url() {
            match fetch_text(&url, Some("application/vnd.github+json"))
                .and_then(|body| parse_github_commits_api(&body))
            {
                Ok(commits) => {
                    for item in tags.iter_mut() {
                        if item.description.is_some() {
                            continue;
                        }
                        if let Some(sha) = ref_map
                            .get(&item.tag)
                            .and_then(|e| e.commit_oid.as_ref())
                        {
                            if let Some(msg) = commits.get(sha) {
                                item.description = normalize_tag_description(&item.tag, msg);
                            }
                        }
                    }
                }
                Err(err) => {
                    log(&format!("通过 GitHub 提交列表补充 Tag 说明失败（不影响版本切换）：{err}"));
                }
            }
        }
    }
}
// ---------------------------------------------------------------------------
// 受保护路径（D2：分量归一化 + 大小写折叠）
// ---------------------------------------------------------------------------

/// 归一化相对路径：统一分隔符、丢弃空段与 `.`、遇 `..` 弹栈、转小写。
///
/// 文件系统会把 `a//b`、`a/./b`、`a/x/../b` 折叠成同一路径，大小写不敏感文件系统
/// （macOS/Windows）还会折叠大小写；因此受保护判定必须先把路径归一化，否则可被绕过。
pub(crate) fn normalize_rel_path(rel: &str) -> String {
    let unified = rel.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in unified.split('/') {
        match seg {
            "" | "." => continue,
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/").to_lowercase()
}

/// 判断（相对业务目录的）路径是否受保护：更新时一律跳过。
pub fn is_protected(rel: &str) -> bool {
    let norm = normalize_rel_path(rel);
    if norm.is_empty() {
        return false;
    }
    if PROTECTED_FILES.contains(&norm.as_str()) {
        return true;
    }
    if PROTECTED_PREFIXES.iter().any(|p| norm.starts_with(p)) {
        return true;
    }
    // 任意层级的 node_modules / .git
    norm.split('/').any(|seg| EXCLUDED_DIRS.contains(&seg))
}

// ---------------------------------------------------------------------------
// zip 条目路径解析（D1：路径穿越防护；D6：顶层目录剥离校验）
// ---------------------------------------------------------------------------

/// 校验并归一化 zip 条目名，返回安全的相对路径（**尚未剥离顶层目录**）。
///
/// 返回：
/// - `Ok(Some(rel))`：应写入 `rel`（已统一为 `/` 分隔、已折叠空段与 `.`）；
/// - `Ok(None)`：目录条目 / 空路径，跳过；
/// - `Err(msg)`：非法条目（含 `..`、绝对路径、带盘符、Windows 下的 NTFS ADS 冒号），
///   调用方必须拒绝整个更新包。
///
/// 这是本模块唯一的「entry 名 → 相对路径」入口，回归测试应直接调用它。
pub(crate) fn resolve_entry_path(entry_name: &str) -> Result<Option<String>, String> {
    let unified = entry_name.replace('\\', "/");
    if unified.trim().is_empty() {
        return Ok(None);
    }
    // 绝对路径（Unix）
    if unified.starts_with('/') {
        return Err(format!("拒绝绝对路径条目：{entry_name}"));
    }
    // 盘符（Windows）
    let bytes = unified.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return Err(format!("拒绝带盘符的条目：{entry_name}"));
    }
    // K5：Windows NTFS 备用数据流（`file.txt:stream`）可绕过普通文件语义。
    // 仅 Windows 拒绝：macOS/Linux 上 `:` 是合法文件名字符。
    #[cfg(windows)]
    {
        if unified.split('/').any(|seg| seg.contains(':')) {
            return Err(format!("拒绝包含 NTFS 备用数据流冒号的条目：{entry_name}"));
        }
    }

    let is_dir_entry = unified.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in unified.split('/') {
        match seg {
            "" | "." => continue,
            ".." => return Err(format!("拒绝包含 .. 的条目：{entry_name}")),
            other => parts.push(other),
        }
    }
    if parts.is_empty() || is_dir_entry {
        return Ok(None);
    }
    Ok(Some(parts.join("/")))
}

/// 判断压缩包是否存在统一顶层目录（GitHub archive 形如 `<repo>-<branch>/`）。
///
/// 仅当所有条目共享同一个首段、该首段不是已知业务顶层目录、且形如 `<repo>-<branch>`
/// （至少包含一个 `-`）时才返回该首段；否则返回 `None`（按原结构处理，避免误剥）。
///
/// 绝对路径 / 带盘符的恶意条目会被后续 [`resolve_entry_path`] 拒绝，这里跳过它们，
/// 以免污染「统一顶层目录」的判定。
pub(crate) fn detect_archive_root(names: &[String]) -> Option<String> {
    let mut root: Option<String> = None;
    let mut seen_valid = false;
    for name in names {
        let unified = name.replace('\\', "/");
        if unified.starts_with('/') {
            continue;
        }
        let bytes = unified.as_bytes();
        if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
            continue;
        }
        let Some(first) = unified.split('/').find(|s| !s.is_empty()) else {
            continue;
        };
        seen_valid = true;
        match &root {
            None => root = Some(first.to_string()),
            Some(existing) if existing == first => {}
            Some(_) => return None,
        }
    }
    if !seen_valid {
        return None;
    }
    let root = root?;
    if KNOWN_TOP_LEVEL.iter().any(|k| k.eq_ignore_ascii_case(&root)) {
        return None;
    }
    if !root.contains('-') {
        return None;
    }
    Some(root)
}

/// 剥离前校验（K3）：检测「混合结构包」——根级文件与疑似仓库顶层目录（`<x>-<y>/`）并存。
///
/// 判据：存在根级文件、存在形如 `<x>-<y>` 且不是已知业务顶层目录的目录、
/// 且该目录内本身带 `package.json` / `package-lock.json` / `web/server.js`（像一个仓库根）。
/// 满足则返回该顶层目录名，调用方应**拒绝本次更新**——否则会把 `repo-main/` 整目录
/// 写进业务目录，更新「看起来成功实则没生效」。
///
/// 纯扁平包（无 `x-y/` 目录或该目录下无仓库标志文件）不受影响。
pub(crate) fn detect_mixed_structure(names: &[String]) -> Option<String> {
    let mut has_root_file = false;
    let mut suspicious: Option<String> = None;
    let mut manifest_dirs: BTreeSet<String> = BTreeSet::new();

    for name in names {
        let unified = name.replace('\\', "/");
        if unified.starts_with('/') {
            continue;
        }
        let is_dir_entry = unified.ends_with('/');
        let parts: Vec<&str> = unified
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".")
            .collect();
        if parts.is_empty() {
            continue;
        }
        if parts.len() == 1 {
            if !is_dir_entry {
                has_root_file = true; // 根级文件（如 package.json / README.md）
            }
            continue;
        }
        let first = parts[0];
        // 目录内带仓库标志文件 → 该目录像一个仓库根
        let looks_like_repo_root = (parts.len() == 2
            && (parts[1] == "package.json" || parts[1] == "package-lock.json"))
            || (parts.len() == 3 && parts[1] == "web" && parts[2] == "server.js");
        if looks_like_repo_root {
            manifest_dirs.insert(first.to_string());
        }
        if suspicious.is_none()
            && first.contains('-')
            && !KNOWN_TOP_LEVEL.iter().any(|k| k.eq_ignore_ascii_case(first))
        {
            suspicious = Some(first.to_string());
        }
    }

    if !has_root_file {
        return None;
    }
    let candidate = suspicious?;
    if manifest_dirs.contains(&candidate) {
        Some(candidate)
    } else {
        None
    }
}

/// 剥掉压缩包顶层目录：`repo-main/web/server.js` → `web/server.js`。
///
/// 返回 `None` 表示该条目就是顶层目录本身或不在顶层目录之下（应跳过）。
pub(crate) fn strip_archive_root(rel: &str, root: &str) -> Option<String> {
    if rel == root {
        return None;
    }
    let prefix = format!("{root}/");
    rel.strip_prefix(&prefix).map(|rest| rest.to_string())
}

/// 解压 zip 到 `dest_root`：路径穿越防护、剥顶层目录、跳过受保护路径。
///
/// `log` 用于输出解压过程中的中文提示（在线更新传 update-log，首次初始化传 bootstrap-log），
/// 使首次下载与在线更新共用同一套安全解压逻辑。
pub fn extract_archive(
    zip_path: &Path,
    dest_root: &Path,
    log: &dyn Fn(&str),
) -> anyhow::Result<()> {
    let file = fs::File::open(zip_path).map_err(|e| anyhow::anyhow!("打开下载文件失败：{e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| anyhow::anyhow!("读取 zip 失败（文件可能损坏）：{e}"))?;

    // 第一遍：收集条目名，判断是否需要剥顶层目录
    let mut names: Vec<String> = Vec::with_capacity(archive.len());
    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| anyhow::anyhow!("读取 zip 条目失败：{e}"))?;
        names.push(entry.name().to_string());
    }
    let root = detect_archive_root(&names);
    match &root {
        Some(r) => log(&format!("检测到压缩包顶层目录 {r}/，已剥离")),
        None => {
            // K3：混合结构（根级文件 + 疑似仓库顶层目录）必须拒绝，否则会把
            // `repo-main/` 整目录写进业务目录，更新看似成功实则未生效。
            if let Some(candidate) = detect_mixed_structure(&names) {
                log(&format!(
                    "更新包结构异常：同时存在根级文件与疑似仓库目录 {candidate}/，已中止更新"
                ));
                anyhow::bail!(
                    "更新包结构异常：未找到统一的顶层目录（同时存在根级文件与 {candidate}/），已中止更新。请检查仓库打包方式。"
                );
            }
            log("压缩包无统一顶层目录，按原结构处理");
        }
    }

    // 第二遍：逐条校验并落盘
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| anyhow::anyhow!("读取 zip 条目失败：{e}"))?;
        let entry_name = entry.name().to_string();
        let rel = match resolve_entry_path(&entry_name) {
            Ok(Some(rel)) => rel,
            Ok(None) => continue, // 目录条目 / 空路径
            Err(msg) => {
                anyhow::bail!("更新包包含非法路径条目，已中止更新（安全保护）：{msg}");
            }
        };
        let rel = match &root {
            Some(r) => match strip_archive_root(&rel, r) {
                Some(inner) => inner,
                None => continue, // 顶层目录条目本身 / 不在顶层目录下的异常条目
            },
            None => rel,
        };
        if rel.is_empty() || is_protected(&rel) {
            continue; // 受保护路径 / node_modules / .git 不解压
        }
        let dest = dest_root.join(&rel);
        // 双重保险：归一化 + join 之后必须仍在目标目录内
        if !dest.starts_with(dest_root) {
            anyhow::bail!("拒绝越界写入目标：{rel}");
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| anyhow::anyhow!("创建目录失败：{e}"))?;
        }
        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .map_err(|e| anyhow::anyhow!("读取 zip 内容失败：{e}"))?;
        fs::write(&dest, &buf).map_err(|e| anyhow::anyhow!("解压写入失败：{e}"))?;
    }
    Ok(())
}

/// 判断「目录」是否受保护（用于遍历剪枝：前缀判定对目录本身也生效，
/// 避免为了生成报告而递归整棵 node_modules）。
fn dir_is_protected(rel: &str) -> bool {
    let norm = normalize_rel_path(rel);
    if norm.is_empty() {
        return false;
    }
    if norm.split('/').any(|seg| EXCLUDED_DIRS.contains(&seg)) {
        return true;
    }
    let with_slash = format!("{norm}/");
    PROTECTED_PREFIXES.iter().any(|p| with_slash.starts_with(p))
}

/// 判断是否为原子替换残留的临时文件名（`.<name>.autoupdate.tmp`）。
///
/// 进程在 `copy → rename` 之间被强杀（强退/断电）时会残留这类文件，
/// 它们不是业务文件，既不能收集也不能在「远端已移除」报告里出现。
fn is_stale_temp_name(name: &str) -> bool {
    name.starts_with('.') && name.ends_with(".autoupdate.tmp")
}

/// 递归收集目录下所有文件（绝对路径, 相对路径）。
///
/// 受保护目录（`.pw-profile`、`shots`、`.web-runs`、`node_modules`、`.git` 等）直接剪枝，
/// 既不参与回溯，也不会拖慢大目录遍历；原子替换残留的临时文件同样跳过。
fn collect_files(root: &Path, rel: &str, out: &mut Vec<(PathBuf, String)>) {
    let Ok(entries) = fs::read_dir(root.join(rel)) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let child_rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        let path = root.join(&child_rel);
        if path.is_dir() {
            if dir_is_protected(&child_rel) {
                continue; // 剪枝
            }
            collect_files(root, &child_rel, out);
        } else {
            if is_stale_temp_name(&name) {
                continue; // 残留临时文件不算业务文件
            }
            out.push((path, child_rel));
        }
    }
}

/// 递归收集目录下的残留临时文件（跳过受保护目录），用于更新前清理。
fn collect_stale_temp_files(root: &Path, rel: &str, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root.join(rel)) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let child_rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        let path = root.join(&child_rel);
        if path.is_dir() {
            if dir_is_protected(&child_rel) {
                continue; // 不进 node_modules / 受保护目录
            }
            collect_stale_temp_files(root, &child_rel, out);
        } else if is_stale_temp_name(&name) {
            out.push(path);
        }
    }
}

/// 更新开始前清理上次被中断更新残留的临时文件，并把清理条数写进 update-log。
fn cleanup_stale_temp_files(app: &AppHandle, target: &Path) {
    let mut stale: Vec<PathBuf> = Vec::new();
    collect_stale_temp_files(target, "", &mut stale);
    if stale.is_empty() {
        return;
    }
    let mut removed = 0usize;
    for path in &stale {
        if fs::remove_file(path).is_ok() {
            removed += 1;
        }
    }
    if removed > 0 {
        emit_log(app, &format!("已清理 {removed} 个上次中断残留的临时文件"));
    }
}

/// 是否为依赖清单文件（package.json / package-lock.json，含子目录）。
fn is_dep_manifest(rel: &str) -> bool {
    rel == "package.json"
        || rel == "package-lock.json"
        || rel.ends_with("/package.json")
        || rel.ends_with("/package-lock.json")
}

// ---------------------------------------------------------------------------
// 备份 / 回滚（D5）
// ---------------------------------------------------------------------------

/// 生成覆盖计划，并把将被覆盖的现存文件全量备份到 `appData/backups/<timestamp>/`。
fn prepare_plans(
    app: &AppHandle,
    target: &Path,
    files: &[(PathBuf, String)],
    target_tag: &str,
    zip_url: &str,
) -> anyhow::Result<(Vec<CopyPlan>, PathBuf)> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| anyhow::anyhow!("无法确定应用数据目录：{e}"))?;
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S%.3f").to_string();
    let backup_dir = data_dir.join("backups").join(&stamp);
    fs::create_dir_all(backup_dir.join("files"))
        .map_err(|e| anyhow::anyhow!("创建备份目录失败：{e}"))?;

    let mut plans: Vec<CopyPlan> = Vec::new();
    let mut backed_up: Vec<String> = Vec::new();
    for (src, rel) in files {
        if is_protected(rel) {
            continue;
        }
        let dest = target.join(rel);
        let backup = if dest.is_file() {
            let bp = backup_dir.join("files").join(rel);
            if let Some(parent) = bp.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| anyhow::anyhow!("创建备份子目录失败：{e}"))?;
            }
            fs::copy(&dest, &bp).map_err(|e| anyhow::anyhow!("备份文件失败（{rel}）：{e}"))?;
            backed_up.push(rel.clone());
            Some(bp)
        } else {
            None
        };
        plans.push(CopyPlan { src: src.clone(), rel: rel.clone(), backup });
    }

    let manifest = serde_json::json!({
        "timestamp": chrono::Local::now().to_rfc3339(),
        "targetTag": target_tag,
        "zipUrl": zip_url,
        "overwrittenFiles": backed_up,
    });
    fs::write(
        backup_dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap_or_default(),
    )
    .map_err(|e| anyhow::anyhow!("写入备份清单失败：{e}"))?;

    emit_log(
        app,
        &format!(
            "已备份 {} 个将被覆盖的文件到 {}",
            backed_up.len(),
            backup_dir.display()
        ),
    );
    Ok((plans, backup_dir))
}

/// 用备份把已覆盖的文件恢复到更新前状态（新文件则删除）。
fn rollback(app: &AppHandle, target: &Path, done: &[&CopyPlan]) {
    for plan in done.iter().rev() {
        let dest = target.join(&plan.rel);
        match &plan.backup {
            Some(backup) => {
                if let Err(e) = fs::copy(backup, &dest) {
                    emit_log(app, &format!("回滚失败（{}）：{e}", plan.rel));
                }
            }
            None => {
                let _ = fs::remove_file(&dest);
            }
        }
    }
    emit_log(app, "已回滚到更新前状态。");
}

/// 只保留最近一次备份，清理更早的备份目录。
fn cleanup_old_backups(app: &AppHandle, keep: &Path) {
    let Ok(data_dir) = app.path().app_data_dir() else {
        return;
    };
    let root = data_dir.join("backups");
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path != keep && path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        }
    }
    emit_log(app, &format!("已保留最近一次备份：{}", keep.display()));
}

/// 在更新日志里列出「本地存在、远端已移除」的文件（按策略不自动删除）。
fn report_removed_files(app: &AppHandle, target: &Path, files: &[(PathBuf, String)]) {
    let remote: BTreeSet<String> = files
        .iter()
        .map(|(_, rel)| normalize_rel_path(rel))
        .collect();
    let mut local: Vec<(PathBuf, String)> = Vec::new();
    collect_files(target, "", &mut local);
    let mut removed: Vec<String> = local
        .iter()
        .map(|(_, rel)| rel.clone())
        .filter(|rel| !is_protected(rel))
        .filter(|rel| !remote.contains(&normalize_rel_path(rel)))
        .collect();
    removed.sort();
    if removed.is_empty() {
        emit_log(app, "本地文件与远端一致，无残留提示。");
        return;
    }
    emit_log(
        app,
        &format!(
            "注意：以下 {} 个文件在本地存在、远端已移除（按策略不自动删除，请自行确认）：",
            removed.len()
        ),
    );
    for rel in removed.iter().take(20) {
        emit_log(app, &format!("  - {rel}"));
    }
    if removed.len() > 20 {
        emit_log(app, &format!("  ...（其余 {} 个已省略）", removed.len() - 20));
    }
}

// ---------------------------------------------------------------------------
// 检查 / 执行更新
// ---------------------------------------------------------------------------

/// 检查更新的阻塞实现。
fn check_update_blocking(app: &AppHandle) -> anyhow::Result<UpdateInfo> {
    let dir = config::business_dir(app)?;
    // 尚未完成首次初始化时不做版本比对，避免给出「可更新」的错误引导
    if !config::business_ready(&dir) {
        return Ok(UpdateInfo {
            has_update: false,
            local_version: "未初始化".to_string(),
            remote_version: None,
            latest_tag: None,
            available_tags: Vec::new(),
            message: Some("业务代码尚未初始化完成，暂时无法检查更新。".to_string()),
        });
    }
    let local = read_local_version(&dir);
    let fetched = fetch_remote_tags(&|line| emit_log(app, line))?;
    let raw_tags: Vec<String> = fetched.entries.iter().map(|e| e.tag.clone()).collect();
    let mut available_tags = filter_and_sort_business_tags(raw_tags, Some(&local));
    enrich_tag_descriptions(
        &mut available_tags,
        &fetched.entries,
        fetched.info_refs_url.as_deref(),
        &|line| emit_log(app, line),
    );
    let Some(latest) = available_tags.first().cloned() else {
        emit_log(app, "远端仓库暂无可用的业务版本标签。");
        return Ok(UpdateInfo {
            has_update: false,
            local_version: local,
            remote_version: None,
            latest_tag: None,
            available_tags: Vec::new(),
            message: Some("远端仓库暂无可用的版本标签。".to_string()),
        });
    };
    let has_update = compare_versions(&latest.version, &local) == Ordering::Greater;
    emit_log(
        app,
        &format!(
            "已获取 {} 个业务版本标签，最新：{}，本地：{}。",
            available_tags.len(),
            latest.tag,
            local
        ),
    );
    Ok(UpdateInfo {
        has_update,
        local_version: local,
        remote_version: Some(latest.version),
        latest_tag: Some(latest.tag),
        available_tags,
        message: None,
    })
}

/// 执行更新的阻塞实现。
///
/// - `target_tag = Some(tag)`：切换到指定的 Git Tag（支持升级、回退或重装）；
/// - `target_tag = None`：自动查询远端最新的业务版本 Tag 并更新。
fn perform_update_blocking(
    app: &AppHandle,
    target_tag: Option<String>,
) -> anyhow::Result<UpdateResult> {
    if bootstrap::is_running(app) {
        anyhow::bail!("初始化流程正在进行中，请等待完成后再执行更新。");
    }
    let _guard = UpdateGuard::acquire()?;

    let dir = config::ensure_business_dir(app)?;
    if !config::business_ready(&dir) {
        anyhow::bail!("业务代码尚未初始化完成，请先等待初始化或点击「重试」。");
    }
    if !dir.join("package.json").is_file() {
        anyhow::bail!("业务目录无效（缺少 package.json）：{}", dir.display());
    }

    // 解析目标版本 Tag
    let explicit_tag = target_tag
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let resolved_tag = match explicit_tag {
        Some(tag) => {
            let validated = validate_tag_name(tag).map_err(anyhow::Error::msg)?;
            emit_log(app, &format!("目标版本标签（用户指定）：{validated}"));
            validated
        }
        None => {
            let latest = resolve_latest_business_tag(&|line| emit_log(app, line))?
                .ok_or_else(|| anyhow::anyhow!("远端仓库暂无可用的版本标签，无法更新。"))?;
            emit_log(app, &format!("目标版本标签（最新）：{}", latest.tag));
            latest.tag
        }
    };

    // 0. 清理上次更新被中断（copy → rename 之间被杀）残留的临时文件
    cleanup_stale_temp_files(app, &dir);

    // 1. 下载 zip（NamedTempFile：文件名不可预测，drop 时自动清理）
    let zip_urls = config::tag_archive_zip_urls(&resolved_tag);
    let tmp_zip = tempfile::Builder::new()
        .prefix("auto-console-update-")
        .suffix(".zip")
        .tempfile()
        .map_err(|e| anyhow::anyhow!("创建临时文件失败：{e}"))?;
    let (zip_url, ()) = proc_util::try_urls(
        &zip_urls,
        |url| {
            proc_util::download_file(url, tmp_zip.path(), &|done, total| {
                if total > 0 {
                    let pct = done.saturating_mul(100) / total;
                    emit_log(
                        app,
                        &format!(
                            "下载进度 {pct}%（{} / {}）",
                            config::format_size(done),
                            config::format_size(total)
                        ),
                    );
                } else {
                    emit_log(app, &format!("已下载 {} ...", config::format_size(done)));
                }
            })?;
            proc_util::validate_zip_file(tmp_zip.path())
        },
        |idx, total, url| {
            emit_log(
                app,
                &format!("开始下载版本 {resolved_tag}（源 {idx}/{total}）：{url}"),
            );
        },
        |idx, total, _url, err| {
            if idx < total {
                emit_log(app, &format!("源 {idx}/{total} 下载失败（{err}），尝试下一个源..."));
            } else {
                emit_log(app, &format!("源 {idx}/{total} 下载失败（{err}）。"));
            }
        },
    )?;
    emit_log(app, "下载完成，正在解压 ...");

    // 2. 解压到临时目录（带路径穿越防护与顶层目录剥离）
    let tmp_dir = tempfile::Builder::new()
        .prefix("auto-console-update-")
        .tempdir()
        .map_err(|e| anyhow::anyhow!("创建临时目录失败：{e}"))?;
    extract_archive(tmp_zip.path(), tmp_dir.path(), &|line| emit_log(app, line))?;

    // 完整性校验：目标版本必须包含业务入口与 package.json，避免空包/错误 Tag 破坏现网目录
    if !config::business_ready(tmp_dir.path()) || !tmp_dir.path().join("package.json").is_file() {
        anyhow::bail!(
            "版本 {resolved_tag} 的代码包不完整（缺少 {} 或 package.json），已中止更新。",
            config::ENTRY_FILE
        );
    }

    // 3. 收集待覆盖文件
    let mut files: Vec<(PathBuf, String)> = Vec::new();
    collect_files(tmp_dir.path(), "", &mut files);
    if files.is_empty() {
        anyhow::bail!("更新包内容为空或格式不正确");
    }
    emit_log(
        app,
        &format!(
            "更新包共 {} 个有效文件，开始备份并覆盖（自动跳过受保护路径、node_modules、.git）...",
            files.len()
        ),
    );

    // 4. 备份将被覆盖的现存文件 + 生成覆盖计划
    let (plans, backup_dir) = prepare_plans(app, &dir, &files, &resolved_tag, &zip_url)?;

    // 5. 覆盖前检测依赖清单是否变化
    let mut deps_changed = false;
    for plan in &plans {
        if is_dep_manifest(&plan.rel) {
            let old = fs::read(dir.join(&plan.rel)).unwrap_or_default();
            let new = fs::read(&plan.src).unwrap_or_default();
            if old != new {
                deps_changed = true;
            }
        }
    }

    // 6. 覆盖到业务目录；任一步失败立即回滚
    let was_running = service::current_status(app).phase == Phase::Running;
    let mut copied = 0usize;
    let mut done: Vec<&CopyPlan> = Vec::new();
    for plan in &plans {
        let dest = dir.join(&plan.rel);
        // 先登记再复制：即使写到一半失败，目标文件也必须进入回滚集合
        done.push(plan);
        // 先写同目录临时文件再 rename 原子替换：中途失败（如磁盘满）不会留下截断的目标文件
        let tmp_dest = sibling_temp_path(&dest);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| anyhow::anyhow!("创建目录失败：{e}"))?;
        }
        let result = fs::copy(&plan.src, &tmp_dest).and_then(|_| fs::rename(&tmp_dest, &dest));
        if let Err(e) = result {
            let _ = fs::remove_file(&tmp_dest);
            emit_log(app, &format!("覆盖文件失败（{}）：{e}，开始回滚 ...", plan.rel));
            rollback(app, &dir, &done);
            anyhow::bail!("覆盖文件失败（{}）：{e}，已回滚到更新前状态。", plan.rel);
        }
        copied += 1;
    }
    emit_log(app, &format!("已覆盖 {copied} 个文件。"));

    // 7. 只保留最近一次备份 + 提示远端已移除的残留文件
    cleanup_old_backups(app, &backup_dir);
    report_removed_files(app, &dir, &files);

    // 8. 依赖清单有变化 → 自动重跑依赖安装（失败给出可重试的明确提示）
    if deps_changed {
        emit_log(app, "检测到依赖清单变化，重新安装依赖（npm run setup）...");
        proc_util::install_dependencies_blocking(app, &dir).map_err(|e| {
            anyhow::anyhow!("文件已更新，但依赖安装失败：{e:#}。请点击「重启服务」重试。")
        })?;
        bootstrap::record_deps_fingerprint(app, &dir);
    } else {
        emit_log(app, "依赖清单无变化，跳过依赖安装。");
    }

    // 9. 服务之前在运行 → 重启以应用更新
    if was_running {
        emit_log(app, "重启服务以应用更新 ...");
        bootstrap::restart_service_blocking(app)?;
    }
    let local_version = read_local_version(&dir);
    emit_log(
        app,
        &format!("已切换至版本 {resolved_tag}（本地版本：{local_version}）。"),
    );
    Ok(UpdateResult {
        tag: resolved_tag,
        local_version,
    })
}

/// Tauri 命令：读取当前本地已安装的业务版本号（未初始化时返回 `None`）。
#[tauri::command]
pub fn business_version(app: AppHandle) -> Option<String> {
    let dir = config::business_dir(&app).ok()?;
    if !config::business_ready(&dir) {
        return None;
    }
    Some(read_local_version(&dir))
}

/// Tauri 命令：检查更新。
#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<UpdateInfo, String> {
    tauri::async_runtime::spawn_blocking(move || check_update_blocking(&app))
        .await
        .map_err(|e| format!("内部错误：{e}"))?
        .map_err(|e| format!("{e:#}"))
}

/// Tauri 命令：执行更新（传入 `tag` 时切换到指定 Tag，省略时更新到最新 Tag）。
#[tauri::command]
pub async fn perform_update(
    app: AppHandle,
    tag: Option<String>,
) -> Result<UpdateResult, String> {
    tauri::async_runtime::spawn_blocking(move || perform_update_blocking(&app, tag))
        .await
        .map_err(|e| format!("内部错误：{e}"))?
        .map_err(|e| format!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_compare_basic() {
        assert_eq!(compare_versions("1.2.3", "1.2.2"), Ordering::Greater);
        assert_eq!(compare_versions("1.0.0", "1.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("1.0", "1.0.1"), Ordering::Less);
        assert_eq!(compare_versions("v2.0.0", "1.9.9"), Ordering::Greater);
    }

    #[test]
    fn protected_paths() {
        assert!(is_protected("shipping-auto/.pw-profile/Cookies"));
        assert!(is_protected(".web-runs/run-1.log"));
        assert!(is_protected("login-auto/shots/a.png"));
        assert!(is_protected("packing-auto/.pw-profile/x"));
        assert!(is_protected(".login-state.json"));
        assert!(is_protected("shipping-auto/node_modules/pw/index.js"));
        assert!(is_protected("node_modules/x/y"));
        assert!(is_protected(".git/config"));
        assert!(!is_protected("web/server.js"));
        assert!(!is_protected("package.json"));
        assert!(!is_protected("shipping-auto/index.js"));
    }

    /// D8 回归：截图实际落在 shipping-auto/shots 与 packing-auto/shots，必须受保护。
    #[test]
    fn protected_paths_cover_task_screenshot_dirs() {
        assert!(is_protected("shipping-auto/shots/2026/01.png"));
        assert!(is_protected("packing-auto/shots/step-1.png"));
        assert!(is_protected("./packing-auto/shots//a.png"));
    }

    // -----------------------------------------------------------------
    // 版本比对边界（回归自 PRD：必须按数值比较，且远端更旧时不得误更新）
    // -----------------------------------------------------------------

    #[test]
    fn version_compare_is_numeric_not_lexicographic() {
        assert_eq!(compare_versions("1.0.10", "1.0.9"), Ordering::Greater);
        assert_eq!(compare_versions("1.0.9", "1.0.10"), Ordering::Less);
        assert_eq!(compare_versions("1.10.0", "1.2.0"), Ordering::Greater);
        assert_eq!(compare_versions("1.2.0", "1.10.0"), Ordering::Less);
        assert_eq!(compare_versions("10.0.0", "9.9.9"), Ordering::Greater);
    }

    #[test]
    fn version_compare_tolerates_prefix_and_padding() {
        assert_eq!(compare_versions("v1.0.0", "1.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("  v1.0.0  ", "1.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("1.0", "1.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("1.0.0.0", "1.0.0"), Ordering::Equal);
    }

    /// D12 回归：预发布标签必须按 semver 语义比较（rc < 正式版，alpha < beta）。
    #[test]
    fn version_compare_handles_prerelease_labels() {
        assert_eq!(compare_versions("1.0.0-rc1", "1.0.0"), Ordering::Less);
        assert_eq!(compare_versions("1.0.0", "1.0.0-rc1"), Ordering::Greater);
        assert_eq!(compare_versions("1.0.0-alpha", "1.0.0-beta"), Ordering::Less);
        assert_eq!(compare_versions("1.0.0-beta", "1.0.0-alpha"), Ordering::Greater);
        assert_eq!(compare_versions("1.0.0-rc.1", "1.0.0-rc.2"), Ordering::Less);
        assert_eq!(compare_versions("1.0.0-rc1", "1.0.0-rc1"), Ordering::Equal);
    }

    #[test]
    fn remote_version_older_or_equal_never_triggers_update() {
        // has_update 的判据是 remote > local，这里锁定「不能 Greater」的三种情形
        assert_ne!(compare_versions("1.0.0", "1.0.0"), Ordering::Greater);
        assert_ne!(compare_versions("1.0.0", "1.0.1"), Ordering::Greater);
        assert_ne!(compare_versions("1.9.9", "1.10.0"), Ordering::Greater);
    }

    // -----------------------------------------------------------------
    // 受保护路径过滤边界
    // -----------------------------------------------------------------

    #[test]
    fn protected_prefix_matches_whole_directory_name_only() {
        // 后缀近似的兄弟目录不能被误判为受保护（否则该更新的文件被静默跳过）
        assert!(!is_protected("shipping-auto/.pw-profile-x/Cookies"));
        assert!(!is_protected("packing-auto/.pw-profile.bak/x"));
        assert!(!is_protected("login-auto/shots-archive/a.png"));
        assert!(!is_protected(".web-runs-old/run.log"));
        assert!(!is_protected("shipping-auto/node_modules.md"));
    }

    #[test]
    fn protected_paths_cover_deep_nodes_and_deep_node_modules() {
        assert!(is_protected("shipping-auto/a/b/node_modules/pkg/index.js"));
        assert!(is_protected("shared/.git/HEAD"));
        assert!(is_protected("node_modules/.bin/x"));
        assert!(is_protected("shipping-auto/.pw-profile/Default/Cookies"));
        assert!(is_protected("packing-auto/.pw-profile/Default/Login Data"));
        assert!(is_protected("login-auto/shots/2026/logins.png"));
        assert!(is_protected(".web-runs/task-1/stdout.log"));
    }

    #[test]
    fn protected_paths_normalize_windows_separators_and_dot_prefix() {
        assert!(is_protected(r"shipping-auto\.pw-profile\Cookies"));
        assert!(is_protected(r"shipping-auto\node_modules\pw\index.js"));
        assert!(is_protected("./.web-runs/run.log"));
        assert!(is_protected("./.login-state.json"));
    }

    /// 缺陷用例 1（已修复）：`is_protected` 未做路径归一化时，`//` 与 `/./` 可绕过保护。
    /// 文件系统会把 `shipping-auto//.pw-profile/Cookies` 折叠成真实的
    /// `shipping-auto/.pw-profile/Cookies`，即登录态仍会被覆盖。
    #[test]
    fn protected_path_cannot_be_bypassed_by_double_slash_or_dot_segment() {
        assert!(is_protected("shipping-auto//.pw-profile/Cookies"));
        assert!(is_protected("shipping-auto/./.pw-profile/Cookies"));
        assert!(is_protected(".web-runs//run-1.log"));
        assert!(is_protected("login-auto/./shots/a.png"));
        // 大小写折叠（macOS/Windows 大小写不敏感文件系统）
        assert!(is_protected("SHIPPING-AUTO/.PW-PROFILE/Cookies"));
        assert!(is_protected("Shipping-Auto/Shots/a.png"));
        // `..` 折叠
        assert!(is_protected("shipping-auto/tmp/../.pw-profile/Cookies"));
    }

    #[test]
    fn normalize_rel_path_collapses_redundant_segments() {
        assert_eq!(
            normalize_rel_path("shipping-auto//.pw-profile/Cookies"),
            "shipping-auto/.pw-profile/cookies"
        );
        assert_eq!(normalize_rel_path("./a/./b/"), "a/b");
        assert_eq!(normalize_rel_path(r"a\b\c"), "a/b/c");
        assert_eq!(normalize_rel_path("a/../b"), "b");
        assert_eq!(normalize_rel_path(""), "");
    }

    // -----------------------------------------------------------------
    // zip 条目路径解析（D1 回归门）
    // -----------------------------------------------------------------

    #[test]
    fn resolve_entry_path_rejects_traversal_and_absolute() {
        assert!(resolve_entry_path("repo-main/../escaped-by-dotdot.txt").is_err());
        assert!(resolve_entry_path("../escaped.txt").is_err());
        assert!(resolve_entry_path("repo-main/web/../../escaped.txt").is_err());
        assert!(resolve_entry_path("/etc/passwd").is_err());
        assert!(resolve_entry_path("C:/Windows/System32/x.dll").is_err());
        assert!(resolve_entry_path(r"repo-main\..\escaped.txt").is_err());
    }

    #[test]
    fn resolve_entry_path_normalizes_and_skips_directories() {
        assert_eq!(
            resolve_entry_path("repo-main/web/server.js").unwrap().as_deref(),
            Some("repo-main/web/server.js")
        );
        assert_eq!(
            resolve_entry_path("./repo-main//web/./server.js").unwrap().as_deref(),
            Some("repo-main/web/server.js")
        );
        assert_eq!(
            resolve_entry_path(r"repo-main\web\server.js").unwrap().as_deref(),
            Some("repo-main/web/server.js")
        );
        assert_eq!(resolve_entry_path("repo-main/").unwrap(), None);
        assert_eq!(resolve_entry_path("").unwrap(), None);
        assert_eq!(resolve_entry_path("./").unwrap(), None);
    }

    #[test]
    fn archive_root_detected_and_stripped() {
        let names = vec![
            "repo-main/".to_string(),
            "repo-main/package.json".to_string(),
            "repo-main/web/server.js".to_string(),
        ];
        assert_eq!(detect_archive_root(&names).as_deref(), Some("repo-main"));
        assert_eq!(
            strip_archive_root("repo-main/web/server.js", "repo-main").as_deref(),
            Some("web/server.js")
        );
        assert_eq!(strip_archive_root("repo-main", "repo-main"), None);
    }

    /// D6 回归：无顶层目录的 zip 不能被吃掉首段（否则 web/server.js 会变成 server.js）。
    #[test]
    fn archive_root_not_detected_for_flat_or_business_named_zips() {
        let flat = vec!["package.json".to_string(), "web/server.js".to_string()];
        assert_eq!(detect_archive_root(&flat), None);

        let business_named = vec![
            "web/server.js".to_string(),
            "web/public/app.js".to_string(),
        ];
        assert_eq!(detect_archive_root(&business_named), None);

        let shipping = vec![
            "shipping-auto/index.js".to_string(),
            "shipping-auto/package.json".to_string(),
        ];
        assert_eq!(detect_archive_root(&shipping), None);
    }

    /// K3 回归：根级文件与疑似仓库顶层目录并存 → 判定混合结构（调用方据此拒包）。
    #[test]
    fn mixed_structure_detected_for_root_files_plus_repo_dir() {
        let mixed = vec![
            "package.json".to_string(),
            "repo-main/package.json".to_string(),
            "repo-main/web/server.js".to_string(),
        ];
        assert_eq!(detect_mixed_structure(&mixed).as_deref(), Some("repo-main"));

        // 纯扁平包：没有 `<x>-<y>/` 目录 → 不判混合
        let flat = vec![
            "package.json".to_string(),
            "web/server.js".to_string(),
            "shared/a.js".to_string(),
        ];
        assert_eq!(detect_mixed_structure(&flat), None);

        // 已知业务目录（shipping-auto 含 '-'）不参与判定
        let with_business = vec![
            "package.json".to_string(),
            "shipping-auto/package.json".to_string(),
        ];
        assert_eq!(detect_mixed_structure(&with_business), None);

        // 标准 GitHub archive（全部条目都在统一顶层目录下）不应误判
        let archive = vec![
            "repo-main/package.json".to_string(),
            "repo-main/web/server.js".to_string(),
        ];
        assert_eq!(detect_mixed_structure(&archive), None);
    }

    /// K5 回归（仅 Windows）：NTFS 备用数据流冒号必须被拒绝。
    #[cfg(windows)]
    #[test]
    fn resolve_entry_path_rejects_ntfs_ads_on_windows() {
        assert!(resolve_entry_path("repo-main/web/server.js:hidden").is_err());
        assert!(resolve_entry_path("repo-main/foo.txt::$DATA").is_err());
        assert!(resolve_entry_path("repo-main/sub:2/file.js").is_err());
    }

    /// K5 说明：macOS/Linux 上 `:` 是合法文件名字符，不应被拒。
    #[cfg(not(windows))]
    #[test]
    fn resolve_entry_path_allows_colon_on_unix() {
        assert_eq!(
            resolve_entry_path("repo-main/web/a:b.js").unwrap().as_deref(),
            Some("repo-main/web/a:b.js")
        );
    }

    /// K2 回归：原子替换用的临时文件必须与目标同目录（rename 才能原子完成）。
    #[test]
    fn sibling_temp_path_stays_in_same_directory() {
        let dest = Path::new("/tmp/biz/web/server.js");
        let tmp = sibling_temp_path(dest);
        assert_eq!(tmp.parent(), dest.parent());
        assert!(
            tmp.file_name()
                .map(|n| n.to_string_lossy().contains("autoupdate.tmp"))
                .unwrap_or(false),
            "临时文件名应可识别：{}",
            tmp.display()
        );
    }

    /// K6 回归：残留的 `.<name>.autoupdate.tmp` 不得被当成业务文件收集，
    /// 否则会被误报为「本地存在、远端已移除」；正常文件一个都不能少。
    #[test]
    fn collect_files_skips_stale_autoupdate_temp_files() {
        let sandbox = tempfile::tempdir().expect("创建沙盒");
        let root = sandbox.path();
        fs::create_dir_all(root.join("web")).expect("创建 web");
        fs::create_dir_all(root.join("shipping-auto/node_modules/pkg")).expect("创建 node_modules");
        fs::write(root.join("web/server.js"), "// ok\n").expect("写正常文件");
        fs::write(root.join("package.json"), "{}\n").expect("写 package.json");
        // 中断残留的临时文件（根级 + 子目录各一个）
        fs::write(root.join("web/.server.js.autoupdate.tmp"), "partial").expect("写残留 1");
        fs::write(root.join(".package.json.autoupdate.tmp"), "partial").expect("写残留 2");
        // 受保护目录内的文件一律不收集
        fs::write(root.join("shipping-auto/node_modules/pkg/index.js"), "x").expect("写依赖");

        let mut files: Vec<(PathBuf, String)> = Vec::new();
        collect_files(root, "", &mut files);
        let mut rels: Vec<String> = files.into_iter().map(|(_, rel)| rel).collect();
        rels.sort();
        assert_eq!(
            rels,
            vec!["package.json".to_string(), "web/server.js".to_string()],
            "残留临时文件不得被收集，正常文件不得遗漏"
        );

        // 清理器应能定位到两个残留文件（且不进入 node_modules）
        let mut stale: Vec<PathBuf> = Vec::new();
        collect_stale_temp_files(root, "", &mut stale);
        assert_eq!(stale.len(), 2, "残留临时文件定位不准：{stale:?}");
        for path in &stale {
            assert!(is_stale_temp_name(&path.file_name().unwrap().to_string_lossy()));
        }
    }

    /// D1 回归门（由原 `#[ignore]` 复现用例转正）：
    /// 用真实 zip 走「安全解压路径」，穿越条目必须被 `resolve_entry_path` 拒绝，
    /// 合法条目正常落盘，任何文件都不得写到临时目录之外。
    #[test]
    fn zip_entry_traversal_is_rejected_by_resolve_entry_path() {
        use std::io::Write as _;

        let sandbox = tempfile::tempdir().expect("创建沙盒目录");
        let inner = sandbox.path().join("inner");
        std::fs::create_dir_all(&inner).expect("创建内层目录");

        // 构造一个真实的、含穿越条目的 zip（GitHub archive 顶层目录 + 恶意条目）
        let zip_path = sandbox.path().join("payload.zip");
        {
            let file = std::fs::File::create(&zip_path).expect("创建 zip");
            let mut writer = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, body) in [
                ("repo-main/web/server.js", "// legit\n"),
                ("repo-main/../escaped-by-dotdot.txt", "pwned\n"),
                ("/absolute-escape.txt", "pwned\n"),
            ] {
                writer.start_file(name, opts).expect("写入 zip 条目");
                writer.write_all(body.as_bytes()).expect("写入 zip 内容");
            }
            writer.finish().expect("关闭 zip");
        }

        // ---- 走与 extract_archive 相同的安全解压流程 ----
        let archive_file = std::fs::File::open(&zip_path).expect("打开 zip");
        let mut archive = zip::ZipArchive::new(archive_file).expect("解析 zip");
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).expect("读取条目").name().to_string())
            .collect();
        let root = detect_archive_root(&names);
        assert_eq!(root.as_deref(), Some("repo-main"));

        let mut rejected = 0usize;
        let mut extracted: Vec<String> = Vec::new();
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).expect("读取条目");
            match resolve_entry_path(entry.name()) {
                Ok(Some(rel)) => {
                    let rel = root
                        .as_deref()
                        .and_then(|r| strip_archive_root(&rel, r))
                        .unwrap_or(rel);
                    if is_protected(&rel) {
                        continue;
                    }
                    let dest = inner.join(&rel);
                    assert!(dest.starts_with(&inner), "落盘目标越界：{}", dest.display());
                    if let Some(parent) = dest.parent() {
                        std::fs::create_dir_all(parent).expect("创建父目录");
                    }
                    let mut buf = Vec::new();
                    entry.read_to_end(&mut buf).expect("读取内容");
                    std::fs::write(&dest, &buf).expect("写出文件");
                    extracted.push(rel);
                }
                Ok(None) => {}
                Err(_) => rejected += 1,
            }
        }

        assert_eq!(rejected, 2, "两个非法条目（.. 与绝对路径）必须被拒绝");
        assert_eq!(extracted, vec!["web/server.js".to_string()]);
        assert!(
            !sandbox.path().join("escaped-by-dotdot.txt").exists(),
            "安全缺陷：zip 条目 `repo-main/../escaped-by-dotdot.txt` 被解压到临时目录之外"
        );
        assert!(!sandbox.path().join("absolute-escape.txt").exists(), "绝对路径条目不得落盘");
        assert!(inner.join("web/server.js").is_file(), "合法条目应正常解压");
    }

    // =================================================================
    // QA 第二轮独立复核用例（严过关自写，不复用工程师用例）
    // =================================================================

    /// QA-R2-D1-a：自造真实 zip，覆盖三类恶意条目 + UNC/盘符向量，
    /// 并**复刻 `extract_archive` 的中止语义**（遇 Err 立即中止整包，不再落盘）。
    ///
    /// 关键点：恶意条目排在首位，因此中止后 `extracted` 必须为空——
    /// 若实现退化成「跳过该条继续」，后续合法条目会被写入，断言即失败。
    #[test]
    fn qa_real_zip_traversal_must_abort_whole_package() {
        use std::io::Write as _;

        let sandbox = tempfile::tempdir().expect("创建沙盒");
        let inner = sandbox.path().join("dest");
        std::fs::create_dir_all(&inner).expect("创建目标目录");

        let zip_path = sandbox.path().join("qa-payload.zip");
        {
            let file = std::fs::File::create(&zip_path).expect("创建 zip");
            let mut writer = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, body) in [
                // 1) 多层穿越：repo-main/../../escape.txt
                ("repo-main/../../qa-escape-1.txt", "pwned\n"),
                // 2) Unix 绝对路径
                ("/etc/qa-evil.txt", "pwned\n"),
                // 3) 中段穿越：repo-main/sub/../../../x.txt
                ("repo-main/sub/../../../qa-escape-3.txt", "pwned\n"),
                // 4) Windows 盘符（反斜杠形式）
                (r"C:\Windows\Temp\qa-evil.dll", "pwned\n"),
                // 5) UNC 路径
                (r"\\server\share\qa-evil.txt", "pwned\n"),
                // 6) 合法条目（必须因为前面的条目被中止而不落盘）
                ("repo-main/web/server.js", "// legit\n"),
            ] {
                writer.start_file(name, opts).expect("写入条目");
                writer.write_all(body.as_bytes()).expect("写入内容");
            }
            writer.finish().expect("关闭 zip");
        }

        // ---- 复刻 extract_archive（:344-380）的决策链：Err ⇒ 整包中止 ----
        let file = std::fs::File::open(&zip_path).expect("打开 zip");
        let mut archive = zip::ZipArchive::new(file).expect("解析 zip");
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).expect("读条目").name().to_string())
            .collect();
        let root = detect_archive_root(&names);

        let mut aborted: Option<String> = None;
        let mut extracted: Vec<String> = Vec::new();
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i).expect("读条目");
            let entry_name = entry.name().to_string();
            let rel = match resolve_entry_path(&entry_name) {
                Ok(Some(rel)) => rel,
                Ok(None) => continue,
                Err(msg) => {
                    aborted = Some(msg);
                    break; // 等价于 anyhow::bail!：整包中止
                }
            };
            let rel = match &root {
                Some(r) => match strip_archive_root(&rel, r) {
                    Some(inner_rel) => inner_rel,
                    None => continue,
                },
                None => rel,
            };
            if rel.is_empty() || is_protected(&rel) {
                continue;
            }
            let dest = inner.join(&rel);
            assert!(dest.starts_with(&inner), "落盘目标越界：{}", dest.display());
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent).expect("创建父目录");
            }
            let mut buf = Vec::new();
            entry.read_to_end(&mut buf).expect("读取内容");
            std::fs::write(&dest, &buf).expect("写出");
            extracted.push(rel);
        }

        assert!(aborted.is_some(), "含穿越条目的更新包必须整体中止，实际未被拒绝");
        assert!(
            extracted.is_empty(),
            "中止后不应有任何文件落盘（说明实现可能退化为『跳过该条继续』）：{extracted:?}"
        );
        // 沙盒内外均不得出现逃逸产物
        for escaped in [
            "qa-escape-1.txt",
            "qa-escape-3.txt",
            "qa-evil.txt",
            "qa-evil.dll",
        ] {
            assert!(!sandbox.path().join(escaped).exists(), "出现逃逸文件：{escaped}");
            assert!(!inner.join(escaped).exists(), "目标目录出现逃逸文件：{escaped}");
        }
        assert!(!inner.join("web/server.js").exists(), "中止后合法条目也不应落盘");
        assert!(!std::path::Path::new("/etc/qa-evil.txt").exists(), "绝对路径条目不得写入 /etc");
    }

    /// QA-R2-D1-b：绝对路径 / 盘符 / UNC / 中段穿越必须逐个被拒（含 Ok(None) 只给目录条目）。
    #[test]
    fn qa_resolve_entry_path_rejects_all_escape_vectors() {
        let must_reject = [
            "repo-main/../../qa.txt",
            "repo-main/sub/../../../qa.txt",
            "repo-main/./../../qa.txt",
            "../../../qa.txt",
            "/etc/qa-evil.txt",
            "/tmp/qa-evil",
            r"C:\Windows\qa.dll",
            r"\\server\share\qa.txt",
            "C:/Windows/qa.dll",
            "../",
            "..",
        ];
        for name in must_reject {
            assert!(
                matches!(resolve_entry_path(name), Err(_)),
                "应拒绝但未拒绝：{name:?} → {:?}",
                resolve_entry_path(name)
            );
        }

        // Ok(None) 只能用于目录条目 / 空路径，不能用来「静默吞掉」文件
        for name in ["repo-main/", "repo-main/web/", "", "./", "."] {
            assert_eq!(resolve_entry_path(name), Ok(None), "应判为目录/空条目：{name:?}");
        }
        // 合法文件必须返回 Some
        for name in ["repo-main/web/server.js", "./a//b/./c.txt", r"a\b\c.txt"] {
            assert!(
                matches!(resolve_entry_path(name), Ok(Some(_))),
                "合法条目不应被拒：{name:?}"
            );
        }
    }

    /// QA-R2-D2-a：组合绕过尝试必须判为受保护（分隔符混用 + `..` + 大小写）。
    #[test]
    fn qa_protected_combo_bypass_attempts_are_blocked() {
        let must_protect = [
            "./shipping-auto//sub/../.pw-profile/Cookies",
            "SHIPPING-AUTO/./.PW-PROFILE/cookies",
            r"packing-auto\.pw-profile\x\..\.pw-profile\Login Data",
            "shipping-auto//shots//a.png",
            "./.WEB-RUNS/run.log",
            "login-auto/./shots/2026/a.png",
            // 中段 `..` 回退后仍落在受保护目录内（真实路径为 packing-auto/.pw-profile/x）
            "packing-auto/a/b/../../.pw-profile/x",
            r"SHIPPING-AUTO\SHOTS\x.png",
        ];        for rel in must_protect {
            assert!(is_protected(rel), "受保护路径被绕过：{rel:?} → {:?}", normalize_rel_path(rel));
        }
    }

    /// QA-R2-D2-b：归一化不得过度拦截（这些是普通业务文件，必须允许覆盖）。
    #[test]
    fn qa_protected_does_not_over_block_lookalikes() {
        let must_not_protect = [
            "shipping-auto/.pw-profileX/Cookies",
            "shipping-auto/.pw-profile.bak/x",
            "shipping-auto/shots.md",
            "shipping-auto/shots2/a.png",
            "packing-auto/shots_old/a.png",
            "login-auto/shots-archive/a.png",
            ".web-runs2/run.log",
            ".web-runs.md",
            "shipping-auto/node_modules.md",
            "web/server.js",
            "package.json",
            "shipping-auto/index.js",
            "shared/browser-session.js",
        ];
        for rel in must_not_protect {
            assert!(!is_protected(rel), "误拦截（会静默跳过正常更新文件）：{rel:?}");
        }
    }

    /// QA-R2-D12：semver 引入后的行为复核（build metadata 不参与比较）。
    #[test]
    fn qa_semver_build_metadata_and_edges() {
        // build metadata 按 semver 语义不参与排序
        assert_eq!(compare_versions("1.0.0+build.5", "1.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("1.0.0+build.5", "1.0.0+build.6"), Ordering::Equal);
        assert_eq!(compare_versions("1.0.0+build", "v1.0.0"), Ordering::Equal);
        // 两段版本自动补零
        assert_eq!(compare_versions("1.0", "1.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("1.0", "1.0.1"), Ordering::Less);
        // 预发布 < 正式版；数值段按数值比较
        assert_eq!(compare_versions("1.0.0-rc.2", "1.0.0"), Ordering::Less);
        assert_eq!(compare_versions("1.0.0-rc.2", "1.0.0-rc.10"), Ordering::Less);
        // 主版本跨越时预发布仍应更小
        assert_eq!(compare_versions("2.0.0-beta", "1.9.9"), Ordering::Greater);
        // 非法串回退数字比较，不应 panic
        assert_eq!(compare_versions("abc", "abc"), Ordering::Equal);
        assert_eq!(compare_versions("abc", "1.0.0"), Ordering::Less);
    }

    /// QA-R2-K4-a：新增的遍历剪枝 `dir_is_protected` 必须「只剪真正受保护的目录」。
    #[test]
    fn qa_dir_is_protected_prunes_only_protected_dirs() {
        // 必须剪枝（保护目录本身，含无尾斜杠写法）
        for rel in [
            "shipping-auto/.pw-profile",
            "packing-auto/.pw-profile",
            "shipping-auto/shots",
            "packing-auto/shots",
            "login-auto/shots",
            ".web-runs",
            "node_modules",
            "shared/node_modules",
            ".git",
            "shipping-auto/a/b/node_modules",
            "./shipping-auto//.pw-profile",
            r"packing-auto\.pw-profile",
            "SHIPPING-AUTO/SHOTS",
        ] {
            assert!(dir_is_protected(rel), "应剪枝的目录被判为普通目录：{rel:?}");
        }

        // 不得剪枝（否则正常更新文件会被静默跳过）
        for rel in [
            "web",
            "shared",
            "shipping-auto",
            "shots",              // 根级 shots 不在保护清单内
            "shipping-auto/.pw-profileX",
            "packing-auto/shots2",
            "login-auto/shots-archive",
            ".web-runs2",
            "node_modules.md",
            "web/public",
        ] {
            assert!(!dir_is_protected(rel), "普通目录被误剪枝：{rel:?}");
        }
    }

    /// QA-R2-K4-b：剪枝同时必须保证「非保护文件一个都不少」。
    ///
    /// 用真实目录树验证 `collect_files`：受保护目录不递归，普通文件全部收集。
    #[test]
    fn qa_collect_files_prunes_protected_but_keeps_normal_files() {
        let sandbox = tempfile::tempdir().expect("创建沙盒");
        let root = sandbox.path();
        let write = |rel: &str| {
            let p = root.join(rel);
            std::fs::create_dir_all(p.parent().expect("父目录")).expect("建目录");
            std::fs::write(&p, b"x").expect("写文件");
        };
        for rel in [
            "web/server.js",
            "package.json",
            "shots/root-level.png",              // 根级 shots：必须收集
            "web/public/app.js",
            "packing-auto/index.js",
            "node_modules/some-pkg/index.js",     // 剪枝
            "shared/node_modules/x/y.js",         // 剪枝
            ".git/HEAD",                          // 剪枝
            "shipping-auto/.pw-profile/Cookies",  // 剪枝
            "packing-auto/shots/step.png",        // 剪枝
            "login-auto/shots/login.png",         // 剪枝
            ".web-runs/run.log",                  // 剪枝
            "shipping-auto/.pw-profileX/keep.js", // 不剪（近似名）：必须收集
        ] {
            write(rel);
        }

        let mut files: Vec<(PathBuf, String)> = Vec::new();
        collect_files(root, "", &mut files);
        let mut rels: Vec<String> = files.into_iter().map(|(_, rel)| rel).collect();
        rels.sort();

        let mut expected = vec![
            "package.json",
            "web/server.js",
            "web/public/app.js",
            "shots/root-level.png",
            "packing-auto/index.js",
            "shipping-auto/.pw-profileX/keep.js",
        ]
        .into_iter()
        .map(str::to_string)
        .collect::<Vec<_>>();
        expected.sort();

        assert_eq!(rels, expected, "剪枝后收集到的文件集合不符合预期");
    }

    /// QA-R2-K3：混合结构包（根级文件 + 疑似仓库顶层目录）必须被 `detect_mixed_structure`
    /// 识别出来 —— 调用方据此 `bail!` 中止，而不是静默把 `repo-main/` 写进业务目录。
    #[test]
    fn qa_mixed_structure_archive_not_stripped_and_flagged() {
        // 混合结构：顶层既有 `repo-main/`（内含 package.json，像仓库根）又有根级 `README.md`
        let mixed = vec![
            "repo-main/package.json".to_string(),
            "repo-main/web/server.js".to_string(),
            "README.md".to_string(),
        ];
        assert_eq!(detect_archive_root(&mixed), None, "混合结构不得判定统一顶层目录");
        assert_eq!(
            detect_mixed_structure(&mixed).as_deref(),
            Some("repo-main"),
            "混合结构必须被识别，调用方据此拒包（否则更新看似成功实则未生效）"
        );

        // 只有 `repo-main/` 没有根级文件 → 正常 GitHub archive，不判混合
        let archive = vec![
            "repo-main/package.json".to_string(),
            "repo-main/web/server.js".to_string(),
        ];
        assert_eq!(detect_mixed_structure(&archive), None, "标准 GitHub archive 不得误判");

        // 普通扁平包：没有 `<x>-<y>/` 目录 → 不判混合（不误杀扁平仓库）
        let flat = vec![
            "package.json".to_string(),
            "web/server.js".to_string(),
            "README.md".to_string(),
        ];
        assert_eq!(detect_mixed_structure(&flat), None, "普通扁平包不应产生混合结构误判");
    }

    /// QA-R2-K7（**行程开关**）：混合结构判据目前偏宽 —— 只要「根级文件 +
    /// 某个含 `-` 的非业务目录里有 package.json」就会判为混合并拒包。
    /// 于是 `scripts-v2/package.json` 这种真实扁平仓库会被误杀（正是工程师当初
    /// 担心的场景）。收紧判据（例如要求候选目录内必须有 `web/server.js`）后，
    /// 本断言应改为 `None`。
    #[test]
    fn qa_mixed_structure_heuristic_currently_flags_scripts_v2() {
        let flat_repo_with_tooling_dir = vec![
            "package.json".to_string(),
            "README.md".to_string(),
            "web/server.js".to_string(),
            "scripts-v2/package.json".to_string(),
        ];
        assert_eq!(
            detect_mixed_structure(&flat_repo_with_tooling_dir).as_deref(),
            Some("scripts-v2"),
            "K7：当前判据会把含 package.json 的 scripts-v2/ 误判为混合结构并拒绝更新"
        );

        // 若该目录内没有仓库标志文件，则不误判（现有保护）
        let no_manifest = vec![
            "package.json".to_string(),
            "README.md".to_string(),
            "scripts-v2/build.sh".to_string(),
        ];
        assert_eq!(detect_mixed_structure(&no_manifest), None, "无标志文件时不得误判");
    }

    #[test]
    fn url_helpers_point_at_fixed_branch_and_tags() {
        // URL 构造已收敛到 config（零配置常量），这里只锁定「与常量一致」
        assert!(config::archive_zip_url().ends_with("/main.zip"));
        assert!(config::archive_zip_urls().len() > 1);
        assert!(config::tag_archive_zip_url("v1.0.22").ends_with("/archive/refs/tags/v1.0.22.zip"));
        assert!(config::tag_archive_zip_urls("v1.0.22").len() > 1);
        assert!(config::git_info_refs_urls().len() > 1);
    }

    #[test]
    fn parse_package_version_rejects_html_and_missing_field() {
        assert_eq!(
            parse_package_version(r#"{"name":"auto","version":"1.2.3"}"#).expect("应解析出版本号"),
            "1.2.3"
        );
        assert!(parse_package_version("<!DOCTYPE html><html>blocked</html>").is_err());
        assert!(parse_package_version(r#"{"name":"auto"}"#).is_err());
    }

    fn pkt_line(payload: &str) -> Vec<u8> {
        let total = payload.len() + 4;
        format!("{total:04x}{payload}").into_bytes()
    }

    #[test]
    fn parse_git_info_refs_extracts_tags_and_skips_peeled_entries() {
        let mut body = Vec::new();
        body.extend_from_slice(&pkt_line("# service=git-upload-pack\n"));
        body.extend_from_slice(b"0000");
        body.extend_from_slice(&pkt_line(
            "120622dd560a5eeb9038a9ad076367bc628c6621 HEAD\0multi_ack thin-pack\n",
        ));
        body.extend_from_slice(&pkt_line(
            "120622dd560a5eeb9038a9ad076367bc628c6621 refs/heads/main\n",
        ));
        body.extend_from_slice(&pkt_line(
            "0e70d6e292b039130053befdedf5fc39ae5a4f96 refs/tags/shell-v1.0.0\n",
        ));
        body.extend_from_slice(&pkt_line(
            "b030a41e73f76341730db8a85232e4f9627635ac refs/tags/shell-v1.0.0^{}\n",
        ));
        body.extend_from_slice(&pkt_line(
            "f63434eca80973015da22393ae3432c3e77b8dc1 refs/tags/v1.0.22\n",
        ));
        body.extend_from_slice(&pkt_line(
            "120622dd560a5eeb9038a9ad076367bc628c6621 refs/tags/v1.0.22^{}\n",
        ));
        body.extend_from_slice(&pkt_line(
            "6a9c131a6f73277a56959fcf72ef8d8daa0af70c refs/tags/v1.0.21\n",
        ));
        body.extend_from_slice(b"0000");

        let tags = parse_git_info_refs_tags(&body).expect("应成功解析 info/refs");
        assert_eq!(tags, vec!["shell-v1.0.0", "v1.0.22", "v1.0.21"]);
    }

    #[test]
    fn parse_git_info_refs_rejects_html_and_truncated_payloads() {
        assert!(parse_git_info_refs_tags(b"<!DOCTYPE html><html>502</html>").is_err());
        assert!(parse_git_info_refs_tags(b"").is_err());
        assert!(parse_git_info_refs_tags(b"0000").is_err());
        assert!(parse_git_info_refs_tags(b"00ff# service=git-upload-pack\n").is_err());
    }

    #[test]
    fn parse_github_tags_api_validates_array_and_extracts_names() {
        let body = r#"[{"name":"v1.0.22"},{"name":"shell-v1.0.3"},{"name":"v1.0.21"}]"#;
        assert_eq!(
            parse_github_tags_api(body).expect("应解析 GitHub Tags 数组"),
            vec!["v1.0.22", "shell-v1.0.3", "v1.0.21"]
        );
        assert!(
            parse_github_tags_api(r#"{"message":"API rate limit exceeded"}"#).is_err(),
            "限流错误对象必须被拒绝"
        );
        assert!(parse_github_tags_api("<html>error</html>").is_err());
    }

    #[test]
    fn parse_jsdelivr_tags_api_restores_v_prefix_for_numeric_versions() {
        let body = r#"{"versions":[{"version":"1.0.22"},{"version":"1.0.9"},{"version":"shell-v1.0.3"}]}"#;
        assert_eq!(
            parse_jsdelivr_tags_api(body).expect("应解析 jsDelivr 版本列表"),
            vec!["v1.0.22", "v1.0.9", "shell-v1.0.3"]
        );
        assert!(parse_jsdelivr_tags_api(r#"{"error":"not found"}"#).is_err());
    }

    #[test]
    fn validate_tag_name_blocks_injection_and_traversal() {
        for ok in ["v1.0.22", "v2.0.0-rc.1", "v1.0.0+build.1", "1.2.3", "v1.0_hotfix"] {
            assert_eq!(validate_tag_name(ok), Ok(ok.to_string()), "合法标签不应被拒：{ok}");
        }
        for bad in [
            "",
            "   ",
            "../heads/main",
            "v1..2",
            "v1.0.0/extra",
            r"v1.0.0\extra",
            "v1.0.0?foo=1",
            "v1.0.0#frag",
            "v1.0.0&x=1",
            "v1.0.0%2fmain",
            "v1.0.0 space",
            ".hidden",
            "-flag",
            "v1.0.0.",
        ] {
            assert!(validate_tag_name(bad).is_err(), "非法标签必须被拒绝：{bad:?}");
        }
    }

    #[test]
    fn filter_and_sort_business_tags_excludes_shell_and_sorts_semver_desc() {
        let raw = vec![
            "shell-v1.0.3".to_string(),
            "shell-v1.0.3-a1b2c3d".to_string(),
            "2026-12-25".to_string(),
            "backup-1.0.0".to_string(),
            "v1.0.2".to_string(),
            "v1.0.10".to_string(),
            "v1.0.9".to_string(),
            "v1.0.10".to_string(), // 重复项
            "v1.0.0-rc.1".to_string(),
            "v1.0.0".to_string(),
        ];
        let sorted = filter_and_sort_business_tags(raw, Some("1.0.9"));
        let names: Vec<&str> = sorted.iter().map(|t| t.tag.as_str()).collect();
        assert_eq!(names, vec!["v1.0.10", "v1.0.9", "v1.0.2", "v1.0.0", "v1.0.0-rc.1"]);
        assert_eq!(sorted[0].relation, Some(VersionRelation::Newer));
        assert_eq!(sorted[1].relation, Some(VersionRelation::Current));
        assert_eq!(sorted[2].relation, Some(VersionRelation::Older));
        assert_eq!(sorted[3].relation, Some(VersionRelation::Older));
        assert_eq!(sorted[4].relation, Some(VersionRelation::Older));

        let unknown_local = filter_and_sort_business_tags(vec!["v1.0.22".to_string()], Some("未知"));
        assert_eq!(unknown_local[0].relation, None);
    }

    #[test]
    fn tag_archive_root_is_detected_and_stripped() {
        let names = vec![
            "auto-script-1.0.22/".to_string(),
            "auto-script-1.0.22/package.json".to_string(),
            "auto-script-1.0.22/web/server.js".to_string(),
        ];
        let root = detect_archive_root(&names);
        assert_eq!(root.as_deref(), Some("auto-script-1.0.22"));
        assert_eq!(
            strip_archive_root("auto-script-1.0.22/web/server.js", "auto-script-1.0.22").as_deref(),
            Some("web/server.js")
        );
    }

    #[test]
    fn update_types_serialize_as_camel_case_for_frontend() {
        let info = UpdateInfo {
            has_update: true,
            local_version: "1.0.20".into(),
            remote_version: Some("1.0.22".into()),
            latest_tag: Some("v1.0.22".into()),
            available_tags: vec![VersionTag {
                tag: "v1.0.22".into(),
                version: "1.0.22".into(),
                relation: Some(VersionRelation::Newer),
                description: Some("新增提交自动打标钩子并启用随推配置".into()),
            }],
            message: None,
        };
        let val: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&info).expect("序列化 UpdateInfo"))
                .expect("解析 JSON");
        assert_eq!(val["hasUpdate"], true);
        assert_eq!(val["localVersion"], "1.0.20");
        assert_eq!(val["remoteVersion"], "1.0.22");
        assert_eq!(val["latestTag"], "v1.0.22");
        assert_eq!(val["availableTags"][0]["tag"], "v1.0.22");
        assert_eq!(val["availableTags"][0]["version"], "1.0.22");
        assert_eq!(val["availableTags"][0]["relation"], "newer");
        assert_eq!(
            val["availableTags"][0]["description"],
            "新增提交自动打标钩子并启用随推配置"
        );

        let res = UpdateResult {
            tag: "v1.0.22".into(),
            local_version: "1.0.22".into(),
        };
        let rval: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&res).expect("序列化 UpdateResult"))
                .expect("解析 JSON");
        assert_eq!(rval["tag"], "v1.0.22");
        assert_eq!(rval["localVersion"], "1.0.22");
    }

    #[test]
    fn normalize_tag_description_strips_redundant_version_prefix() {
        assert_eq!(
            normalize_tag_description(
                "v1.0.22",
                "v1.0.22: 新增提交自动打标钩子并启用随推配置\n\n补充说明",
            )
            .as_deref(),
            Some("新增提交自动打标钩子并启用随推配置")
        );
        assert_eq!(
            normalize_tag_description("v1.0.10", "1.0.10：Windows 子进程隐藏窗口").as_deref(),
            Some("Windows 子进程隐藏窗口")
        );
        assert_eq!(
            normalize_tag_description("v1.0.22", "v1.0.220: 不应误裁剪更长版本号").as_deref(),
            Some("v1.0.220: 不应误裁剪更长版本号")
        );
        assert_eq!(normalize_tag_description("v1.0.22", "v1.0.22"), None);
        assert_eq!(normalize_tag_description("v1.0.22", "   \n  "), None);
    }

    #[test]
    fn parse_git_info_refs_entries_captures_tag_and_peeled_commit_oids() {
        fn pkt(s: &str) -> Vec<u8> {
            format!("{:04x}{s}", s.len() + 4).into_bytes()
        }
        let mut body = Vec::new();
        body.extend_from_slice(&pkt("# service=git-upload-pack\n"));
        body.extend_from_slice(b"0000");
        body.extend_from_slice(&pkt("1111111111111111111111111111111111111111 refs/tags/v1.0.22\n"));
        body.extend_from_slice(&pkt("2222222222222222222222222222222222222222 refs/tags/v1.0.22^{}\n"));
        body.extend_from_slice(&pkt("3333333333333333333333333333333333333333 refs/tags/v1.0.21\n"));
        body.extend_from_slice(b"0000");

        let entries = parse_git_info_refs_entries(&body).expect("应解析 OID 与解引用 OID");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].tag, "v1.0.22");
        assert_eq!(
            entries[0].oid.as_deref(),
            Some("1111111111111111111111111111111111111111")
        );
        assert_eq!(
            entries[0].commit_oid.as_deref(),
            Some("2222222222222222222222222222222222222222")
        );
        assert_eq!(entries[1].tag, "v1.0.21");
        assert_eq!(
            entries[1].oid.as_deref(),
            Some("3333333333333333333333333333333333333333")
        );
        assert_eq!(
            entries[1].commit_oid.as_deref(),
            Some("3333333333333333333333333333333333333333")
        );
    }

    #[test]
    fn parse_pack_tag_descriptions_extracts_annotated_tag_and_commit_messages() {
        use flate2::{write::ZlibEncoder, Compression};
        use std::io::Write;

        fn pack_obj(otype: u8, payload: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            let mut size = payload.len();
            let mut first = ((otype & 7) << 4) | ((size & 0x0f) as u8);
            size >>= 4;
            if size > 0 {
                first |= 0x80;
            }
            out.push(first);
            while size > 0 {
                let mut b = (size & 0x7f) as u8;
                size >>= 7;
                if size > 0 {
                    b |= 0x80;
                }
                out.push(b);
            }
            let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
            enc.write_all(payload).expect("压缩对象");
            out.extend_from_slice(&enc.finish().expect("结束 zlib"));
            out
        }

        let commit_data = b"tree 0000000000000000000000000000000000000000\nauthor a <a@b> 0 +0000\ncommitter a <a@b> 0 +0000\n\n\xE8\xBD\xBB\xE9\x87\x8F\xE6\xA0\x87\xE7\xAD\xBE\xE6\x8F\x90\xE4\xBA\xA4\xE8\xAF\xB4\xE6\x98\x8E\n";
        let commit_sha = git_object_sha1_hex("commit", commit_data);
        let tag_data = format!(
            "object {commit_sha}\ntype commit\ntag v1.0.22\ntagger a <a@b> 0 +0000\n\nv1.0.22: 附注标签描述\n"
        );

        let mut body = Vec::new();
        let nak = b"0008NAK\n";
        body.extend_from_slice(nak);
        body.extend_from_slice(b"PACK");
        body.extend_from_slice(&2u32.to_be_bytes());
        body.extend_from_slice(&2u32.to_be_bytes());
        body.extend_from_slice(&pack_obj(1, commit_data));
        body.extend_from_slice(&pack_obj(4, tag_data.as_bytes()));

        let parsed = parse_pack_tag_descriptions(&body).expect("应解析 PACK 对象");
        let (target, raw_tag) = parsed
            .tag_objects
            .get("v1.0.22")
            .expect("应包含 v1.0.22 附注标签");
        assert_eq!(target.as_deref(), Some(commit_sha.as_str()));
        assert_eq!(
            normalize_tag_description("v1.0.22", raw_tag).as_deref(),
            Some("附注标签描述")
        );
        let raw_commit = parsed
            .commit_messages
            .get(&commit_sha)
            .expect("应按 SHA 索引提交说明");
        assert_eq!(
            normalize_tag_description("v1.0.21", raw_commit).as_deref(),
            Some("轻量标签提交说明")
        );
    }

    #[test]
    fn git_object_sha1_hex_matches_known_git_hash() {
        // `git hash-object -t commit` 对空内容的标准 SHA-1
        assert_eq!(
            git_object_sha1_hex("blob", b""),
            "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
        );
    }
}
