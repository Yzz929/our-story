import type { Connection } from '../lib/useConnection';

function cacheTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '之前';
  }
}

interface RetryProps {
  retrying: boolean;
  onRetry: () => void;
}

/** 有缓存可看时的顶部提示：旧内容仍能看，但明确告诉用户现在不是最新内容 */
export function CloudBanner({
  cachedAt,
  retrying,
  onRetry,
}: RetryProps & { cachedAt: number | null }) {
  return (
    <div className="cloud-banner-wrap">
      <div className="cloud-banner" role="status" aria-live="polite">
        <div className="cloud-banner-copy">
          <strong>{retrying ? '正在重新连接云端…' : '当前显示的是缓存内容'}</strong>
          <span>
            云端暂时连不上，最新内容恢复后会自动更新。
            {cachedAt ? ` 这份缓存来自 ${cacheTime(cachedAt)}。` : ' 这是上次留在这台设备上的内容。'}
          </span>
        </div>
        <button type="button" className="cloud-retry" onClick={onRetry} disabled={retrying}>
          {retrying ? '连接中…' : '重新连接'}
        </button>
      </div>
    </div>
  );
}

/**
 * 云端没读成功时的完整提示页：
 * - no-data：没有本地缓存，绝不拿示例内容冒充真实记录
 * - edit：有缓存，但编辑可能无法同步，先拦住编辑
 */
export function CloudOutage({
  mode,
  cachedAt,
  connection,
  retrying,
  onRetry,
}: RetryProps & {
  mode: 'no-data' | 'edit';
  cachedAt: number | null;
  connection?: Connection;
}) {
  const status = retrying
    ? '正在重新连接云端…'
    : connection?.state === 'offline'
      ? `正在自动重试（第 ${connection.attempts} 次）…`
      : connection?.state === 'probing'
        ? '正在检查连接…'
        : connection?.state === 'online'
          ? '云端接口暂时返回异常，可以点下面按钮再试一次。'
          : '点下面按钮可以立即重试。';

  return (
    <div className="cloud-outage">
      <div className="cloud-outage-card" role="alert">
        <p className="eyebrow">OUR LITTLE WORLD</p>
        <h1>{mode === 'edit' ? '云端还没连上，先不编辑' : '云端内容暂时没加载出来'}</h1>
        {mode === 'edit' ? (
          <>
            <p>
              现在看到的是上次留在这台设备上的缓存内容
              {cachedAt ? `（${cacheTime(cachedAt)}）` : ''}。
              为避免新增或修改没同步，等连接恢复后再编辑。
            </p>
            <p className="cloud-outage-note">连接恢复后本页会自动重连，也可以点下面按钮立即重试。</p>
          </>
        ) : (
          <>
            <p>
              为了不把示例内容误当成你们的记录，这里先不显示页面。也可能是网络暂时不通，或者 Supabase
              项目闲置暂停了。
            </p>
            <p className="cloud-outage-note">云端里的内容不会因此消失；等连接恢复后，页面会自动加载出来。</p>
          </>
        )}
        <p className="cloud-outage-status">
          <i aria-hidden="true" />
          {status}
        </p>
        <div className="cloud-outage-actions">
          <button type="button" className="btn btn-primary" onClick={onRetry} disabled={retrying}>
            {retrying ? '连接中…' : '重新连接'}
          </button>
          {mode === 'edit' && (
            <a className="btn" href="#/">
              回到首页
            </a>
          )}
        </div>
        <p className="cloud-outage-help">
          如果是 Supabase 免费项目闲置暂停：到 Supabase 控制台点「Resume project」恢复，等 1–2
          分钟后这里会自动连上。
        </p>
      </div>
    </div>
  );
}
