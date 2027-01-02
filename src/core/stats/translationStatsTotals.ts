/**
 * @file src/core/stats/translationStatsTotals.ts
 * 文件职责：将紧凑翻译统计 15 元元组与免费线路 9 元元组转换为设置页可直接展示的汇总总量与线路排行项。
 * 主要内容：导出 tupleToTranslationStatsTotals、emptyTranslationStatsTotals 与 buildRouteItems，集中维护成功率、缓存复用率与延迟均值计算口径。
 * 模块边界：仅依赖同目录 sanitize 与 translationStatsCodec/Types，不执行时间轴构建或完整快照编排。
 */

import {STATS_LOCALE_COLLATOR} from './sanitize';
import {
    createEmptyRouteTuple,
    createEmptyStatsTuple,
    mergeRouteTuples,
    ROUTE_TUPLE,
    STATS_TUPLE,
    type PackedTranslationRouteDailyRollup,
    type PackedTranslationRouteHourlyRollup,
    type PackedTranslationRouteTuple,
    type SparseErrorKindMap,
} from './translationStatsCodec';
import {
    TRANSLATION_STATS_ERROR_KINDS,
    type TranslationRequestOutcome,
    type TranslationRequestSource,
    type TranslationRouteItem,
    type TranslationStatsErrorKind,
    type TranslationStatsTotals,
} from './translationStatsTypes';

export type AnyPackedRouteRollup =
    | PackedTranslationRouteHourlyRollup
    | PackedTranslationRouteDailyRollup;

/** 构造所有错误分类计数均为 0 的基础映射。 */
function zeroErrorKinds(): Record<TranslationStatsErrorKind, number> {
    return {
        authentication: 0,
        'rate-limit': 0,
        timeout: 0,
        network: 0,
        'bad-request': 0,
        provider: 0,
        response: 0,
        unknown: 0,
    };
}

/** 把紧凑 15 元元组与稀疏错误表转换为对外可读的 TranslationStatsTotals。 */
export function tupleToTranslationStatsTotals(
    tuple: readonly number[],
    errors?: SparseErrorKindMap,
): TranslationStatsTotals {
    // 步骤 1：解包请求计数、结果状态与来源分布并计算非缓存网络请求数。
    const requestCount = tuple[STATS_TUPLE.REQ] ?? 0;
    const completed = tuple[STATS_TUPLE.OK] ?? 0;
    const errorCount = tuple[STATS_TUPLE.ERR] ?? 0;
    const timeoutCount = tuple[STATS_TUPLE.TIMEOUT] ?? 0;
    const cancelled = tuple[STATS_TUPLE.CANCEL] ?? 0;
    const failed = errorCount + timeoutCount;
    const settled = completed + failed;

    const srcCache = tuple[STATS_TUPLE.SRC_CACHE] ?? 0;
    const srcPartial = tuple[STATS_TUPLE.SRC_PARTIAL] ?? 0;
    const srcShared = tuple[STATS_TUPLE.SRC_SHARED] ?? 0;
    const srcNetwork = Math.max(0, requestCount - srcCache - srcPartial - srcShared);

    // 步骤 2：解包段落复用量、字符总量与网络延迟采样指标。
    const segmentCount = tuple[STATS_TUPLE.SEG] ?? 0;
    const cachedSegments = tuple[STATS_TUPLE.CACHED_SEG] ?? 0;
    const sharedSegments = tuple[STATS_TUPLE.SHARED_SEG] ?? 0;
    const reuseCount = cachedSegments + sharedSegments;
    const sourceChars = tuple[STATS_TUPLE.SRC_CHARS] ?? 0;

    const latencyCount = tuple[STATS_TUPLE.LAT_COUNT] ?? 0;
    const latencyMs = tuple[STATS_TUPLE.LAT_MS] ?? 0;
    const maxDurationMs = latencyCount > 0 ? tuple[STATS_TUPLE.LAT_MAX_MS]! : null;

    // 步骤 3：将稀疏错误下标表还原为完整错误分类对象。
    const errorKinds = zeroErrorKinds();
    if (errors) {
        for (const [key, count] of Object.entries(errors)) {
            const kind = TRANSLATION_STATS_ERROR_KINDS[Number(key)];
            if (kind && count > 0) errorKinds[kind] += count;
        }
    }

    const outcomes: Record<TranslationRequestOutcome, number> = {
        success: completed,
        error: errorCount,
        timeout: timeoutCount,
        cancelled,
    };
    const sources: Record<TranslationRequestSource, number> = {
        network: srcNetwork,
        cache: srcCache,
        partial: srcPartial,
        shared: srcShared,
    };

    // 步骤 4：计算成功率、平均字数、复用率与平均延迟并返回汇总对象。
    return {
        requestCount,
        completed,
        failed,
        cancelled,
        successRate: settled > 0 ? completed / settled : null,
        sourceChars,
        averageSourceChars: requestCount > 0 ? sourceChars / requestCount : null,
        segmentCount,
        cacheHits: srcCache + srcPartial,
        sharedHits: srcShared,
        cachedSegments,
        sharedSegments,
        reuseCount,
        reuseRate: segmentCount > 0 ? Math.min(1, reuseCount / segmentCount) : null,
        latencyCount,
        averageDurationMs: latencyCount > 0 ? latencyMs / latencyCount : null,
        maxDurationMs,
        outcomes,
        sources,
        errorKinds,
    };
}

/** 构造所有计数归零的空翻译汇总对象。 */
export function emptyTranslationStatsTotals(): TranslationStatsTotals {
    return tupleToTranslationStatsTotals(createEmptyStatsTuple());
}

/** 聚合时间窗内有效的免费翻译线路元组并按尝试次数降序输出排行项。 */
export function buildRouteItems(
    routeRollups: readonly AnyPackedRouteRollup[],
    validBucketKeys: ReadonlySet<number>,
    serviceId?: string,
): TranslationRouteItem[] {
    // 步骤 1：过滤服务与时间桶，按 `serviceId + route` 分组合并 9 元线路元组。
    const groups = new Map<string, {serviceId: string; route: string; tuple: PackedTranslationRouteTuple}>();
    let totalAttempts = 0;
    for (let i = 0; i < routeRollups.length; i += 1) {
        const rollup = routeRollups[i]!;
        if (serviceId && rollup.s !== serviceId) continue;
        const bucketKey = 'h' in rollup ? rollup.h : rollup.d;
        if (!validBucketKeys.has(bucketKey)) continue;
        const key = `${rollup.s}\u0000${rollup.r}`;
        let group = groups.get(key);
        if (!group) {
            group = {serviceId: rollup.s, route: rollup.r, tuple: createEmptyRouteTuple()};
            groups.set(key, group);
        }
        mergeRouteTuples(group.tuple, rollup.v);
        totalAttempts += rollup.v[ROUTE_TUPLE.ATTEMPTS];
    }

    // 步骤 2：计算每条线路的成功率、平均字符、延迟与占比并稳定排序。
    const items: TranslationRouteItem[] = [];
    for (const {serviceId: sid, route, tuple} of groups.values()) {
        const attemptCount = tuple[ROUTE_TUPLE.ATTEMPTS];
        const completed = tuple[ROUTE_TUPLE.OK];
        const failed = tuple[ROUTE_TUPLE.ERR] + tuple[ROUTE_TUPLE.TIMEOUT];
        const cancelled = tuple[ROUTE_TUPLE.CANCEL];
        const settled = completed + failed;
        const latencyCount = tuple[ROUTE_TUPLE.LAT_COUNT];
        items.push({
            serviceId: sid,
            route,
            attemptCount,
            completed,
            failed,
            cancelled,
            successRate: settled > 0 ? completed / settled : null,
            chars: tuple[ROUTE_TUPLE.CHARS],
            averageChars: attemptCount > 0 ? tuple[ROUTE_TUPLE.CHARS] / attemptCount : null,
            averageDurationMs: latencyCount > 0 ? tuple[ROUTE_TUPLE.LAT_MS] / latencyCount : null,
            maxDurationMs: latencyCount > 0 ? tuple[ROUTE_TUPLE.LAT_MAX_MS] : null,
            share: totalAttempts > 0 ? attemptCount / totalAttempts : 0,
        });
    }
    items.sort((left, right) => (
        right.attemptCount - left.attemptCount
        || STATS_LOCALE_COLLATOR.compare(left.serviceId, right.serviceId)
        || STATS_LOCALE_COLLATOR.compare(left.route, right.route)
    ));
    return items;
}
