//! 固定配置：本应用是「零配置」的一体化产品。
//!
//! 用户流程：下载应用 → 安装/启动 → 自动拉取代码 / 检查环境 / 装依赖 / 启动网页。
//! 因此仓库地址、分支、端口、入口文件全部在此写死，界面上没有任何设置项。
//!
//! 业务代码由应用自己托管在**应用数据目录**下的 `business/`：
//!
//! ```text
//! macOS:   ~/Library/Application Support/com.koudouma.autoconsole/business
//! Windows: %APPDATA%\com.koudouma.autoconsole\business
//! Linux:   ~/.local/share/com.koudouma.autoconsole/business
//! ```
//!
//! 用户永远不需要知道这个路径，但界面提供「打开业务目录」入口方便排查。

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

/// 业务代码仓库地址（公开仓库，已核实可匿名访问）。
pub const REPO_URL: &str = "https://github.com/zkp442910864/auto-script";
/// 使用的分支。
pub const BRANCH: &str = "main";
/// GitHub 加速镜像前缀列表（主地址直连失败时按顺序轮流回退）。
pub const GITHUB_MIRROR_PREFIXES: &[&str] = &[
    "https://ghfast.top/",
    "https://gh-proxy.com/",
    "https://hk.gh-proxy.com/",
    "https://gh-proxy.org/",
];
/// 首选服务端口；被占用时自动向上寻找空闲端口。
pub const DEFAULT_PORT: u16 = 3000;
/// 判定「业务代码是否就绪」的入口文件（相对业务目录）。
pub const ENTRY_FILE: &str = "web/server.js";
/// 业务目录名（位于应用数据目录下）。
pub const BUSINESS_DIR_NAME: &str = "business";
/// 服务健康检查路径（返回 2xx 即视为就绪）。
pub const HEALTH_PATH: &str = "/api/state";

/// 业务目录绝对路径：`<app_data_dir>/business`。
///
/// 仅计算路径，不保证存在（读取场景用）；需要落盘时用 [`ensure_business_dir`]。
pub fn business_dir(app: &AppHandle) -> anyhow::Result<PathBuf> {
    let data = app
        .path()
        .app_data_dir()
        .map_err(|e| anyhow::anyhow!("无法确定应用数据目录：{e}"))?;
    Ok(data.join(BUSINESS_DIR_NAME))
}

/// 业务目录绝对路径，并确保目录存在。
pub fn ensure_business_dir(app: &AppHandle) -> anyhow::Result<PathBuf> {
    let dir = business_dir(app)?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| anyhow::anyhow!("创建业务目录失败（{}）：{e}", dir.display()))?;
    Ok(dir)
}

/// 业务代码是否已就绪：存在入口文件 `web/server.js` 即视为就绪。
///
/// 这是「是否需要首次初始化」的唯一判据——目录为空、只有半个包、只有 node_modules
/// 都不算就绪，流水线会重新拉取。
pub fn business_ready(dir: &Path) -> bool {
    dir.join(ENTRY_FILE).is_file()
}

/// 归一化仓库地址：去掉结尾斜杠与 `.git` 后缀。
pub fn normalize_repo_url(url: &str) -> String {
    let base = url.trim().trim_end_matches('/');
    match base.strip_suffix(".git") {
        Some(stripped) => stripped.to_string(),
        None => base.to_string(),
    }
}

/// 源码压缩包地址（GitHub archive，用于首次初始化与在线更新）。
pub fn archive_zip_url() -> String {
    format!(
        "{}/archive/refs/heads/{BRANCH}.zip",
        normalize_repo_url(REPO_URL)
    )
}

/// 指定 Tag 的源码压缩包地址（GitHub archive）。
pub fn tag_archive_zip_url(tag: &str) -> String {
    let encoded = tag.trim().replace('+', "%2B");
    format!(
        "{}/archive/refs/tags/{encoded}.zip",
        normalize_repo_url(REPO_URL)
    )
}

/// Git Smart HTTP `info/refs` 地址（匿名可查全部 Tag，不受 GitHub API 每小时 60 次限流影响）。
pub fn git_info_refs_url() -> String {
    format!(
        "{}.git/info/refs?service=git-upload-pack",
        normalize_repo_url(REPO_URL)
    )
}

/// Git Smart HTTP `git-upload-pack` 地址（配合 `filter=tree:0` 按需拉取 Tag 描述对象）。
pub fn git_upload_pack_url() -> String {
    format!("{}.git/git-upload-pack", normalize_repo_url(REPO_URL))
}

/// GitHub REST API Tag 列表地址（回退源）。
pub fn github_tags_api_url() -> Option<String> {
    let base = normalize_repo_url(REPO_URL);
    base.strip_prefix("https://github.com/")
        .map(|rest| format!("https://api.github.com/repos/{rest}/tags?per_page=100"))
}

/// GitHub REST API 提交列表地址（Tag 描述的兜底回退源）。
pub fn github_commits_api_url() -> Option<String> {
    let base = normalize_repo_url(REPO_URL);
    base.strip_prefix("https://github.com/")
        .map(|rest| format!("https://api.github.com/repos/{rest}/commits?per_page=100"))
}

/// jsDelivr 包版本列表 API 地址（国内 CDN 兜底回退源）。
pub fn jsdelivr_tags_api_url() -> Option<String> {
    let base = normalize_repo_url(REPO_URL);
    base.strip_prefix("https://github.com/")
        .map(|rest| format!("https://data.jsdelivr.com/v1/packages/gh/{rest}"))
}

/// 源码压缩包候选源列表（按优先级顺序：GitHub 直连 → 镜像代理）。
pub fn archive_zip_urls() -> Vec<String> {
    with_mirrors(archive_zip_url())
}

/// 指定 Tag 源码压缩包候选源列表（按优先级顺序：GitHub 直连 → 镜像代理）。
pub fn tag_archive_zip_urls(tag: &str) -> Vec<String> {
    with_mirrors(tag_archive_zip_url(tag))
}

/// Git Smart HTTP `info/refs` 候选源列表（按优先级顺序：GitHub 直连 → 镜像代理）。
pub fn git_info_refs_urls() -> Vec<String> {
    with_mirrors(git_info_refs_url())
}

/// Git Smart HTTP `git-upload-pack` 候选源列表（按优先级顺序：GitHub 直连 → 镜像代理）。
pub fn git_upload_pack_urls() -> Vec<String> {
    with_mirrors(git_upload_pack_url())
}

fn with_mirrors(primary: String) -> Vec<String> {
    let mut urls = Vec::with_capacity(1 + GITHUB_MIRROR_PREFIXES.len());
    urls.push(primary.clone());
    for prefix in GITHUB_MIRROR_PREFIXES {
        urls.push(format!("{prefix}{primary}"));
    }
    urls
}

/// 把字节数格式化为人类可读文本（下载进度提示用）。
pub fn format_size(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = 1024 * KB;
    if bytes >= MB {
        format!("{:.1} MB", bytes as f64 / MB as f64)
    } else if bytes >= KB {
        format!("{:.1} KB", bytes as f64 / KB as f64)
    } else {
        format!("{bytes} B")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 产品决策固化：这四个常量是「零配置」的全部外部参数。
    #[test]
    fn fixed_config_matches_product_decision() {
        assert_eq!(REPO_URL, "https://github.com/zkp442910864/auto-script");
        assert_eq!(BRANCH, "main");
        assert_eq!(DEFAULT_PORT, 3000);
        assert_eq!(ENTRY_FILE, "web/server.js");
        assert_eq!(BUSINESS_DIR_NAME, "business");
        assert_eq!(HEALTH_PATH, "/api/state");
    }

    /// 仓库地址必须是真实公开仓库，不能残留任何占位地址。
    ///
    /// 占位串用 `concat!` 拼出，避免本文件自身被「全仓 grep 应为 0 命中」扫到。
    #[test]
    fn repo_url_is_a_real_public_repo() {
        assert!(REPO_URL.starts_with("https://github.com/"), "仓库地址：{REPO_URL}");
        assert!(REPO_URL.ends_with("/auto-script"), "仓库地址：{REPO_URL}");
        let placeholders = [
            concat!("example", ".com"),
            concat!("example", "/"),
            concat!("owner", "/repo"),
            "<",
            ">",
        ];
        for placeholder in placeholders {
            assert!(
                !REPO_URL.contains(placeholder),
                "仓库地址不应包含占位片段 {placeholder}：{REPO_URL}"
            );
        }
    }

    /// 首次初始化的分支兜底 URL 必须指向固定分支。
    #[test]
    fn remote_urls_point_at_fixed_branch() {
        assert_eq!(
            archive_zip_url(),
            "https://github.com/zkp442910864/auto-script/archive/refs/heads/main.zip"
        );
    }

    #[test]
    fn fallback_url_lists_start_with_primary_and_include_mirrors() {
        let zip_urls = archive_zip_urls();
        assert_eq!(zip_urls.len(), 1 + GITHUB_MIRROR_PREFIXES.len());
        assert_eq!(zip_urls[0], archive_zip_url());
        assert!(zip_urls.iter().any(|u| u.starts_with("https://gh-proxy.com/")));
        assert!(zip_urls.iter().all(|u| u.ends_with("/main.zip")));
    }

    #[test]
    fn tag_urls_point_at_refs_tags_and_include_mirrors() {
        assert_eq!(
            tag_archive_zip_url("v1.0.22"),
            "https://github.com/zkp442910864/auto-script/archive/refs/tags/v1.0.22.zip"
        );
        assert_eq!(
            tag_archive_zip_url("v1.0.0+build.1"),
            "https://github.com/zkp442910864/auto-script/archive/refs/tags/v1.0.0%2Bbuild.1.zip"
        );
        let tag_zips = tag_archive_zip_urls("v1.0.22");
        assert_eq!(tag_zips.len(), 1 + GITHUB_MIRROR_PREFIXES.len());
        assert_eq!(tag_zips[0], tag_archive_zip_url("v1.0.22"));
        assert!(tag_zips
            .iter()
            .all(|u| u.ends_with("/archive/refs/tags/v1.0.22.zip")));

        let info_refs = git_info_refs_urls();
        assert_eq!(info_refs.len(), 1 + GITHUB_MIRROR_PREFIXES.len());
        assert_eq!(
            info_refs[0],
            "https://github.com/zkp442910864/auto-script.git/info/refs?service=git-upload-pack"
        );
        let upload_packs = git_upload_pack_urls();
        assert_eq!(upload_packs.len(), 1 + GITHUB_MIRROR_PREFIXES.len());
        assert_eq!(
            upload_packs[0],
            "https://github.com/zkp442910864/auto-script.git/git-upload-pack"
        );
        assert_eq!(
            github_tags_api_url().as_deref(),
            Some("https://api.github.com/repos/zkp442910864/auto-script/tags?per_page=100")
        );
        assert_eq!(
            github_commits_api_url().as_deref(),
            Some("https://api.github.com/repos/zkp442910864/auto-script/commits?per_page=100")
        );
        assert_eq!(
            jsdelivr_tags_api_url().as_deref(),
            Some("https://data.jsdelivr.com/v1/packages/gh/zkp442910864/auto-script")
        );
    }

    #[test]
    fn normalize_repo_url_strips_git_suffix_and_trailing_slash() {
        assert_eq!(
            normalize_repo_url("https://github.com/o/r.git/"),
            "https://github.com/o/r"
        );
        assert_eq!(normalize_repo_url("https://github.com/o/r"), "https://github.com/o/r");
        assert_eq!(normalize_repo_url("  https://x/y/  "), "https://x/y");
    }

    /// 「是否需要首次初始化」的唯一判据：入口文件是否存在。
    #[test]
    fn business_ready_requires_entry_file() {
        let sandbox = tempfile::tempdir().expect("创建沙盒");
        let dir = sandbox.path();
        assert!(!business_ready(dir), "空目录不得视为已就绪");

        std::fs::create_dir_all(dir.join("web")).expect("创建 web");
        std::fs::write(dir.join("package.json"), "{}").expect("写 package.json");
        assert!(!business_ready(dir), "只有 package.json 不算就绪");

        std::fs::write(dir.join(ENTRY_FILE), "// server\n").expect("写入口文件");
        assert!(business_ready(dir), "存在 web/server.js 后必须判定为就绪");
    }

    #[test]
    fn format_size_is_human_readable() {
        assert_eq!(format_size(0), "0 B");
        assert_eq!(format_size(999), "999 B");
        assert_eq!(format_size(1536), "1.5 KB");
        assert_eq!(format_size(12 * 1024 * 1024 + 300 * 1024), "12.3 MB");
    }
}
