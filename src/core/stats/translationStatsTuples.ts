/**
 * @file src/core/stats/translationStatsTuples.ts
 * 文件职责：定义翻译统计 v2 的 15 元汇总元组与 9 元线路元组结构、稀疏错误计数表以及原地折叠、克隆与合并操作。
 * 主要内容：导出 STATS_TUPLE 与 ROUTE_TUPLE 索引常量、小时/日汇总落盘接口、延迟样本判定、原地折叠与合并函数，供编解码器与聚合层共享。
 * 模块边界：仅包含纯内存元组结构与数值累加运算，不执行输入白名单校验、旧版迁移转换、IndexedDB 访问或快照组装。
 */

import {
    TRANSLATION_STATS_ERROR_KINDS,
    type StoredTranslationRequestEvent,
    type TranslationRouteAttempt,
} from './translationStatsTypes';

/** 15 元翻译汇总元组索引常量，避免在热路径为每条汇总重复写入 40 个字符串键。 */
export const STATS_TUPLE = {
    REQ: 0,
    OK: 1,
    ERR: 2,
    TIMEOUT: 3,
    CANCEL: 4,
    SRC_CACHE: 5,
    SRC_PARTIAL: 6,
    SRC_SHARED: 7,
    SEG: 8,
    CACHED_SEG: 9,
    SHARED_SEG: 10,
    SRC_CHARS: 11,
    LAT_COUNT: 12,
    LAT_MS: 13,
    LAT_MAX_MS: 14,
} as const;
export const STATS_TUPLE_LENGTH = 15 as const;

/** 9 元免费翻译线路汇总元组索引常量。 */
export const ROUTE_TUPLE = {
    ATTEMPTS: 0,
    OK: 1,
    ERR: 2,
    TIMEOUT: 3,
    CANCEL: 4,
    CHARS: 5,
    LAT_COUNT: 6,
    LAT_MS: 7,
    LAT_MAX_MS: 8,
} as const;
export const ROUTE_TUPLE_LENGTH = 9 as const;

export type PackedTranslationStatsTuple = [
    number, number, number, number, number,
    number, number, number, number, number,
    number, number, number, number, number,
];

export type PackedTranslationRouteTuple = [
    number, number, number, number, number,
    number, number, number, number,
];

/** 稀疏错误计数表：键为 TRANSLATION_STATS_ERROR_KINDS 下标字符串，0 错误桶直接省略。 */
export type SparseErrorKindMap = Record<string, number>;

export interface PackedTranslationStatsHourlyRollup {
    h: number;
    s: string;
    m: string;
    v: PackedTranslationStatsTuple;
    e?: SparseErrorKindMap;
}

export interface PackedTranslationStatsDailyRollup {
    d: number;
    s: string;
    m: string;
    v: PackedTranslationStatsTuple;
    e?: SparseErrorKindMap;
}

export interface PackedTranslationRouteHourlyRollup {
    h: number;
    s: string;
    r: string;
    v: PackedTranslationRouteTuple;
}

export interface PackedTranslationRouteDailyRollup {
    d: number;
    s: string;
    r: string;
    v: PackedTranslationRouteTuple;
}

/** 创建全零的 15 元翻译汇总元组。 */
export function createEmptyStatsTuple(): PackedTranslationStatsTuple {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
}

/** 创建全零的 9 元免费线路汇总元组。 */
export function createEmptyRouteTuple(): PackedTranslationRouteTuple {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0];
}

/** 防御性克隆 15 元翻译汇总元组，将非法或负值归零。 */
export function cloneStatsTuple(source?: readonly number[]): PackedTranslationStatsTuple {
    const next = createEmptyStatsTuple();
    if (source) {
        for (let index = 0; index < STATS_TUPLE_LENGTH; index += 1) {
            const value = source[index];
            next[index] = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
        }
    }
    return next;
}

/** 防御性克隆 9 元免费线路汇总元组，将非法或负值归零。 */
export function cloneRouteTuple(source?: readonly number[]): PackedTranslationRouteTuple {
    const next = createEmptyRouteTuple();
    if (source) {
        for (let index = 0; index < ROUTE_TUPLE_LENGTH; index += 1) {
            const value = source[index];
            next[index] = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
        }
    }
    return next;
}

/** 判断请求事件是否应纳入上游翻译延迟统计（仅成功且实际请求网络的样本）。 */
export function isTranslationLatencySample(
    event: Pick<StoredTranslationRequestEvent, 'outcome' | 'source'>,
): boolean {
    return event.outcome === 'success' && (event.source === 'network' || event.source === 'partial');
}

/** 原地把单条请求事件折叠进 15 元元组与稀疏错误表，避免事务内反复对象克隆。 */
export function foldTranslationEventIntoTuple(
    tuple: PackedTranslationStatsTuple,
    errors: SparseErrorKindMap,
    event: StoredTranslationRequestEvent,
): void {
    // 步骤 1：累计请求总数及结果状态计数。
    tuple[STATS_TUPLE.REQ] += 1;
    if (event.outcome === 'success') tuple[STATS_TUPLE.OK] += 1;
    else if (event.outcome === 'error') tuple[STATS_TUPLE.ERR] += 1;
    else if (event.outcome === 'timeout') tuple[STATS_TUPLE.TIMEOUT] += 1;
    else tuple[STATS_TUPLE.CANCEL] += 1;

    // 步骤 2：累计请求来源、段落数、缓存复用段数与字符数。
    if (event.source === 'cache') tuple[STATS_TUPLE.SRC_CACHE] += 1;
    else if (event.source === 'partial') tuple[STATS_TUPLE.SRC_PARTIAL] += 1;
    else if (event.source === 'shared') {
        tuple[STATS_TUPLE.SRC_SHARED] += 1;
        tuple[STATS_TUPLE.SHARED_SEG] += event.segmentCount;
    }

    tuple[STATS_TUPLE.SEG] += event.segmentCount;
    tuple[STATS_TUPLE.CACHED_SEG] += event.cachedSegments;
    tuple[STATS_TUPLE.SRC_CHARS] += event.sourceChars;

    // 步骤 3：记录稀疏错误分类计数并按需更新网络延迟统计。
    if (event.errorKind) {
        const errorIndex = TRANSLATION_STATS_ERROR_KINDS.indexOf(event.errorKind);
        if (errorIndex >= 0) {
            const key = String(errorIndex);
            errors[key] = (errors[key] ?? 0) + 1;
        }
    }

    if (isTranslationLatencySample(event)) {
        tuple[STATS_TUPLE.LAT_COUNT] += 1;
        tuple[STATS_TUPLE.LAT_MS] += event.durationMs;
        if (event.durationMs > tuple[STATS_TUPLE.LAT_MAX_MS]) {
            tuple[STATS_TUPLE.LAT_MAX_MS] = event.durationMs;
        }
    }
}

/** 原地合并两个 15 元翻译统计元组（第 14 项取最大值）。 */
export function mergeTranslationTuples(
    target: PackedTranslationStatsTuple,
    source: readonly number[],
): void {
    for (let index = 0; index < STATS_TUPLE.LAT_MAX_MS; index += 1) {
        target[index] += source[index] ?? 0;
    }
    const sourceMax = source[STATS_TUPLE.LAT_MAX_MS] ?? 0;
    if (sourceMax > target[STATS_TUPLE.LAT_MAX_MS]) target[STATS_TUPLE.LAT_MAX_MS] = sourceMax;
}

/** 原地合并稀疏错误计数表。 */
export function mergeSparseErrorMaps(target: SparseErrorKindMap, source?: SparseErrorKindMap): void {
    if (!source) return;
    for (const [key, value] of Object.entries(source)) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
            target[key] = (target[key] ?? 0) + value;
        }
    }
}

/** 仅当存在非零错误项时返回错误表，否则返回 undefined 以便落盘省略该属性。 */
export function finalizeSparseErrorMap(errors: SparseErrorKindMap): SparseErrorKindMap | undefined {
    return Object.keys(errors).length > 0 ? errors : undefined;
}

/** 原地把单条免费链尝试折叠进 9 元线路元组。 */
export function foldRouteAttemptIntoTuple(
    tuple: PackedTranslationRouteTuple,
    attempt: TranslationRouteAttempt,
): void {
    // 步骤 1：递增总尝试次数并按结果更新成功延迟或失败分类计数。
    tuple[ROUTE_TUPLE.ATTEMPTS] += 1;
    if (attempt.outcome === 'success') {
        tuple[ROUTE_TUPLE.OK] += 1;
        tuple[ROUTE_TUPLE.LAT_COUNT] += 1;
        tuple[ROUTE_TUPLE.LAT_MS] += attempt.durationMs;
        if (attempt.durationMs > tuple[ROUTE_TUPLE.LAT_MAX_MS]) {
            tuple[ROUTE_TUPLE.LAT_MAX_MS] = attempt.durationMs;
        }
    } else if (attempt.outcome === 'error') {
        tuple[ROUTE_TUPLE.ERR] += 1;
    } else if (attempt.outcome === 'timeout') {
        tuple[ROUTE_TUPLE.TIMEOUT] += 1;
    } else {
        tuple[ROUTE_TUPLE.CANCEL] += 1;
    }
    // 步骤 2：累加处理字符数。
    tuple[ROUTE_TUPLE.CHARS] += attempt.chars;
}

/** 原地合并两个 9 元线路统计元组。 */
export function mergeRouteTuples(
    target: PackedTranslationRouteTuple,
    source: readonly number[],
): void {
    for (let index = 0; index < ROUTE_TUPLE.LAT_MAX_MS; index += 1) {
        target[index] += source[index] ?? 0;
    }
    const sourceMax = source[ROUTE_TUPLE.LAT_MAX_MS] ?? 0;
    if (sourceMax > target[ROUTE_TUPLE.LAT_MAX_MS]) target[ROUTE_TUPLE.LAT_MAX_MS] = sourceMax;
}
