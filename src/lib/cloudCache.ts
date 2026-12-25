import type { SiteData } from '../data/types';

/**
 * 最后一次成功从云端读到的内容快照。
 *
 * 云端不可达时用它继续展示，而不是把内置示例当成真实记录；
 * 第一次打开就没有缓存时，App 会显示明确的“云端内容没加载出来”提示。
 */
const KEY = 'our-story:cloud-cache:v1';

export interface CloudCache {
  data: SiteData;
  cachedAt: number;
}

function looksLikeSiteData(value: unknown): value is SiteData {
  const d = value as Partial<SiteData> | null;
  return Boolean(d && typeof d === 'object' && d.couple && Array.isArray(d.milestones) && Array.isArray(d.gallery));
}

export function loadCloudCache(): CloudCache | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CloudCache>;
    if (!looksLikeSiteData(parsed.data) || typeof parsed.cachedAt !== 'number') return null;
    return { data: parsed.data, cachedAt: parsed.cachedAt };
  } catch {
    return null;
  }
}

export function saveCloudCache(data: SiteData, cachedAt = Date.now()): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ data, cachedAt } satisfies CloudCache));
  } catch {
    /* 本地缓存写不进去不影响云端同步 */
  }
}
