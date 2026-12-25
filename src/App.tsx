import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { loadData, saveData, SAMPLE } from './data/store';
import { cloudEnabled, fetchCloudSite } from './data/cloud';
import type { SiteData } from './data/types';
import { useHashRoute, useNow, useReveal, useTheme } from './hooks';
import { elapsedSince } from './lib/date';
import { fillDays, toChineseNumber } from './lib/cn';
import { loadDraft } from './lib/localDraft';
import { loadCloudCache, saveCloudCache } from './lib/cloudCache';
import { useCloudSync } from './lib/useCloudSync';
import { useConnection } from './lib/useConnection';
import { initNativeUi, registerBackHandler } from './lib/native';
import { CloudBanner, CloudOutage } from './components/CloudNotice';
import { Nav } from './components/Nav';
import { Hero } from './components/Hero';
import { Timeline } from './components/Timeline';
import { Gallery, Lightbox } from './components/Gallery';
import type { LightboxState } from './components/Gallery';
import { Anniversaries } from './components/Anniversaries';
import { Quote } from './components/Quote';
import { Footer } from './components/Footer';
import { Editor } from './components/Editor';
import { Gate, gateNeeded } from './components/Gate';
import type { GateConfig } from './components/Gate';
import { MusicPlayer } from './components/MusicPlayer';
import type { Track } from './components/MusicPlayer';
import { SideRail } from './components/SideRail';
import gateConfigJson from './data/cloud-config.json';
import musicJson from './data/music.json';
import { Heart } from './components/Icons';

const gateConfig = (gateConfigJson as { gate?: GateConfig }).gate;
const musicTracks = (musicJson as { tracks?: Track[] }).tracks ?? [];

/** 旧版本在云端读不到时可能会把内置示例写进草稿；它不能冒充“真实缓存” */
function isBuiltInSample(data: SiteData): boolean {
  try {
    return JSON.stringify(data) === JSON.stringify(SAMPLE);
  } catch {
    return false;
  }
}

export default function App() {
  // 本地草稿优先：上次没同步成功（或还没同步）的改动不能丢
  const bootstrap = useRef<{
    data?: SiteData;
    dirty: boolean;
    cache: ReturnType<typeof loadCloudCache>;
    snapshotAt: number | null;
  } | null>(null);
  if (!bootstrap.current) {
    const draft = loadDraft();
    const cache = loadCloudCache();
    const draftIsSnapshot = Boolean(draft && (draft.dirty || !isBuiltInSample(draft.data)));
    bootstrap.current = {
      // 没有真实草稿时，云端快照优先于本机旧数据 / 示例
      data: draftIsSnapshot && draft ? draft.data : cache?.data ?? draft?.data ?? loadData(),
      dirty: draft?.dirty ?? false,
      cache,
      snapshotAt: draftIsSnapshot && draft ? draft.savedAt ?? null : cache?.cachedAt ?? null,
    };
  }

  // 优先级：真实本机草稿（可能含未同步改动）> 上次云端快照 > 本机旧数据/示例
  const [data, setData] = useState<SiteData>(
    () => bootstrap.current?.data ?? bootstrap.current?.cache?.data ?? loadData()
  );
  const [booting, setBooting] = useState(cloudEnabled);
  const [cloudReady, setCloudReady] = useState(!cloudEnabled);
  const [retryingCloud, setRetryingCloud] = useState(false);
  const [cacheAt, setCacheAt] = useState<number | null>(() => bootstrap.current?.snapshotAt ?? null);
  const [unlocked, setUnlocked] = useState(() => !gateNeeded(gateConfig));
  const [theme, toggleTheme] = useTheme();
  const now = useNow(1000);
  const route = useHashRoute();
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const [toast, setToast] = useState('');
  const cloudLoadingRef = useRef(false);

  const cloudOffline = cloudEnabled && !cloudReady && !booting;
  // 只有“真实草稿”或“成功从云端保存的快照”才允许展示缓存；示例草稿不算
  const hasSnapshot = cacheAt !== null;

  // 配了云端就以云端为准（多个设备共享同一份内容）；本地有未同步改动时以本地为准
  const loadCloud = useCallback(async () => {
    if (!cloudEnabled || cloudLoadingRef.current) return;
    cloudLoadingRef.current = true;
    setRetryingCloud(true);
    try {
      const cloud = await fetchCloudSite();
      if (!cloud?.couple) throw new Error('云端还没有保存内容');
      const at = Date.now();
      saveCloudCache(cloud, at);
      setCacheAt(at);
      setCloudReady(true);
      if (bootstrap.current?.dirty) return; // 本地草稿还没传上去，别被云端覆盖
      setData(cloud);
    } catch (err) {
      // 读不到云端就不允许回写，免得用示例数据把云端内容盖掉
      console.warn('[cloud]', err);
      setCloudReady(false);
    } finally {
      cloudLoadingRef.current = false;
      setRetryingCloud(false);
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    void loadCloud();
  }, [loadCloud]);

  // 开机时没连上云端（比如在电梯里打开）→ 网络恢复后自动重连，然后把本地草稿补传
  useEffect(() => {
    if (!cloudEnabled) return;
    const onOnline = () => {
      if (!cloudReady) void loadCloud();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [cloudEnabled, cloudReady, loadCloud]);

  // 云端同步：自动重试 + 本地草稿兜底
  const sync = useCloudSync(data, cloudEnabled && cloudReady, true, bootstrap.current?.dirty ?? false);

  // 每次保存成功，也刷新一次“最后已知内容”快照
  useEffect(() => {
    if (!cloudEnabled || !cloudReady || sync.status !== 'saved') return;
    const at = Date.now();
    saveCloudCache(data, at);
    setCacheAt(at);
  }, [cloudEnabled, cloudReady, sync.status, data]);

  // 一进页面就开始探测云端连通性（口令页阶段也在跑）；连上后如果是开机没读到云端，顺手补一次
  const connection = useConnection(() => {
    if (!cloudReady) void loadCloud();
  });

  // 没配云端时，改动自动存本机浏览器
  useEffect(() => {
    if (cloudEnabled) return;
    const id = window.setTimeout(() => saveData(data), 400);
    return () => window.clearTimeout(id);
  }, [data]);

  // 原生壳：状态栏配色跟随主题，启动图在首屏渲染后收掉
  useEffect(() => {
    void initNativeUi(theme);
  }, [theme]);

  // 安卓物理返回键：先关大图，再从编辑页回首页，其余情况交给系统退出
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    void registerBackHandler(async () => {
      if (lightbox) {
        setLightbox(null);
        return true;
      }
      if (route.startsWith('/edit')) {
        window.location.hash = '#/';
        return true;
      }
      return false;
    }).then((fn) => {
      if (cancelled) fn();
      else dispose = fn;
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [lightbox, route]);

  // 注意：unlocked / booting 变化会重新挂载整个站点，观察器必须跟着重新绑定，
  // 否则解锁后所有 data-reveal 元素会一直停在 opacity:0（整页空白）
  useReveal([data, route, unlocked, booting, cloudReady]);

  // Ctrl / Cmd + E 直接进编辑页
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        window.location.hash = '#/edit';
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(''), 2400);
  };

  const dayIndex = elapsedSince(data.couple.startDate, now).dayIndex;
  const template = data.couple.titleTemplate?.trim();
  const title = template ? fillDays(template, dayIndex) : data.couple.title;
  const highlight = template
    ? template.includes('{cn}')
      ? toChineseNumber(dayIndex)
      : template.includes('{days}')
        ? String(dayIndex)
        : undefined
    : data.couple.titleHighlight || undefined;

  const toastEl = <div className={`toast ${toast ? 'show' : ''}`}>{toast}</div>;

  // 浏览器标签标题也显示「我们的一百六十五天」，分享出去更好看
  useEffect(() => {
    document.title = cloudOffline && !hasSnapshot ? '云端暂时连不上' : title;
  }, [title, cloudOffline, hasSnapshot]);

  // 输口令之前，什么都不放出来
  const gateLocked = !unlocked;
  const editing = !gateLocked && !booting && route.startsWith('/edit');

  let view: ReactNode;
  if (gateLocked) {
    view = (
      <Gate
        config={{
          title: gateConfig?.title ?? '故事的开始',
          hint: gateConfig?.hint ?? '输入我们的那一天',
          passwordHash: gateConfig?.passwordHash,
          password: gateConfig?.password,
          placeholder: gateConfig?.placeholder ?? '口令',
          button: gateConfig?.button ?? '进去看看',
          wrong: gateConfig?.wrong ?? '口令不对，再想想',
        }}
        onUnlock={() => setUnlocked(true)}
        connection={connection}
      />
    );
  } else if (booting) {
    view = (
      <div className="boot">
        <Heart />
        <span>正在打开我们的故事…</span>
      </div>
    );
  } else if (cloudOffline && (route.startsWith('/edit') || !hasSnapshot)) {
    // 没有缓存时绝不把示例内容冒充成真实记录；编辑页在有缓存时也先拦住，避免改动没同步
    view = (
      <CloudOutage
        mode={hasSnapshot ? 'edit' : 'no-data'}
        cachedAt={cacheAt}
        connection={connection}
        retrying={retryingCloud}
        onRetry={() => void loadCloud()}
      />
    );
  } else if (editing) {
    view = (
      <Editor
        data={data}
        onChange={setData}
        onToast={showToast}
        cloudReady={cloudReady}
        sync={cloudEnabled ? sync : undefined}
        connection={connection}
      />
    );
  } else {
    view = (
      <>
        {cloudOffline && (
          <CloudBanner cachedAt={cacheAt} retrying={retryingCloud} onRetry={() => void loadCloud()} />
        )}
        <Nav title={title} theme={theme} onToggleTheme={toggleTheme} />
        <SideRail />
        <Hero data={data} now={now} title={title} highlight={highlight} />

        <section className="section" id="moments">
          <div className="container">
            <div className="section-head" data-reveal>
              <p className="eyebrow">OUR MOMENTS</p>
              <h2 className="section-title">点点滴滴</h2>
              <p className="section-desc">从第一天到现在，那些被认真记住的瞬间。</p>
            </div>
            <Timeline
              milestones={data.milestones}
              startDate={data.couple.startDate}
              boy={data.couple.boy}
              girl={data.couple.girl}
              onPhoto={(src, caption) => setLightbox({ items: [{ id: 'single', src, caption }], index: 0 })}
            />
          </div>
        </section>

        <section className="section" id="gallery">
          <div className="container">
            <div className="section-head" data-reveal>
              <p className="eyebrow">PHOTO WALL</p>
              <h2 className="section-title">我们的照片</h2>
              <p className="section-desc">点开可以放大看。</p>
            </div>
            <Gallery items={data.gallery} onOpen={(index) => setLightbox({ items: data.gallery, index })} />
          </div>
        </section>

        <section className="section" id="anniversaries">
          <div className="container">
            <div className="section-head" data-reveal>
              <p className="eyebrow">SPECIAL DAYS</p>
              <h2 className="section-title">纪念日</h2>
              <p className="section-desc">提前记住，才不会错过。</p>
            </div>
            <Anniversaries items={data.anniversaries} now={now} />
          </div>
        </section>

        <Quote quotes={data.quotes} />
        <Footer data={data} now={now} />

        {lightbox && <Lightbox state={lightbox} onClose={() => setLightbox(null)} />}
      </>
    );
  }

  return (
    <>
      {view}
      {/* 音乐一直挂着（口令页时只是把按钮藏起来），这样点「进去看看」的手势里就能同步开播 */}
      <MusicPlayer tracks={musicTracks} visible={!gateLocked && !booting} />
      {toastEl}
    </>
  );
}
