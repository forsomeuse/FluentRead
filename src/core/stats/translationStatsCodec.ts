/**
 * @file src/core/stats/translationStatsCodec.ts
 * 文件职责：实现翻译统计 v2 精简请求记录的白名单清洗、短键压缩解包与旧版 v1/v2 IndexedDB 记录的无损升级转换，并统一导出元组操作。
 * 主要内容：重新导出 translationStatsTuples 中的全部元组常量与原地折叠函数；提供 CompactTranslationRequestRecord 契约、事件与线路尝试归一化、短键编解码以及 Dexie 迁移转换函数。
 * 模块边界：本文件只处理纯内存数据结构与编解码，不访问 IndexedDB、浏览器 runtime、配置或 UI 组件。
 */

import {
    assertFiniteNonNegative,
    assertMember,
    assertSafeCount,
    createStatsEventId,
    isPlainRecord,
    normalizeIdentifier,
    STATS_MAX_TIMESTAMP,
} from './sanitize';
import {
    createEmptyRouteTuple,
    createEmptyStatsTuple,
    ROUTE_TUPLE,
    STATS_TUPLE,
    type PackedTranslationRouteTuple,
    type PackedTranslationStatsTuple,
    type SparseErrorKindMap,
} from './translationStatsTuples';
import {
    TRANSLATION_REQUEST_MODES,
    TRANSLATION_REQUEST_OUTCOMES,
    TRANSLATION_REQUEST_SOURCES,
    TRANSLATION_STATS_ERROR_KINDS,
    TRANSLATION_STATS_LEGACY_SCHEMA_VERSION,
    TRANSLATION_STATS_MAX_REQUEST_ROUTES,
    TRANSLATION_STATS_MAX_ROUTE_ATTEMPTS,
    TRANSLATION_STATS_SCHEMA_VERSION,
    type StoredTranslationRequestEvent,
    type TranslationRequestMode,
    type TranslationRequestOutcome,
    type TranslationRequestSource,
    type TranslationRequestStatsEvent,
    type TranslationRouteAttempt,
    type TranslationStatsErrorKind,
} from './translationStatsTypes';

export {
    cloneRouteTuple,
    cloneStatsTuple,
    createEmptyRouteTuple,
    createEmptyStatsTuple,
    finalizeSparseErrorMap,
    foldRouteAttemptIntoTuple,
    foldTranslationEventIntoTuple,
    isTranslationLatencySample,
    mergeRouteTuples,
    mergeSparseErrorMaps,
    mergeTranslationTuples,
    ROUTE_TUPLE,
    ROUTE_TUPLE_LENGTH,
    STATS_TUPLE,
    STATS_TUPLE_LENGTH,
    type PackedTranslationRouteDailyRollup,
    type PackedTranslationRouteHourlyRollup,
    type PackedTranslationRouteTuple,
    type PackedTranslationStatsDailyRollup,
    type PackedTranslationStatsHourlyRollup,
    type PackedTranslationStatsTuple,
    type SparseErrorKindMap,
} from './translationStatsTuples';

/** 落盘在 IndexedDB requests 表的短键记录，仅建 &id 与 [t+id] 两个索引。 */
export interface CompactTranslationRequestRecord {
    id: string;
    t: number;
    d: number;
    s: string;
    m?: string;
    md: number;
    sg: number;
    ch: number;
    cs?: number;
    sr: number;
    o: number;
    ek?: number;
    sc?: number;
    rt?: string[];
}

/** 清洗并去重排序单次请求的内部线路标识列表，限制最大保留条数。 */
function normalizeRoutes(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const routes = value
        .filter((route): route is string => typeof route === 'string')
        .map((route) => normalizeIdentifier(route, '翻译统计事件 route', true))
        .filter(Boolean);
    return [...new Set(routes)].sort().slice(0, TRANSLATION_STATS_MAX_REQUEST_ROUTES);
}

/** 按白名单归一化单条翻译请求事件，调用方附带的原文、译文或未知字段不会进入存储。 */
export function normalizeTranslationRequestEvent(event: TranslationRequestStatsEvent): StoredTranslationRequestEvent {
    // 步骤 1：校验对象形状与受支持的事件版本号。
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
        throw new TypeError('翻译统计事件必须是对象');
    }
    if (
        event.schemaVersion !== undefined
        && event.schemaVersion !== TRANSLATION_STATS_LEGACY_SCHEMA_VERSION
        && event.schemaVersion !== TRANSLATION_STATS_SCHEMA_VERSION
    ) {
        throw new TypeError('翻译统计事件版本不受支持');
    }
    // 步骤 2：校验结果枚举、段落计数关系及失败场景下的错误类别与 HTTP 状态码。
    const outcome = assertMember(event.outcome, TRANSLATION_REQUEST_OUTCOMES, '翻译统计事件 outcome');
    const segmentCount = assertSafeCount(event.segmentCount, '翻译统计事件 segmentCount');
    const cachedSegments = assertSafeCount(event.cachedSegments, '翻译统计事件 cachedSegments');
    if (cachedSegments > segmentCount) {
        throw new TypeError('翻译统计事件缓存段落不能超过请求段落');
    }
    const failed = outcome === 'error' || outcome === 'timeout';
    const errorKind = failed
        ? (TRANSLATION_STATS_ERROR_KINDS.find((kind) => kind === event.errorKind) ?? 'unknown')
        : undefined;
    const statusCode = failed && Number.isInteger(event.statusCode) && event.statusCode! >= 100 && event.statusCode! <= 599
        ? event.statusCode
        : undefined;

    // 步骤 3：组装仅包含白名单字段的标准请求事件对象。
    return {
        id: event.id === undefined
            ? createStatsEventId('request')
            : normalizeIdentifier(event.id, '翻译统计事件 id', false),
        startedAt: assertFiniteNonNegative(event.startedAt, '翻译统计事件 startedAt', STATS_MAX_TIMESTAMP),
        durationMs: assertFiniteNonNegative(event.durationMs, '翻译统计事件 durationMs'),
        serviceId: normalizeIdentifier(event.serviceId, '翻译统计事件 serviceId', false),
        model: event.model === undefined ? '' : normalizeIdentifier(event.model, '翻译统计事件 model', true),
        mode: assertMember(event.mode, TRANSLATION_REQUEST_MODES, '翻译统计事件 mode'),
        segmentCount,
        sourceChars: assertSafeCount(event.sourceChars, '翻译统计事件 sourceChars'),
        source: assertMember(event.source, TRANSLATION_REQUEST_SOURCES, '翻译统计事件 source'),
        cachedSegments,
        outcome,
        ...(errorKind ? {errorKind} : {}),
        ...(statusCode !== undefined ? {statusCode} : {}),
        routes: normalizeRoutes(event.routes),
    };
}

/** 清洗免费链线路尝试列表；非法项静默跳过，避免影响主请求统计。 */
export function normalizeTranslationRouteAttempts(value: unknown): TranslationRouteAttempt[] {
    // 步骤 1：确认输入为数组并按上限截取候选尝试。
    if (!Array.isArray(value)) return [];
    const attempts: TranslationRouteAttempt[] = [];
    // 步骤 2：逐条校验线路名、结果枚举、耗时与字符数，仅保留完整合法记录。
    for (const candidate of value.slice(0, TRANSLATION_STATS_MAX_ROUTE_ATTEMPTS)) {
        if (!candidate || typeof candidate !== 'object') continue;
        const attempt = candidate as Partial<TranslationRouteAttempt>;
        const route = typeof attempt.route === 'string'
            ? normalizeIdentifier(attempt.route, '翻译统计事件 route', true)
            : '';
        const outcome = TRANSLATION_REQUEST_OUTCOMES.find((item) => item === attempt.outcome);
        const durationMs = typeof attempt.durationMs === 'number' && Number.isFinite(attempt.durationMs) && attempt.durationMs >= 0
            ? attempt.durationMs
            : -1;
        const chars = typeof attempt.chars === 'number' && Number.isSafeInteger(attempt.chars) && attempt.chars >= 0
            ? attempt.chars
            : -1;
        if (route && outcome && durationMs >= 0 && chars >= 0) {
            attempts.push({route, outcome, durationMs, chars});
        }
    }
    return attempts;
}

/** 把标准化请求事件压缩为短键存储记录。 */
export function packTranslationRequestRecord(event: StoredTranslationRequestEvent): CompactTranslationRequestRecord {
    // 步骤 1：映射可选错误类别为枚举下标。
    const errorIndex = event.errorKind ? TRANSLATION_STATS_ERROR_KINDS.indexOf(event.errorKind) : -1;
    // 步骤 2：输出省略零值/空集合的短键落盘对象。
    return {
        id: event.id,
        t: event.startedAt,
        d: event.durationMs,
        s: event.serviceId,
        ...(event.model ? {m: event.model} : {}),
        md: TRANSLATION_REQUEST_MODES.indexOf(event.mode),
        sg: event.segmentCount,
        ch: event.sourceChars,
        ...(event.cachedSegments > 0 ? {cs: event.cachedSegments} : {}),
        sr: TRANSLATION_REQUEST_SOURCES.indexOf(event.source),
        o: TRANSLATION_REQUEST_OUTCOMES.indexOf(event.outcome),
        ...(errorIndex >= 0 ? {ek: errorIndex} : {}),
        ...(event.statusCode !== undefined ? {sc: event.statusCode} : {}),
        ...(event.routes.length > 0 ? {rt: [...event.routes]} : {}),
    };
}

/** 把短键存储记录解包为设置页可直接展示的请求事件。 */
export function unpackTranslationRequestRecord(record: CompactTranslationRequestRecord): StoredTranslationRequestEvent {
    // 步骤 1：将枚举下标还原为安全默认值兜底的语义字符串。
    const mode: TranslationRequestMode = TRANSLATION_REQUEST_MODES[record.md] ?? 'single';
    const source: TranslationRequestSource = TRANSLATION_REQUEST_SOURCES[record.sr] ?? 'network';
    const outcome: TranslationRequestOutcome = TRANSLATION_REQUEST_OUTCOMES[record.o] ?? 'success';
    const errorKind: TranslationStatsErrorKind | undefined = record.ek !== undefined
        ? TRANSLATION_STATS_ERROR_KINDS[record.ek]
        : undefined;
    // 步骤 2：组装并浅拷贝路由数组后返回标准事件对象。
    return {
        id: record.id,
        startedAt: record.t,
        durationMs: record.d,
        serviceId: record.s,
        model: record.m ?? '',
        mode,
        segmentCount: record.sg,
        sourceChars: record.ch,
        source,
        cachedSegments: record.cs ?? 0,
        outcome,
        ...(errorKind ? {errorKind} : {}),
        ...(record.sc !== undefined ? {statusCode: record.sc} : {}),
        routes: record.rt ? [...record.rt] : [],
    };
}

function safePositiveNumber(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 把旧版 v1/v2 IndexedDB 小时汇总转换为新紧凑元组，非法脏记录返回 null 安全跳过。 */
export function convertLegacyTranslationRollup(value: unknown): {
    bucketStart: number;
    serviceId: string;
    model: string;
    tuple: PackedTranslationStatsTuple;
    errors: SparseErrorKindMap;
} | null {
    // 步骤 1：校验主键字段（时间桶起点与服务 ID）有效性。
    if (!isPlainRecord(value)) return null;
    if (typeof value.bucketStart !== 'number' || !Number.isFinite(value.bucketStart) || value.bucketStart < 0) return null;
    if (typeof value.serviceId !== 'string' || !value.serviceId.trim()) return null;
    const serviceId = value.serviceId.trim();
    const model = typeof value.model === 'string' ? value.model.trim() : '';
    const outcomes = isPlainRecord(value.outcomes) ? value.outcomes : {};
    const sources = isPlainRecord(value.sources) ? value.sources : {};
    const errorKinds = isPlainRecord(value.errorKinds) ? value.errorKinds : {};
    // 步骤 2：将旧版展开字段映射填充至 15 元紧凑元组。
    const tuple = createEmptyStatsTuple();
    tuple[STATS_TUPLE.REQ] = safePositiveNumber(value.requestCount);
    tuple[STATS_TUPLE.OK] = safePositiveNumber(outcomes.success);
    tuple[STATS_TUPLE.ERR] = safePositiveNumber(outcomes.error);
    tuple[STATS_TUPLE.TIMEOUT] = safePositiveNumber(outcomes.timeout);
    tuple[STATS_TUPLE.CANCEL] = safePositiveNumber(outcomes.cancelled);
    tuple[STATS_TUPLE.SRC_CACHE] = safePositiveNumber(sources.cache);
    tuple[STATS_TUPLE.SRC_PARTIAL] = safePositiveNumber(sources.partial);
    tuple[STATS_TUPLE.SRC_SHARED] = safePositiveNumber(sources.shared);
    tuple[STATS_TUPLE.SEG] = safePositiveNumber(value.segmentCount);
    tuple[STATS_TUPLE.CACHED_SEG] = safePositiveNumber(value.cachedSegments);
    tuple[STATS_TUPLE.SHARED_SEG] = safePositiveNumber(value.sharedSegments);
    tuple[STATS_TUPLE.SRC_CHARS] = safePositiveNumber(value.sourceChars);
    tuple[STATS_TUPLE.LAT_COUNT] = safePositiveNumber(value.latencyCount);
    tuple[STATS_TUPLE.LAT_MS] = safePositiveNumber(value.latencyDurationMs);
    tuple[STATS_TUPLE.LAT_MAX_MS] = safePositiveNumber(value.latencyMaxDurationMs);

    // 步骤 3：仅保留计数大于零的错误分类到稀疏错误表。
    const errors: SparseErrorKindMap = {};
    TRANSLATION_STATS_ERROR_KINDS.forEach((kind, index) => {
        const count = safePositiveNumber(errorKinds[kind]);
        if (count > 0) errors[String(index)] = count;
    });
    return {bucketStart: value.bucketStart, serviceId, model, tuple, errors};
}

/** 把旧版 v2 免费线路小时汇总转换为 9 元紧凑元组，非法记录返回 null。 */
export function convertLegacyRouteRollup(value: unknown): {
    bucketStart: number;
    serviceId: string;
    route: string;
    tuple: PackedTranslationRouteTuple;
} | null {
    // 步骤 1：校验主键字段（时间桶起点、服务 ID 与线路 ID）。
    if (!isPlainRecord(value)) return null;
    if (typeof value.bucketStart !== 'number' || !Number.isFinite(value.bucketStart) || value.bucketStart < 0) return null;
    if (typeof value.serviceId !== 'string' || !value.serviceId.trim()) return null;
    if (typeof value.route !== 'string' || !value.route.trim()) return null;
    // 步骤 2：将旧版计数与延迟字段映射至 9 元线路元组。
    const outcomes = isPlainRecord(value.outcomes) ? value.outcomes : {};
    const tuple = createEmptyRouteTuple();
    tuple[ROUTE_TUPLE.ATTEMPTS] = safePositiveNumber(value.attemptCount);
    tuple[ROUTE_TUPLE.OK] = safePositiveNumber(outcomes.success);
    tuple[ROUTE_TUPLE.ERR] = safePositiveNumber(outcomes.error);
    tuple[ROUTE_TUPLE.TIMEOUT] = safePositiveNumber(outcomes.timeout);
    tuple[ROUTE_TUPLE.CANCEL] = safePositiveNumber(outcomes.cancelled);
    tuple[ROUTE_TUPLE.CHARS] = safePositiveNumber(value.chars);
    tuple[ROUTE_TUPLE.LAT_COUNT] = safePositiveNumber(value.latencyCount);
    tuple[ROUTE_TUPLE.LAT_MS] = safePositiveNumber(value.latencyDurationMs);
    tuple[ROUTE_TUPLE.LAT_MAX_MS] = safePositiveNumber(value.latencyMaxDurationMs);
    return {
        bucketStart: value.bucketStart,
        serviceId: value.serviceId.trim(),
        route: value.route.trim(),
        tuple,
    };
}

/** 把旧版 v1/v2 请求明细转换为紧凑记录，坏数据返回 null 跳过而不中断数据库升级。 */
export function convertLegacyTranslationRequest(value: unknown): CompactTranslationRequestRecord | null {
    if (!isPlainRecord(value)) return null;
    try {
        return packTranslationRequestRecord(normalizeTranslationRequestEvent(value as unknown as TranslationRequestStatsEvent));
    } catch {
        return null;
    }
}
