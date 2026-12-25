//! 子进程执行的通用工具：流式输出转发、HTTP 下载、npm 依赖安装。
//!
//! 所有命令的 stdout/stderr 都逐行转发给前端事件，并同步写入应用日志文件。

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

use tauri::{AppHandle, Emitter};

use crate::env_check;
use crate::service;

/// 运行一条命令，把 stdout/stderr 逐行通过事件 `event` 发给前端，并写入日志文件。
///
/// `event` 必须是 `'static` 字面量（如 "bootstrap-log"、"env-log"、"update-log"）。
pub fn run_streamed(
    app: &AppHandle,
    event: &'static str,
    mut cmd: Command,
) -> anyhow::Result<()> {
    use std::io::{BufRead, BufReader};

    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| anyhow::anyhow!("启动进程失败：{e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let app_out = app.clone();
    let t_out = thread::spawn(move || {
        if let Some(out) = stdout {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                service::append_log_line(&app_out, &format!("[proc] {line}"));
                let _ = app_out.emit(event, line);
            }
        }
    });

    let app_err = app.clone();
    let t_err = thread::spawn(move || {
        if let Some(err) = stderr {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                service::append_log_line(&app_err, &format!("[proc] {line}"));
                let _ = app_err.emit(event, line);
            }
        }
    });

    let status = child
        .wait()
        .map_err(|e| anyhow::anyhow!("等待进程结束失败：{e}"))?;
    let _ = t_out.join();
    let _ = t_err.join();

    if status.success() {
        Ok(())
    } else {
        anyhow::bail!(
            "命令执行失败（退出码：{}）",
            status
                .code()
                .map(|c| c.to_string())
                .unwrap_or_else(|| "被信号终止".into())
        );
    }
}

/// 下载文件到指定路径。
///
/// `progress(downloaded_bytes, total_bytes)`：`total_bytes` 在服务端未给出长度时为 0，
/// 调用方需自行处理（按不确定进度展示）。同一百分比内不会重复回调。
pub fn download_file(
    url: &str,
    dest: &Path,
    progress: &dyn Fn(u64, u64),
) -> anyhow::Result<()> {
    use std::io::Write;

    let client = reqwest::blocking::Client::builder()
        .user_agent(concat!("auto-console-shell/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| anyhow::anyhow!("创建 HTTP 客户端失败：{e}"))?;
    let mut resp = client
        .get(url)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|e| anyhow::anyhow!("下载失败：{e}"))?;
    let total = resp.content_length().unwrap_or(0);

    let mut file = std::fs::File::create(dest)
        .map_err(|e| anyhow::anyhow!("创建文件 {} 失败：{e}", dest.display()))?;
    let mut buf = [0u8; 65536];
    let mut downloaded: u64 = 0;
    let mut last_pct: u64 = u64::MAX;
    loop {
        let n = resp
            .read(&mut buf)
            .map_err(|e| anyhow::anyhow!("读取下载数据失败：{e}"))?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n])
            .map_err(|e| anyhow::anyhow!("写入文件失败：{e}"))?;
        downloaded += n as u64;
        if total > 0 {
            let pct = downloaded.saturating_mul(100) / total;
            if pct != last_pct {
                last_pct = pct;
                progress(downloaded, total);
            }
        } else {
            // 长度未知：按 1 MB 粒度回调，避免刷屏
            if downloaded / (1024 * 1024) != last_pct {
                last_pct = downloaded / (1024 * 1024);
                progress(downloaded, 0);
            }
        }
    }
    Ok(())
}

/// 校验文件是否为有效的非空 ZIP 压缩包（防止镜像返回 HTTP 200 的 HTML 错误页或截断文件）。
pub fn validate_zip_file(path: &Path) -> anyhow::Result<()> {
    let file = std::fs::File::open(path)
        .map_err(|e| anyhow::anyhow!("打开已下载文件失败：{e}"))?;
    let archive = zip::ZipArchive::new(file)
        .map_err(|e| anyhow::anyhow!("下载的文件不是有效的 ZIP 压缩包：{e}"))?;
    if archive.is_empty() {
        anyhow::bail!("下载的 ZIP 压缩包为空");
    }
    Ok(())
}

/// 按顺序轮流尝试多个源地址，返回第一个成功的 `(成功地址, 结果)`。
///
/// 任一源失败时会调用 `on_fail` 并继续尝试下一个源；全部失败时汇总所有源的错误返回。
pub fn try_urls<T, F, A, E>(
    urls: &[String],
    mut attempt: F,
    mut on_attempt: A,
    mut on_fail: E,
) -> anyhow::Result<(String, T)>
where
    F: FnMut(&str) -> anyhow::Result<T>,
    A: FnMut(usize, usize, &str),
    E: FnMut(usize, usize, &str, &anyhow::Error),
{
    if urls.is_empty() {
        anyhow::bail!("未配置任何可用源地址");
    }
    let total = urls.len();
    let mut errors: Vec<String> = Vec::with_capacity(total);
    for (idx, url) in urls.iter().enumerate() {
        on_attempt(idx + 1, total, url);
        match attempt(url) {
            Ok(val) => return Ok((url.clone(), val)),
            Err(err) => {
                on_fail(idx + 1, total, url, &err);
                errors.push(format!("[{}/{}] {url}：{err}", idx + 1, total));
            }
        }
    }
    anyhow::bail!("所有 {total} 个源均失败：\n{}", errors.join("\n"))
}

/// 安装业务依赖：在业务目录执行 `npm run setup`（幂等可重跑）。
///
/// 前提是业务目录已有 `package.json`（首次初始化在拉取代码之后才会调用）。
pub fn install_dependencies_blocking(app: &AppHandle, dir: &Path) -> anyhow::Result<()> {
    if !dir.join("package.json").is_file() {
        anyhow::bail!("业务目录缺少 package.json：{}", dir.display());
    }
    let mut cmd = env_check::npm_command(&["run", "setup"])?;
    cmd.current_dir(dir);
    service::append_log_line(app, "[setup] 开始安装业务依赖（npm run setup）...");
    let result = run_streamed(app, "bootstrap-log", cmd);
    match &result {
        Ok(()) => service::append_log_line(app, "[setup] 业务依赖安装完成。"),
        Err(e) => service::append_log_line(app, &format!("[setup] 业务依赖安装失败：{e:#}")),
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn try_urls_falls_back_to_next_source_on_failure() {
        let urls = vec![
            "https://src1.example/a".to_string(),
            "https://src2.example/a".to_string(),
            "https://src3.example/a".to_string(),
        ];
        let mut tried = Vec::new();
        let mut failed = Vec::new();

        let (used, val) = try_urls(
            &urls,
            |url| {
                if url.contains("src2") {
                    Ok("ok-from-2")
                } else {
                    anyhow::bail!("timeout")
                }
            },
            |idx, total, url| tried.push((idx, total, url.to_string())),
            |idx, total, url, _| failed.push((idx, total, url.to_string())),
        )
        .expect("第二个源应成功");

        assert_eq!(used, "https://src2.example/a");
        assert_eq!(val, "ok-from-2");
        assert_eq!(tried.len(), 2);
        assert_eq!(failed.len(), 1);
        assert_eq!(failed[0].2, "https://src1.example/a");
    }

    #[test]
    fn try_urls_reports_all_errors_when_exhausted() {
        let urls = vec![
            "https://src1.example/a".to_string(),
            "https://src2.example/a".to_string(),
        ];
        let err = try_urls::<(), _, _, _>(
            &urls,
            |url| anyhow::bail!("boom {url}"),
            |_, _, _| {},
            |_, _, _, _| {},
        )
        .expect_err("全部失败应返回错误");
        let msg = err.to_string();
        assert!(msg.contains("所有 2 个源均失败"), "{msg}");
        assert!(msg.contains("src1.example"), "{msg}");
        assert!(msg.contains("src2.example"), "{msg}");
    }

    #[test]
    fn validate_zip_file_rejects_html_and_accepts_valid_zip() {
        let html = tempfile::NamedTempFile::new().expect("创建临时文件");
        std::fs::write(html.path(), "<!DOCTYPE html><html>error</html>").expect("写 HTML");
        assert!(validate_zip_file(html.path()).is_err(), "HTML 页必须被拒绝");

        let zip_tmp = tempfile::NamedTempFile::new().expect("创建临时 zip");
        {
            let mut writer = zip::ZipWriter::new(zip_tmp.reopen().expect("重开文件"));
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("package.json", opts).expect("写条目");
            writer.write_all(b"{\"version\":\"1.0.0\"}").expect("写内容");
            writer.finish().expect("结束 zip");
        }
        assert!(validate_zip_file(zip_tmp.path()).is_ok(), "合法 zip 应通过校验");
    }
}
