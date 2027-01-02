/**
 * @file src/core/tts/audioCache.ts
 * 文件职责：为已合成的 TTS 音频提供有界内存 LRU + 字节预算 + TTL 缓存，并合并相同参数的并发合成请求。
 * 主要内容：定义缓存键构造、条目元数据与统计契约，实现 TtsAudioCache（命中续期、超额淘汰、过大跳过及多等待者取消安全复用）。
 * 模块边界：本文件属于 core 纯领域层，不访问 IndexedDB/CacheStorage/网络，也不持有全局实例；由后台 TTS 合成服务组装与管理。
 */

import {createAbortError as createNamedAbortError} from '@/src/shared/function/abort';
import type {SpeechCue} from './speechProgress';
import type {TtsSourceId} from './backoff';

export interface TtsCachedAudioPayload {
    readonly audio: ArrayBuffer;
    readonly contentType: string;
    readonly voice: string;
    readonly source?: TtsSourceId;
    readonly fallbackFrom?: TtsSourceId;
    readonly timings?: SpeechCue[];
}

export interface TtsAudioCacheKeyInput {
    readonly mode: string;
    readonly sourceScope: string;
    readonly language: string;
    readonly voiceKey: string;
    readonly rate: number;
    readonly text: string;
}

export interface TtsPersistentAudioStore {
    get(key: string): Promise<TtsCachedAudioPayload | undefined>;
    set(key: string, payload: TtsCachedAudioPayload, ttlMs: number): Promise<void>;
    delete(key: string): Promise<void>;
    clear(): Promise<void>;
}

export interface TtsAudioCacheOptions {
    readonly maxEntries?: number;
    readonly maxBytes?: number;
    readonly maxEntryBytes?: number;
    readonly ttlMs?: number;
    readonly now?: () => number;
    readonly persistentStore?: TtsPersistentAudioStore;
}

export interface TtsAudioCacheStats {
    readonly entries: number;
    readonly bytes: number;
    readonly hits: number;
    readonly misses: number;
    readonly coalesced: number;
}

interface StoredEntry {
    readonly payload: TtsCachedAudioPayload;
    readonly bytes: number;
    readonly expiresAt: number;
}

interface InFlightResult {
    readonly payload: TtsCachedAudioPayload;
    readonly cached: boolean;
}

interface InFlightTask {
    readonly promise: Promise<InFlightResult>;
    readonly controller: AbortController;
    waiters: number;
}

export const DEFAULT_TTS_AUDIO_CACHE_LIMITS = Object.freeze({
    maxEntries: 48,
    maxBytes: 12 * 1024 * 1024,
    maxEntryBytes: 2 * 1024 * 1024,
    ttlMs: 30 * 60 * 1000,
});

const createAbortError = (): Error => createNamedAbortError('语音合成已取消');

/** 构造包含模式、来源范围、语言、音色偏好、语速与规范文本的确定性缓存键。 */
export function buildTtsAudioCacheKey(input: TtsAudioCacheKeyInput): string {
    const rateBucket = Math.round(input.rate * 100);
    const normalizedText = input.text.trim();
    const normalizedLang = input.language.trim().replace(/_/gu, '-').toLowerCase();
    return `${input.mode}|${input.sourceScope}|${normalizedLang}|${input.voiceKey}|r${rateBucket}|${normalizedText}`;
}

/** 包装底层 Promise 使其支持提前响应 AbortSignal 并统一触发取消释放回调。 */
function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined, onCancel: () => void): Promise<T> {
    if (!signal) return promise;
    // 步骤 1：绑定一次性 abort 监听与单次结算守卫。
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (action: () => void) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', handleAbort);
            action();
        };
        const handleAbort = () => finish(() => {
            onCancel();
            reject(createAbortError());
        });
        signal.addEventListener('abort', handleAbort, {once: true});
        // 步骤 2：透传原 Promise 的成功或失败并确保移除 abort 监听。
        void promise.then(
            (value) => finish(() => resolve(value)),
            (error) => finish(() => reject(error)),
        );
    });
}

/**
 * 有界内存音频缓存与并发去重器：
 * - 重复点击朗读同一词句时 0ms 直接命中返回
 * - 超出条数或字节上限时先清过期项，再按 LRU 淘汰最久未用条目
 * - 相同键的并发请求共享一次在途合成；单个等待者取消不影响其他等待者，最后一个取消时才中止底层请求
 */
export class TtsAudioCache {
    private readonly maxEntries: number;
    private readonly maxBytes: number;
    private readonly maxEntryBytes: number;
    private readonly ttlMs: number;
    private readonly now: () => number;
    private readonly persistentStore?: TtsPersistentAudioStore;
    private readonly entries = new Map<string, StoredEntry>();
    private readonly inFlight = new Map<string, InFlightTask>();
    private totalBytes = 0;
    private hits = 0;
    private misses = 0;
    private coalesced = 0;

    /** 初始化有界音频缓存容量上限、TTL、时钟及可选持久化存储。 */
    constructor(options: TtsAudioCacheOptions = {}) {
        this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_TTS_AUDIO_CACHE_LIMITS.maxEntries);
        this.maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_TTS_AUDIO_CACHE_LIMITS.maxBytes);
        this.maxEntryBytes = Math.max(1, Math.min(this.maxBytes, options.maxEntryBytes ?? DEFAULT_TTS_AUDIO_CACHE_LIMITS.maxEntryBytes));
        this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_TTS_AUDIO_CACHE_LIMITS.ttlMs);
        this.now = options.now ?? (() => Date.now());
        this.persistentStore = options.persistentStore;
    }

    /** 删除指定缓存键并同步扣减累计字节占用。 */
    private deleteEntry(key: string): void {
        const existing = this.entries.get(key);
        if (!existing) return;
        this.entries.delete(key);
        this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    }

    /** 清理当前时刻已超过 TTL 的全部内存缓存条目。 */
    private pruneExpired(current: number): void {
        for (const [key, entry] of this.entries) {
            if (current >= entry.expiresAt) this.deleteEntry(key);
        }
    }

    /** 读取未过期的缓存音频并在命中时刷新 LRU 顺序。 */
    get(key: string): TtsCachedAudioPayload | undefined {
        // 步骤 1：查表并在未命中时累加 misses。
        const entry = this.entries.get(key);
        if (!entry) {
            this.misses += 1;
            return undefined;
        }
        // 步骤 2：校验 TTL，过期则移除；否则移至 Map 尾部续期 LRU。
        const current = this.now();
        if (current >= entry.expiresAt) {
            this.deleteEntry(key);
            this.misses += 1;
            return undefined;
        }
        this.entries.delete(key);
        this.entries.set(key, entry);
        this.hits += 1;
        return entry.payload;
    }

    /** 写入音频载荷到内存 LRU 缓存，超上限时先清过期再按最久未用淘汰。 */
    set(key: string, payload: TtsCachedAudioPayload): boolean {
        // 步骤 1：拦截空载荷或超出单条上限的音频。
        const bytes = payload.audio.byteLength;
        if (bytes <= 0 || bytes > this.maxEntryBytes) return false;
        // 步骤 2：移除旧键与过期项后按条数和总字节预算淘汰 LRU 头部。
        const current = this.now();
        this.deleteEntry(key);
        this.pruneExpired(current);
        while (this.entries.size > 0 && (this.entries.size >= this.maxEntries || this.totalBytes + bytes > this.maxBytes)) {
            this.deleteEntry(this.entries.keys().next().value!);
        }
        // 步骤 3：插入新条目并更新总字节计数。
        this.entries.set(key, {
            payload,
            bytes,
            expiresAt: current + this.ttlMs,
        });
        this.totalBytes += bytes;
        return true;
    }

    /** 优先命中缓存，其次复用在途任务，最后执行 producer 并在成功后入缓存。 */
    async getOrSynthesize(
        key: string,
        producer: (signal: AbortSignal) => Promise<TtsCachedAudioPayload>,
        signal?: AbortSignal,
    ): Promise<{payload: TtsCachedAudioPayload; cached: boolean}> {
        // 步骤 1：先检查调用方取消信号与内存缓存。
        if (signal?.aborted) throw createAbortError();
        const cached = this.get(key);
        if (cached) return {payload: cached, cached: true};

        // 步骤 2：复用相同键的在途任务，否则创建带独立 AbortController 的合成任务。
        let task = this.inFlight.get(key);
        if (task) {
            this.coalesced += 1;
        } else {
            const controller = new AbortController();
            const runProducer = (): Promise<TtsCachedAudioPayload> => {
                try {
                    return Promise.resolve(producer(controller.signal));
                } catch (error) {
                    return Promise.reject(error);
                }
            };
            const synthesizeAndStore = (): Promise<InFlightResult> =>
                runProducer().then((result) => {
                    // clear() 或取消后不写回旧结果；降级回退音频不污染主缓存键。
                    if (this.inFlight.get(key) === created && !controller.signal.aborted && !result.fallbackFrom) {
                        if (this.set(key, result) && this.persistentStore) {
                            void Promise.resolve(this.persistentStore.set(key, result, this.ttlMs)).catch(() => undefined);
                        }
                    }
                    return {payload: result, cached: false};
                });
            const persistentStore = this.persistentStore;
            const runWithPersistentLookup = (): Promise<InFlightResult> => {
                if (!persistentStore) return synthesizeAndStore();
                return Promise.resolve()
                    .then(() => persistentStore.get(key))
                    .catch(() => undefined)
                    .then((persisted) => {
                        if (persisted && this.inFlight.get(key) === created && !controller.signal.aborted) {
                            this.set(key, persisted);
                            this.hits += 1;
                            return {payload: persisted, cached: true};
                        }
                        if (controller.signal.aborted) throw createAbortError();
                        return synthesizeAndStore();
                    });
            };
            const created: InFlightTask = {
                controller,
                waiters: 0,
                promise: runWithPersistentLookup().finally(() => {
                    if (this.inFlight.get(key) === created) this.inFlight.delete(key);
                }),
            };
            // 防止全部等待者提前取消时产生 unhandled rejection。
            void created.promise.catch(() => undefined);
            this.inFlight.set(key, created);
            task = created;
        }

        // 步骤 3：登记等待者并在取消归零时立即摘除在途索引并中止底层合成，防止新请求误合并到已中止任务。
        const currentTask = task;
        currentTask.waiters += 1;
        let released = false;
        const releaseWaiter = (cancelled: boolean) => {
            if (released) return;
            released = true;
            currentTask.waiters = Math.max(0, currentTask.waiters - 1);
            if (cancelled && currentTask.waiters === 0) {
                if (this.inFlight.get(key) === currentTask) this.inFlight.delete(key);
                currentTask.controller.abort();
            }
        };

        try {
            const result = await awaitWithSignal(currentTask.promise, signal, () => releaseWaiter(true));
            releaseWaiter(false);
            return result;
        } catch (error) {
            releaseWaiter(false);
            throw error;
        }
    }

    /** 清空内存缓存、中止全部在途任务并异步清理持久化音频仓。 */
    clear(): void {
        this.entries.clear();
        this.totalBytes = 0;
        for (const task of this.inFlight.values()) task.controller.abort();
        this.inFlight.clear();
        if (this.persistentStore) {
            void Promise.resolve(this.persistentStore.clear()).catch(() => undefined);
        }
    }

    /** 清理过期项后返回当前缓存条目数、字节占用与命中统计快照。 */
    stats(): TtsAudioCacheStats {
        this.pruneExpired(this.now());
        return {
            entries: this.entries.size,
            bytes: this.totalBytes,
            hits: this.hits,
            misses: this.misses,
            coalesced: this.coalesced,
        };
    }
}
