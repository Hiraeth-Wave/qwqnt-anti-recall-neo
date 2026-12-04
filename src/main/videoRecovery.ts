import fs from 'node:fs';
import path from 'node:path';
import {
  RICH_MEDIA_DOWNLOAD_TYPE,
  RICH_MEDIA_THUMB_SIZE,
  getNTWrapperSession,
  triggerDownloadRichMedia,
  waitForNativeDownload,
} from './nativeMedia';
import { getNetSession, isValidImageFile } from './imageRecovery';
import type { Logger } from './logger';

export const VIDEO_THUMB_SIZES = [0, 198, 720] as const;
export type VideoRecoveryMode = 'url' | 'preload';
const MIN_VIDEO_BYTES = 128;
const VIDEO_PRELOAD_DELAY_MS = 1800;
const MAX_VIDEO_CONCURRENT = 2;
const PLAY_URL_CAPTURE_RETRY_MS = 1500;
const PLAY_URL_CAPTURE_MAX_ATTEMPTS = 4;
const PLAY_URL_PROBE_TIMEOUT_MS = 60_000;
const PLAY_URL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PLAY_URL_MAX_ENTRIES = 5000;

export function hasVideoElements(msg: any): boolean {
  return Array.isArray(msg?.elements) && msg.elements.some((el: any) => Boolean(el?.videoElement));
}

export function isValidVideoFile(filePath: unknown): boolean {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > MIN_VIDEO_BYTES;
  } catch {
    return false;
  }
}

export function extractThumbPathFromRaw(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Map) {
    for (const key of VIDEO_THUMB_SIZES) {
      const v = raw.get(key) ?? raw.get(String(key));
      if (typeof v === 'string' && v) return v;
    }
    for (const v of raw.values()) {
      if (typeof v === 'string' && v) return v;
    }
    return '';
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    for (const key of VIDEO_THUMB_SIZES) {
      const v = obj[String(key)];
      if (typeof v === 'string' && v) return v;
    }
    for (const v of Object.values(obj)) {
      if (typeof v === 'string' && v) return v;
    }
  }
  return '';
}

export function buildLocalVideoThumbCandidates(video: any): string[] {
  const filePath = typeof video?.filePath === 'string' ? video.filePath : '';
  if (!filePath) return [];

  const videoDir = path.dirname(filePath);
  const thumbDirs = [
    path.join(path.dirname(videoDir), 'Thumb'),
    path.join(videoDir, 'Thumb'),
    videoDir,
  ];

  const stems = new Set<string>();
  for (const field of ['videoMd5', 'thumbMd5'] as const) {
    const val = video?.[field];
    if (typeof val === 'string' && val.trim()) {
      stems.add(val.trim());
      stems.add(val.trim().toLowerCase());
    }
  }
  const fileName = typeof video?.fileName === 'string' ? video.fileName : '';
  if (fileName) {
    const stripped = fileName.replace(/\.[a-z0-9]+$/i, '');
    if (stripped) stems.add(stripped);
  }
  const baseFromPath = path.basename(filePath, path.extname(filePath));
  if (baseFromPath) stems.add(baseFromPath);

  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const dir of thumbDirs) {
    for (const stem of stems) {
      for (const name of [
        `${stem}_0.png`,
        `${stem}.png`,
        `${stem}_0.jpg`,
        `${stem}.jpg`,
        `${stem}_720.jpg`,
        `${stem}_720.png`,
      ]) {
        const full = path.join(dir, name);
        if (!seen.has(full)) {
          seen.add(full);
          candidates.push(full);
        }
      }
    }
  }
  return candidates;
}

export function findBackupVideoThumb(
  imagesDir: string | undefined,
  msgId: string,
  idx: number,
  video: any,
  cachedDirFiles?: string[],
): string {
  if (!imagesDir) return '';
  try {
    const files = cachedDirFiles ?? (fs.existsSync(imagesDir) ? fs.readdirSync(imagesDir) : []);
    const exactPrefix = `vthumb_${msgId}_${idx}_`;
    for (const f of files) {
      if (f.startsWith(exactPrefix)) {
        const full = path.join(imagesDir, f);
        if (isValidImageFile(full)) return full;
      }
    }
    const md5 = String(video?.thumbMd5 || video?.videoMd5 || '').toLowerCase();
    if (md5.length >= 16) {
      const needle = `_${md5.slice(0, 32)}`;
      for (const f of files) {
        if (f.startsWith('vthumb_') && f.toLowerCase().includes(needle)) {
          const full = path.join(imagesDir, f);
          if (isValidImageFile(full)) return full;
        }
      }
    }
  } catch {
    // ignore backup scan errors
  }
  return '';
}

export function resolveVideoThumbPath(
  video: any,
  opts?: { imagesDir?: string; msgId?: string; idx?: number; cachedDirFiles?: string[] },
): string {
  const fromRaw = extractThumbPathFromRaw(video?.thumbPath);
  if (fromRaw && isValidImageFile(fromRaw)) return fromRaw;

  for (const candidate of buildLocalVideoThumbCandidates(video)) {
    if (isValidImageFile(candidate)) return candidate;
  }

  if (opts?.imagesDir && opts.msgId != null) {
    const backup = findBackupVideoThumb(
      opts.imagesDir,
      opts.msgId,
      opts.idx ?? 0,
      video,
      opts.cachedDirFiles,
    );
    if (backup) return backup;
  }

  return '';
}

export function resolveVideoFilePath(video: any): string {
  const fp = typeof video?.filePath === 'string' ? video.filePath : '';
  return isValidVideoFile(fp) ? fp : '';
}

export function backupVideoThumbToDir(
  imagesDir: string,
  msgId: string,
  idx: number,
  video: any,
  thumbPath: string,
): string {
  if (!thumbPath || !isValidImageFile(thumbPath)) return thumbPath;
  try {
    fs.mkdirSync(imagesDir, { recursive: true });
    const ext = path.extname(thumbPath) || '.jpg';
    const hash = String(video?.thumbMd5 || video?.videoMd5 || 'cover')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 32);
    const dest = path.join(imagesDir, `vthumb_${msgId}_${idx}_${hash}${ext}`);
    if (!isValidImageFile(dest)) {
      fs.copyFileSync(thumbPath, dest);
    }
    return dest;
  } catch {
    return thumbPath;
  }
}

/**
 * Normalizes videoElement.thumbPath from Map -> plain object before JSON.stringify persistence,
 * preventing cover loss after restarting QQ.
 */
export function prepareRecordVideoForStorage<T extends { id: string; msg: any }>(
  record: T,
  imagesDir: string,
  saveBackup: boolean,
): T {
  const msg = record?.msg;
  if (!Array.isArray(msg?.elements) || !msg.elements.some((el: any) => Boolean(el?.videoElement))) {
    return record;
  }

  const nextElements = msg.elements.map((el: any, idx: number) => {
    const video = el?.videoElement;
    if (!video) return el;

    let thumb = resolveVideoThumbPath(video, { imagesDir, msgId: record.id, idx });
    if (thumb && saveBackup) {
      backupVideoThumbToDir(imagesDir, record.id, idx, video, thumb);
    }
    if (!thumb) {
      thumb = extractThumbPathFromRaw(video.thumbPath);
    }
    if (!thumb) return el;

    const thumbObj: Record<string, string> = {};
    for (const sz of VIDEO_THUMB_SIZES) {
      thumbObj[String(sz)] = thumb;
    }

    return {
      ...el,
      videoElement: {
        ...video,
        thumbPath: thumbObj,
      },
    };
  });

  return {
    ...record,
    msg: {
      ...msg,
      elements: nextElements,
    },
  };
}

/**
 * Restores videoElement.thumbPath back to Map<number, string> and fixes transferStatus
 * so QQNT renders recalled video covers and plays cached videos after restart.
 */
export function hydrateVideoElementsForRuntime(msg: any, imagesDir?: string): void {
  if (!Array.isArray(msg?.elements)) return;
  const msgId = String(msg?.msgId ?? '');

  for (let idx = 0; idx < msg.elements.length; idx++) {
    const video = msg.elements[idx]?.videoElement;
    if (!video) continue;

    const thumb = resolveVideoThumbPath(video, { imagesDir, msgId, idx });
    if (thumb) {
      video.thumbPath = new Map<number, string>(VIDEO_THUMB_SIZES.map(sz => [sz, thumb]));
    } else if (!(video.thumbPath instanceof Map)) {
      const fallback = extractThumbPathFromRaw(video.thumbPath);
      video.thumbPath = fallback
        ? new Map<number, string>(VIDEO_THUMB_SIZES.map(sz => [sz, fallback]))
        : new Map<number, string>();
    }

    if (resolveVideoFilePath(video)) {
      video.transferStatus = 2;
      video.invalidState = 0;
    }
  }
}

export function mergeVideoFields(prevMsg: any, nextMsg: any): any {
  if (!Array.isArray(prevMsg?.elements) || !Array.isArray(nextMsg?.elements)) return nextMsg;

  for (let i = 0; i < nextMsg.elements.length; i++) {
    const nextVideo = nextMsg.elements[i]?.videoElement;
    if (!nextVideo) continue;

    const prevEl =
      prevMsg.elements.find((e: any) => e?.elementId && e.elementId === nextMsg.elements[i]?.elementId) ??
      prevMsg.elements[i];
    const prevVideo = prevEl?.videoElement;
    if (!prevVideo) continue;

    if (!nextVideo.filePath && prevVideo.filePath) nextVideo.filePath = prevVideo.filePath;
    if (!nextVideo.videoMd5 && prevVideo.videoMd5) nextVideo.videoMd5 = prevVideo.videoMd5;
    if (!nextVideo.thumbMd5 && prevVideo.thumbMd5) nextVideo.thumbMd5 = prevVideo.thumbMd5;
    if (!nextVideo.fileName && prevVideo.fileName) nextVideo.fileName = prevVideo.fileName;
    if (!nextVideo.fileSize && prevVideo.fileSize) nextVideo.fileSize = prevVideo.fileSize;

    const nextThumb = extractThumbPathFromRaw(nextVideo.thumbPath);
    const prevThumb = extractThumbPathFromRaw(prevVideo.thumbPath);
    if (!nextThumb && prevThumb) {
      nextVideo.thumbPath =
        prevVideo.thumbPath instanceof Map
          ? new Map(prevVideo.thumbPath)
          : new Map<number, string>(VIDEO_THUMB_SIZES.map(sz => [sz, prevThumb]));
    }
  }

  return nextMsg;
}

interface VideoPreloadTask {
  msgRecord: any;
  el: any;
  filePath: string;
  fileSize: number;
  preferredPeerId?: number;
}

export class VideoRecoveryManager {
  private imagesDir: string;
  private mode: VideoRecoveryMode = 'url';
  private maxSizeBytes = 50 * 1024 * 1024;
  private saveImagesToDataDir = false;
  private queue: VideoPreloadTask[] = [];
  private activeCount = 0;
  private queuedKeys = new Set<string>();
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private playUrls = new Map<string, { url: string; capturedAt: number }>();
  private playUrlFile: string;
  private playUrlSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private capturingUrls = new Set<string>();
  private failedCaptureKeys = new Set<string>();
  private probedRecallKeys = new Set<string>();
  private warnedNoPlayUrlApi = false;
  private loggedPlayUrlDiag = false;
  private log: Logger;

  constructor(dataDir: string, log: Logger) {
    this.imagesDir = path.join(dataDir, 'images');
    this.playUrlFile = path.join(dataDir, 'video-play-urls.json');
    this.log = log;
    this.loadPlayUrls();
  }

  configure(opts: {
    mode: VideoRecoveryMode;
    videoPreDownloadMaxSizeMB: number;
    saveImagesToDataDir: boolean;
  }): void {
    this.mode = opts.mode === 'preload' ? 'preload' : 'url';
    const mb = Number(opts.videoPreDownloadMaxSizeMB);
    this.maxSizeBytes = Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : 0;
    this.saveImagesToDataDir = Boolean(opts.saveImagesToDataDir);
  }

  private loadPlayUrls(): void {
    try {
      if (!fs.existsSync(this.playUrlFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.playUrlFile, 'utf-8')) as Record<string, any>;
      const cutoff = Date.now() - PLAY_URL_RETENTION_MS;
      for (const [key, value] of Object.entries(raw)) {
        if (!value || typeof value.url !== 'string' || !value.url) continue;
        if (Number(value.capturedAt ?? 0) < cutoff) continue;
        this.playUrls.set(key, { url: value.url, capturedAt: Number(value.capturedAt ?? 0) });
      }
    } catch (e: any) {
      this.log.warn('[VideoUrlProbe] 读取 URL 缓存失败：', e?.message ?? e);
    }
  }

  private persistPlayUrlsSoon(): void {
    if (this.playUrlSaveTimer) return;
    this.playUrlSaveTimer = setTimeout(() => {
      this.playUrlSaveTimer = null;
      try {
        const cutoff = Date.now() - PLAY_URL_RETENTION_MS;
        const entries = [...this.playUrls.entries()]
          .filter(([, value]) => value.capturedAt >= cutoff)
          .sort((a, b) => b[1].capturedAt - a[1].capturedAt)
          .slice(0, PLAY_URL_MAX_ENTRIES);
        const raw = Object.fromEntries(entries);
        fs.mkdirSync(path.dirname(this.playUrlFile), { recursive: true });
        fs.writeFileSync(this.playUrlFile, JSON.stringify(raw), 'utf-8');
      } catch (e: any) {
        this.log.warn('[VideoUrlProbe] 写入 URL 缓存失败：', e?.message ?? e);
      }
    }, 1000);
  }

  capturePlayUrls(msgRecord: any): void {
    if (this.mode !== 'url') return;
    if (!Array.isArray(msgRecord?.elements) || !msgRecord?.msgId) return;
    let count = 0;
    for (const el of msgRecord.elements) {
      if (!el?.videoElement || !el?.elementId) continue;
      count++;
      void this.capturePlayUrl(msgRecord, el);
    }
    if (count > 0) {
      this.log.info(`[VideoUrlProbe] 开始捕获视频 URL msgId=${msgRecord.msgId} videos=${count}`);
    }
  }

  private async capturePlayUrl(msgRecord: any, el: any): Promise<void> {
    const key = `${String(msgRecord.msgId)}:${String(el.elementId)}`;
    if (this.playUrls.has(key) || this.capturingUrls.has(key) || this.failedCaptureKeys.has(key)) return;

    this.capturingUrls.add(key);
    try {
      for (let attempt = 0; attempt < PLAY_URL_CAPTURE_MAX_ATTEMPTS; attempt++) {
        if (attempt > 0) {
          await new Promise(resolve => setTimeout(resolve, PLAY_URL_CAPTURE_RETRY_MS));
        }

        const session = getNTWrapperSession();
        const rm = session?.getRichMediaService?.();
        if (!rm) {
          this.logPlayUrlDiagnostic(session, rm);
          continue;
        }

        const callV2 = rm.getVideoPlayUrlV2;
        const callV1 = rm.getVideoPlayUrl;
        const method = typeof callV2 === 'function' ? callV2 : callV1;
        if (typeof method !== 'function') {
          this.logPlayUrlDiagnostic(session, rm);
          continue;
        }

        const peer = {
          chatType: Number(msgRecord.chatType ?? 2),
          peerUid: String(msgRecord.peerUid ?? ''),
          guildId: String(msgRecord.guildId ?? ''),
        };
        const timeout = (ms: number) =>
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('getVideoPlayUrl timeout')), ms));
        const invoke = async (exParam: any): Promise<any> => {
          const callArgs: any[] = [peer, String(msgRecord.msgId), String(el.elementId), 0, exParam];
          const returned = method.call(rm, ...callArgs);
          if (returned && typeof returned.then === 'function') {
            return await Promise.race([returned, timeout(5000)]);
          }
          if (returned !== undefined) return returned;

          const result = await Promise.race([
            new Promise(resolve => {
              const cb = (...cbArgs: any[]) => {
                const picked =
                  cbArgs.find(a => a && typeof a === 'object' && ('urlResult' in a || 'result' in a)) ?? cbArgs[0];
                resolve(picked);
              };
              try {
                method.call(rm, ...callArgs, cb);
              } catch (e) {
                resolve({ __error: e });
              }
            }),
            timeout(5000),
          ]);
          this.log.info(`[VideoUrlProbe] 内核方法返回 undefined，已改用回调方式 msgId=${msgRecord.msgId}`);
          return result;
        };

        const isV2 = typeof callV2 === 'function';
        const exParams = isV2
          ? [
              { downSourceType: 1, triggerType: 0 },
              { downSourceType: 0, triggerType: 0 },
              { downSourceType: 0, triggerType: 2 },
            ]
          : [0];

        let lastCode = 0;
        let lastMsg = '';
        for (const exParam of exParams) {
          const res = await invoke(exParam);
          const rawResult = res?.result;
          const code =
            typeof rawResult === 'number' ? rawResult : Number(rawResult?.errCode ?? res?.errCode ?? 0);
          const errMsg =
            typeof rawResult === 'object' ? String(rawResult?.errMsg ?? '') : String(res?.errMsg ?? '');
          const domainUrls = res?.urlResult?.domainUrl;
          const url = Array.isArray(domainUrls)
            ? String(domainUrls.find((item: any) => typeof item?.url === 'string' && item.url)?.url ?? '')
            : '';

          if (code === 0 && url) {
            this.playUrls.set(key, { url, capturedAt: Date.now() });
            this.persistPlayUrlsSoon();
            let host = '';
            try {
              host = new URL(url).host;
            } catch {
              // ignore malformed url
            }
            this.log.info(
              `[VideoUrlProbe] 已缓存播放 URL msgId=${msgRecord.msgId} host=${host} len=${url.length} ex=${JSON.stringify(exParam)}`,
            );
            return;
          }

          lastCode = code;
          lastMsg = errMsg;
          this.log.info(
            `[VideoUrlProbe] 取 URL 未成功 msgId=${msgRecord.msgId} code=${code} msg=${errMsg} ex=${JSON.stringify(exParam)}`,
          );
        }

        this.failedCaptureKeys.add(key);
        this.log.warn(`[VideoUrlProbe] 播放 URL 获取失败 msgId=${msgRecord.msgId} code=${lastCode} msg=${lastMsg}`);
        return;
      }

      if (!this.warnedNoPlayUrlApi) {
        this.warnedNoPlayUrlApi = true;
        this.log.warn('[VideoUrlProbe] 当前内核未提供 getVideoPlayUrlV2，实验无法继续');
      }
    } catch (e: any) {
      this.log.warn(`[VideoUrlProbe] 取播放 URL 异常 msgId=${msgRecord?.msgId}：`, e?.message ?? e);
    } finally {
      this.capturingUrls.delete(key);
    }
  }

  private logPlayUrlDiagnostic(session: any, rm: any): void {
    if (this.loggedPlayUrlDiag) return;
    this.loggedPlayUrlDiag = true;
    const methodsOf = (obj: any) => {
      if (!obj) return [];
      try {
        return [
          ...new Set([...Object.keys(obj), ...Object.getOwnPropertyNames(Object.getPrototypeOf(obj))]),
        ].filter(k => /video|media|rich|download|play/i.test(k));
      } catch {
        return [];
      }
    };
    this.log.warn(
      '[VideoUrlProbe] 内核服务诊断',
      JSON.stringify({
        hasSession: Boolean(session),
        hasRichMediaService: typeof session?.getRichMediaService === 'function',
        hasMsgService: typeof session?.getMsgService === 'function',
        serviceMethods: methodsOf(rm),
        types: {
          v2: typeof rm?.getVideoPlayUrlV2,
          v1: typeof rm?.getVideoPlayUrl,
          visit: typeof rm?.getVideoPlayUrlInVisit,
          download: typeof rm?.downloadRichMediaInVisit,
        },
      }),
    );
  }

  private async probeRecalledPlayUrl(
    msgRecord: any,
    el: any,
    video: any,
    onRecovered?: (msgRecord: any, elementId: string, filePath: string) => void,
  ): Promise<void> {
    const key = `${String(msgRecord.msgId)}:${String(el.elementId)}`;
    if (this.probedRecallKeys.has(key)) return;
    this.probedRecallKeys.add(key);
    const cached = this.playUrls.get(key);
    if (!cached) {
      this.log.info(`[VideoUrlProbe] 撤回时没有缓存 URL msgId=${msgRecord.msgId}，保持原逻辑`);
      return;
    }

    let host = '';
    try {
      host = new URL(cached.url).host;
    } catch {
      // ignore malformed url
    }
    this.log.info(`[VideoUrlProbe] 撤回后开始用缓存 URL 下载 msgId=${msgRecord.msgId} host=${host}`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PLAY_URL_PROBE_TIMEOUT_MS);
    try {
      const res = await getNetSession().fetch(cached.url, { signal: controller.signal });
      const buf = Buffer.from(await res.arrayBuffer());
      const isMp4 = buf.length > 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp';
      this.log.info(`[VideoUrlProbe] HTTP ${res.status} bytes=${buf.length} mp4=${isMp4} msgId=${msgRecord.msgId}`);
      if (!res.ok || !isMp4) return;

      const filePath = typeof video?.filePath === 'string' ? video.filePath : '';
      const target = filePath || path.join(path.dirname(this.imagesDir), 'videos', `${msgRecord.msgId}_${el.elementId}.mp4`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      video.filePath = target;
      video.transferStatus = 2;
      video.invalidState = 0;
      this.playUrls.delete(key);
      this.persistPlayUrlsSoon();
      this.log.info(`[VideoUrlProbe] 撤回视频写入成功 path=${target}`);
      onRecovered?.(msgRecord, String(el.elementId), target);
    } catch (e: any) {
      this.log.warn(`[VideoUrlProbe] 撤回视频下载失败 msgId=${msgRecord.msgId}：`, e?.message ?? e);
    } finally {
      clearTimeout(timer);
    }
  }

  enqueuePreDownload(msgRecord: any, preferredPeerId?: number): void {
    if (this.mode !== 'preload' || !Array.isArray(msgRecord?.elements)) return;
    const msgId = String(msgRecord?.msgId ?? '');
    if (!msgId) return;

    for (const el of msgRecord.elements) {
      const video = el?.videoElement;
      if (!video || !el?.elementId) continue;

      const key = `${msgId}:${String(el.elementId)}`;
      if (this.queuedKeys.has(key)) continue;

      const filePath = typeof video.filePath === 'string' ? video.filePath : '';
      if (!filePath) continue;
      if (isValidVideoFile(filePath)) continue;

      const fileSize = Number(video.fileSize ?? 0);
      if (this.maxSizeBytes > 0 && Number.isFinite(fileSize) && fileSize > this.maxSizeBytes) {
        this.log.debug(`[VideoPreload] 跳过超过大小限制的消息：msgId=${msgId}，大小=${fileSize}B > ${this.maxSizeBytes}B`);
        this.rememberKey(key);
        continue;
      }

      this.rememberKey(key);
      const timer = setTimeout(() => {
        this.pendingTimers.delete(timer);
        if (this.mode !== 'preload') return;
        if (isValidVideoFile(filePath)) return;
        this.queue.push({ msgRecord, el, filePath, fileSize, preferredPeerId });
        this.pumpQueue();
      }, VIDEO_PRELOAD_DELAY_MS);
      this.pendingTimers.add(timer);
    }
  }

  recoverRecalledVideos(
    msgRecord: any,
    preferredPeerId?: number,
    onUrlRecovered?: (msgRecord: any, elementId: string, filePath: string) => void,
  ): void {
    if (!Array.isArray(msgRecord?.elements)) return;
    const msgId = String(msgRecord?.msgId ?? '');

    hydrateVideoElementsForRuntime(msgRecord, this.imagesDir);

    for (let idx = 0; idx < msgRecord.elements.length; idx++) {
      const el = msgRecord.elements[idx];
      const video = el?.videoElement;
      if (!video) continue;

      if (this.saveImagesToDataDir) {
        const thumb = resolveVideoThumbPath(video, { imagesDir: this.imagesDir, msgId, idx });
        if (thumb) {
          backupVideoThumbToDir(this.imagesDir, msgId, idx, video, thumb);
        }
      }

      // If video wasn't cached yet, attempt one best-effort native download while server token may still exist
      const filePath = typeof video.filePath === 'string' ? video.filePath : '';
      const fileSize = Number(video.fileSize ?? 0);
      const withinLimit = this.maxSizeBytes === 0 || !Number.isFinite(fileSize) || fileSize <= this.maxSizeBytes;
      if (this.mode === 'url' && filePath && !isValidVideoFile(filePath) && el?.elementId) {
        void this.probeRecalledPlayUrl(msgRecord, el, video, onUrlRecovered);
      }
      if (filePath && !isValidVideoFile(filePath) && withinLimit && el?.elementId) {
        triggerDownloadRichMedia(
          msgRecord,
          el,
          RICH_MEDIA_DOWNLOAD_TYPE.ORIGINAL,
          RICH_MEDIA_THUMB_SIZE.DEFAULT,
          preferredPeerId,
          0,
        );
      }
    }
  }

  private rememberKey(key: string): void {
    this.queuedKeys.add(key);
    if (this.queuedKeys.size > 1000) {
      const first = this.queuedKeys.values().next().value;
      if (first) this.queuedKeys.delete(first);
    }
  }

  private pumpQueue(): void {
    while (this.activeCount < MAX_VIDEO_CONCURRENT && this.queue.length > 0) {
      const task = this.queue.shift();
      if (!task) break;
      if (isValidVideoFile(task.filePath)) continue;

      this.activeCount++;
      const started = triggerDownloadRichMedia(
        task.msgRecord,
        task.el,
        RICH_MEDIA_DOWNLOAD_TYPE.ORIGINAL,
        RICH_MEDIA_THUMB_SIZE.DEFAULT,
        task.preferredPeerId,
        0,
      );

      if (!started) {
        this.activeCount--;
        continue;
      }

      this.log.debug(`[VideoPreload] 已派发 msgId=${task.msgRecord.msgId} 大小=${task.fileSize}B`);
      void waitForNativeDownload({
        msgId: String(task.msgRecord.msgId),
        elementId: String(task.el.elementId),
        watchPaths: [task.filePath],
        isValidFile: isValidVideoFile,
        timeoutMs: 20_000,
      })
        .then(res => {
          if (res.ok) {
            this.log.debug(`[VideoPreload] 已完成 msgId=${task.msgRecord.msgId} -> ${res.filePath}`);
          }
        })
        .catch(() => {})
        .finally(() => {
          this.activeCount--;
          this.pumpQueue();
        });
    }
  }
}
