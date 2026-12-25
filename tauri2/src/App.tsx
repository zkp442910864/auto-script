import { useCallback, useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { openUrl } from '@tauri-apps/plugin-opener';
import { api } from './api';
import type {
  BootstrapSnapshot,
  Stage,
  StatusSnapshot,
  ToolStatus,
  UpdateInfo,
  UpdateResult,
  VersionTag,
} from './types';
import { StatusBadge } from './components/StatusBadge';
import { EnvCard } from './components/EnvCard';
import { LogPanel } from './components/LogPanel';

/** 前端日志行数上限（与 Rust 环形缓冲一致）。 */
const MAX_LOG_LINES = 1000;

/** 各阶段给用户的操作提示（进度说明之外的一句话指引）。 */
const STAGE_HINTS: Record<Stage, string> = {
  checkingEnv: '正在检查 Node.js 与 npm，通常只需要几秒。',
  installingNode: '正在自动安装 Node.js，如弹出密码框请输入开机密码。',
  fetchingCode: '首次启动需要下载业务代码，请保持网络畅通。',
  installingDeps: '首次启动需要安装业务依赖，耗时取决于网速。',
  starting: '正在启动本地服务并做健康检查。',
  ready: '一切就绪，点击「在浏览器中打开」开始操作。',
  stopped: '服务已停止，可点击「重启服务」重新启动。',
  error: '初始化中断，点击「重试」会从失败的阶段继续，不会从头再来。',
};

const BOOTSTRAPPING_STAGES: ReadonlySet<Stage> = new Set([
  'checkingEnv',
  'installingNode',
  'fetchingCode',
  'installingDeps',
  'starting',
]);

function formatVersionLabel(version: string): string {
  return /^\d/.test(version) ? `v${version}` : version;
}

function truncateDescription(text: string, maxChars = 42): string {
  const normalized = text.trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

function formatTagOption(item: VersionTag, latestTag: string | null): string {
  const badges: string[] = [];
  if (item.tag === latestTag) badges.push('最新');
  if (item.relation === 'current') badges.push('当前');
  const head = badges.length > 0 ? `${item.tag}（${badges.join('、')}）` : item.tag;
  if (!item.description) return head;
  return `${head} - ${truncateDescription(item.description)}`;
}

function actionLabelForTag(item: VersionTag | undefined, fallbackTag: string): string {
  if (!item) return `切换到 ${fallbackTag}`;
  switch (item.relation) {
    case 'newer':
      return `更新到 ${item.tag}`;
    case 'older':
      return `回退到 ${item.tag}`;
    case 'current':
      return `重装 ${item.tag}`;
    default:
      return `切换到 ${item.tag}`;
  }
}

function reconcileUpdateInfoAfterSwitch(prev: UpdateInfo, result: UpdateResult): UpdateInfo {
  const installedIndex = prev.availableTags.findIndex((t) => t.tag === result.tag);
  const availableTags =
    installedIndex >= 0
      ? prev.availableTags.map((item, idx): VersionTag => {
          if (item.tag === result.tag || item.version === result.localVersion) {
            return { ...item, relation: 'current' };
          }
          return { ...item, relation: idx < installedIndex ? 'newer' : 'older' };
        })
      : prev.availableTags;
  const hasUpdate =
    availableTags.length > 0
      ? availableTags[0].relation === 'newer'
      : prev.remoteVersion !== null && prev.remoteVersion !== result.localVersion;
  return {
    ...prev,
    hasUpdate,
    localVersion: result.localVersion,
    availableTags,
  };
}

export default function App() {
  const [boot, setBoot] = useState<BootstrapSnapshot | null>(null);
  const [svc, setSvc] = useState<StatusSnapshot | null>(null);
  const [env, setEnv] = useState<ToolStatus[]>([]);
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localVersion, setLocalVersion] = useState<string | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [selectedTag, setSelectedTag] = useState<string>('');
  const [updatingTag, setUpdatingTag] = useState<string | null>(null);
  const [updateNotice, setUpdateNotice] = useState<string | null>(null);

  const stage: Stage = boot?.stage ?? 'checkingEnv';
  const isBootstrapping = BOOTSTRAPPING_STAGES.has(stage);
  const port = boot?.port ?? svc?.port ?? null;
  /** 崩溃细节来自 service-status；流水线自己的失败原因在 boot.error。 */
  const crashDetail =
    svc && (svc.phase === 'crashed' || svc.phase === 'error') ? svc.detail : null;
  const errorText = error ?? boot?.error ?? crashDetail ?? null;

  /** 追加一行日志（超出上限时裁剪）。 */
  const pushLine = useCallback((line: string) => {
    setLines((prev) => {
      const next = [...prev, line];
      return next.length > MAX_LOG_LINES ? next.slice(next.length - MAX_LOG_LINES) : next;
    });
  }, []);

  /** 统一的忙碌保护 + 错误捕获。 */
  const guard = useCallback(
    async (key: string, fn: () => Promise<void>) => {
      if (busy) return;
      setBusy(key);
      setError(null);
      try {
        await fn();
      } catch (e) {
        setError(typeof e === 'string' ? e : String(e));
      } finally {
        setBusy(null);
      }
    },
    [busy],
  );

  // 订阅 Rust 侧事件：4 个日志流 + 流水线快照 + 服务进程快照
  useEffect(() => {
    const unlisteners: Array<() => void> = [];
    void (async () => {
      for (const event of ['bootstrap-log', 'service-log', 'env-log', 'update-log']) {
        unlisteners.push(await listen<string>(event, (e) => pushLine(e.payload)));
      }
      unlisteners.push(
        await listen<BootstrapSnapshot>('bootstrap-status', (e) => setBoot(e.payload)),
      );
      unlisteners.push(
        await listen<StatusSnapshot>('service-status', (e) => setSvc(e.payload)),
      );
    })();
    return () => {
      unlisteners.forEach((fn) => fn());
    };
  }, [pushLine]);

  // 初始化：同步当前阶段（启动早期事件可能已发完）、历史日志、环境清单
  useEffect(() => {
    void (async () => {
      try {
        setBoot(await api.bootstrapStatus());
      } catch {
        /* 同步失败时依赖后续事件 */
      }
      setLines(await api.getLogs().catch(() => [] as string[]));
      try {
        setEnv(await api.checkEnvironment());
      } catch {
        /* 环境检测失败时由流水线错误条提示 */
      }
      const version = await api.businessVersion().catch(() => null);
      if (version) setLocalVersion(version);
    })();
  }, []);

  // 启动流水线完成后刷新一次当前本地业务版本
  useEffect(() => {
    if (isBootstrapping) return;
    void api
      .businessVersion()
      .then((version) => {
        if (version) setLocalVersion(version);
      })
      .catch(() => {
        /* 忽略版本读取失败 */
      });
  }, [isBootstrapping, stage]);

  const handleInstallNode = () =>
    void guard('installNode', async () => {
      setEnv(await api.installNode());
    });

  const handleRetry = () =>
    void guard('retry', async () => {
      setBoot(await api.retryPipeline());
    });

  const handleRestart = () =>
    void guard('restart', async () => {
      setBoot(await api.restartService());
    });

  const handleCheckUpdate = () =>
    void guard('checkUpdate', async () => {
      setUpdateNotice(null);
      const info = await api.checkUpdate();
      setUpdateInfo(info);
      if (info.localVersion && info.localVersion !== '未初始化') {
        setLocalVersion(info.localVersion);
      }
      setSelectedTag(info.latestTag ?? info.availableTags[0]?.tag ?? '');
    });

  const handlePerformUpdate = (targetTag?: string) =>
    void guard('update', async () => {
      setUpdateNotice(null);
      setUpdatingTag(targetTag ?? updateInfo?.latestTag ?? null);
      try {
        const result = await api.performUpdate(targetTag);
        setLocalVersion(result.localVersion);
        setSelectedTag(result.tag);
        setUpdateInfo((prev) =>
          prev ? reconcileUpdateInfoAfterSwitch(prev, result) : prev,
        );
        setUpdateNotice(
          `已切换至版本 ${result.tag}（当前业务版本：${formatVersionLabel(result.localVersion)}）`,
        );
      } finally {
        setUpdatingTag(null);
      }
    });

  const handleOpenBusinessDir = () =>
    void guard('openDir', async () => {
      await api.openBusinessDir();
    });

  const handleOpenBrowser = () => {
    if (!port) return;
    void openUrl(`http://127.0.0.1:${port}`).catch((e) =>
      setError(typeof e === 'string' ? e : String(e)),
    );
  };

  const canOpenBrowser = stage === 'ready' && port !== null;
  const showProgressCard = stage !== 'ready';
  const showProgressBar =
    boot !== null && boot.progress !== null && showProgressCard && stage !== 'stopped';
  const selectedTagItem = updateInfo?.availableTags.find((item) => item.tag === selectedTag);
  const currentTagItem = updateInfo?.availableTags.find(
    (item) => item.relation === 'current',
  );
  const canManageVersion = busy === null && !isBootstrapping;

  return (
    <div className="app">
      <header className="topbar">
        <h1>发货控制台</h1>
        <StatusBadge stage={stage} port={port} />
        {localVersion && (
          <span
            className="version-chip"
            title={
              currentTagItem?.description
                ? `当前已安装的业务代码版本：${currentTagItem.description}`
                : '当前已安装的业务代码版本'
            }
          >
            代码 {formatVersionLabel(localVersion)}
          </span>
        )}
        <div className="spacer" />
        <button
          className="link"
          onClick={handleOpenBusinessDir}
          disabled={busy !== null}
          title="在文件管理器中打开业务代码目录（排查用）"
        >
          打开业务目录
        </button>
      </header>

      {errorText && (
        <div className="banner error-banner">
          <span className="banner-text">{errorText}</span>
          {stage === 'error' && (
            <button className="primary" onClick={handleRetry} disabled={busy !== null}>
              重试
            </button>
          )}
          <button className="ghost" onClick={() => setError(null)}>
            关闭
          </button>
        </div>
      )}

      {showProgressCard && (
        <section className="card progress-card">
          <h2>启动进度</h2>
          <p className="progress-detail">{boot?.detail ?? '正在启动…'}</p>
          {showProgressBar && boot && (
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${boot.progress ?? 0}%` }} />
            </div>
          )}
          <p className="muted">{STAGE_HINTS[stage]}</p>
        </section>
      )}

      {(updateInfo || updateNotice) && (
        <div className="banner update-banner update-panel">
          <div className="update-panel-header">
            <span className="banner-text">
              {updateInfo?.message
                ? updateInfo.message
                : updateInfo?.hasUpdate
                  ? `发现新版本：当前 ${formatVersionLabel(updateInfo.localVersion)} → 最新 ${updateInfo.latestTag ?? formatVersionLabel(updateInfo.remoteVersion ?? '')}`
                  : updateInfo
                    ? `已是最新版本（当前 ${formatVersionLabel(updateInfo.localVersion)}）`
                    : updateNotice}
            </span>
            <div className="update-panel-head-actions">
              <button onClick={handleCheckUpdate} disabled={!canManageVersion}>
                {busy === 'checkUpdate' ? '检查中…' : '刷新标签'}
              </button>
              <button
                className="ghost"
                onClick={() => {
                  setUpdateInfo(null);
                  setUpdateNotice(null);
                }}
                disabled={busy === 'update'}
              >
                关闭
              </button>
            </div>
          </div>

          {updateInfo && updateNotice && <div className="update-notice">{updateNotice}</div>}

          {updateInfo && updateInfo.availableTags.length > 0 && (
            <>
              <div className="update-panel-controls">
                <label className="version-select-label" htmlFor="version-tag-select">
                  指定版本
                </label>
                <select
                  id="version-tag-select"
                  className="version-select"
                  value={selectedTag}
                  onChange={(e) => setSelectedTag(e.target.value)}
                  disabled={!canManageVersion}
                  title={selectedTagItem?.description ?? selectedTag}
                >
                  {updateInfo.availableTags.map((item) => (
                    <option key={item.tag} value={item.tag}>
                      {formatTagOption(item, updateInfo.latestTag)}
                    </option>
                  ))}
                </select>
                <button
                  className="primary"
                  onClick={() => handlePerformUpdate(selectedTag)}
                  disabled={!canManageVersion || !selectedTag}
                >
                  {busy === 'update'
                    ? `正在切换到 ${updatingTag ?? selectedTag}…`
                    : actionLabelForTag(selectedTagItem, selectedTag)}
                </button>
                {updateInfo.hasUpdate &&
                  updateInfo.latestTag &&
                  selectedTag !== updateInfo.latestTag && (
                    <button
                      onClick={() => handlePerformUpdate(updateInfo.latestTag ?? undefined)}
                      disabled={!canManageVersion}
                    >
                      更新到最新 ({updateInfo.latestTag})
                    </button>
                  )}
                <span className="update-tag-count">
                  共 {updateInfo.availableTags.length} 个 Tag
                </span>
              </div>
              {selectedTagItem?.description && (
                <div className="update-tag-desc">
                  <span className="update-tag-desc-label">
                    {selectedTagItem.tag} 说明：
                  </span>
                  <span>{selectedTagItem.description}</span>
                </div>
              )}
              <p className="update-panel-hint">
                从 Git Tag 拉取代码，支持升级、回退或重装指定版本；登录态、截图、日志与已安装依赖会自动保留。
              </p>
            </>
          )}
        </div>
      )}

      <div className="actions">
        <button
          className="primary"
          onClick={handleOpenBrowser}
          disabled={!canOpenBrowser}
          title={canOpenBrowser ? `http://127.0.0.1:${port}` : '服务未运行'}
        >
          在浏览器中打开
        </button>
        <button onClick={handleCheckUpdate} disabled={!canManageVersion}>
          {busy === 'checkUpdate' ? '正在检查版本…' : '检查更新 / 切换版本'}
        </button>
        <button onClick={handleRestart} disabled={busy !== null || stage === 'fetchingCode'}>
          重启服务
        </button>
      </div>

      <EnvCard statuses={env} busy={busy} onInstall={handleInstallNode} />

      <LogPanel lines={lines} />
    </div>
  );
}
