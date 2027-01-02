/**
 * @file src/core/stats/translationStatsAggregation.ts
 * 文件职责：以单次遍历把紧凑翻译统计与线路汇总元组聚合成设置页“翻译概览”可直接消费的精简快照。
 * 主要内容：重新导出总量与空汇总工具；提供筛选条件归一化、维度提取、服务排行与按小时（今日）/按日（7天/30天）时间线快照组装。
 * 模块边界：本文件只执行确定性内存计算，不访问 IndexedDB、浏览器 runtime、翻译 broker 或 Vue 组件。
 */

import {
    finalizeServiceModelDimensions,
    STATS_LOCALE_COLLATOR,
} from './sanitize';
import {
    buildDailyTimelineAxis,
    buildHourlyTimelineAxis,
    normalizeStatsRange,
} from './timeBuckets';
import {
    cloneStatsTuple,
    createEmptyStatsTuple,
    mergeSparseErrorMaps,
    mergeTranslationTuples,
    STATS_TUPLE,
    type PackedTranslationStatsDailyRollup,
    type PackedTranslationStatsHourlyRollup,
    type PackedTranslationStatsTuple,
    type SparseErrorKindMap,
} from './translationStatsCodec';
import {
    buildRouteItems,
    emptyTranslationStatsTotals,
    tupleToTranslationStatsTotals,
    type AnyPackedRouteRollup,
} from './translationStatsTotals';
import type {
    TranslationStatsDimension,
    TranslationStatsFilter,
    TranslationStatsServiceItem,
    TranslationStatsSnapshot,
    TranslationStatsTimelinePoint,
} from './translationStatsTypes';

export {
    emptyTranslationStatsTotals,
    tupleToTranslationStatsTotals,
    type AnyPackedRouteRollup,
} from './translationStatsTotals';

export type AnyPackedTranslationRollup =
    | PackedTranslationStatsHourlyRollup
    | PackedTranslationStatsDailyRollup;

export interface TranslationStatsSnapshotInput {
    rollups: readonly AnyPackedTranslationRollup[];
    routeRollups?: readonly AnyPackedRouteRollup[];
    filter?: Partial<TranslationStatsFilter>;
    now?: number;
    earliestTimestamp?: number | null;
    logTotalCount?: number;
    dimensions?: readonly TranslationStatsDimension[];
}

function optionalText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 归一化筛选条件：默认 7d，仅在指定服务时保留模型筛选。 */
export function normalizeTranslationStatsFilter(value?: Partial<TranslationStatsFilter>): TranslationStatsFilter {
    const range = normalizeStatsRange(value?.range, '7d');
    const serviceId = optionalText(value?.serviceId);
    const model = serviceId && typeof value?.model === 'string' ? value.model.trim() : undefined;
    return {
        range,
        ...(serviceId ? {serviceId} : {}),
        ...(model !== undefined ? {model} : {}),
    };
}

/** 从服务-模型键列表提取稳定排序后的筛选维度。 */
export function collectTranslationStatsDimensions(
    pairs: readonly {serviceId: string; model: string}[],
): TranslationStatsDimension[] {
    const modelsByService = new Map<string, Set<string>>();
    for (const pair of pairs) {
        let models = modelsByService.get(pair.serviceId);
        if (!models) {
            models = new Set<string>();
            modelsByService.set(pair.serviceId, models);
        }
        models.add(pair.model);
    }
    return finalizeServiceModelDimensions(modelsByService);
}

function rollupBucketKey(rollup: AnyPackedTranslationRollup): number {
    return 'h' in rollup ? rollup.h : rollup.d;
}

/** 判断汇总记录是否命中当前服务与模型筛选条件。 */
function matchesDimension(rollup: AnyPackedTranslationRollup, filter: TranslationStatsFilter): boolean {
    if (filter.serviceId && rollup.s !== filter.serviceId) return false;
    return filter.model === undefined || rollup.m === filter.model;
}

/** 单次扫描紧凑汇总生成完整的翻译概览快照（零中间数组拷贝）。 */
export function buildTranslationStatsSnapshot(input: TranslationStatsSnapshotInput): TranslationStatsSnapshot {
    // 步骤 1：归一化筛选条件并生成对应时间范围的时间轴与合法桶键集合。
    const updatedAt = input.now ?? Date.now();
    const filter = normalizeTranslationStatsFilter(input.filter);
    const axis = filter.range === 'today'
        ? buildHourlyTimelineAxis(updatedAt)
        : buildDailyTimelineAxis(filter.range, updatedAt);
    const validBucketKeys = new Set<number>();
    for (let i = 0; i < axis.length; i += 1) validBucketKeys.add(axis[i]!.bucketKey);

    // 步骤 2：单遍扫描全部汇总元组，同步累计总计、时间线分桶、服务分组与筛选维度。
    const overallTuple = createEmptyStatsTuple();
    const overallErrors: SparseErrorKindMap = {};
    const timelineBuckets = new Map<number, {tuple: PackedTranslationStatsTuple; errors: SparseErrorKindMap}>();
    const serviceGroups = new Map<string, {serviceId: string; model: string; tuple: PackedTranslationStatsTuple}>();
    const modelsByService = input.dimensions ? null : new Map<string, Set<string>>();

    for (let i = 0; i < input.rollups.length; i += 1) {
        const rollup = input.rollups[i]!;
        if (modelsByService) {
            let models = modelsByService.get(rollup.s);
            if (!models) {
                models = new Set<string>();
                modelsByService.set(rollup.s, models);
            }
            models.add(rollup.m);
        }
        if (!matchesDimension(rollup, filter)) continue;
        const bucketKey = rollupBucketKey(rollup);
        if (!validBucketKeys.has(bucketKey)) continue;

        mergeTranslationTuples(overallTuple, rollup.v);
        mergeSparseErrorMaps(overallErrors, rollup.e);

        let bucket = timelineBuckets.get(bucketKey);
        if (!bucket) {
            bucket = {tuple: cloneStatsTuple(rollup.v), errors: {}};
            mergeSparseErrorMaps(bucket.errors, rollup.e);
            timelineBuckets.set(bucketKey, bucket);
        } else {
            mergeTranslationTuples(bucket.tuple, rollup.v);
            mergeSparseErrorMaps(bucket.errors, rollup.e);
        }

        const serviceKey = `${rollup.s}\u0000${rollup.m}`;
        let group = serviceGroups.get(serviceKey);
        if (!group) {
            group = {serviceId: rollup.s, model: rollup.m, tuple: cloneStatsTuple(rollup.v)};
            serviceGroups.set(serviceKey, group);
        } else {
            mergeTranslationTuples(group.tuple, rollup.v);
        }
    }

    // 步骤 3：组装总计、时间线序列与按请求数降序排序的服务排行。
    const totals = tupleToTranslationStatsTotals(overallTuple, overallErrors);
    const timeline: TranslationStatsTimelinePoint[] = axis.map((slot) => {
        const bucket = timelineBuckets.get(slot.bucketKey);
        return {
            key: slot.key,
            label: slot.label,
            startedAt: slot.startedAt,
            totals: bucket
                ? tupleToTranslationStatsTotals(bucket.tuple, bucket.errors)
                : emptyTranslationStatsTotals(),
        };
    });

    const services: TranslationStatsServiceItem[] = [];
    for (const {serviceId, model, tuple} of serviceGroups.values()) {
        const requestCount = tuple[STATS_TUPLE.REQ];
        const completed = tuple[STATS_TUPLE.OK];
        const failed = tuple[STATS_TUPLE.ERR] + tuple[STATS_TUPLE.TIMEOUT];
        const cancelled = tuple[STATS_TUPLE.CANCEL];
        const settled = completed + failed;
        const sourceChars = tuple[STATS_TUPLE.SRC_CHARS];
        const latencyCount = tuple[STATS_TUPLE.LAT_COUNT];
        services.push({
            serviceId,
            model,
            requestCount,
            completed,
            failed,
            cancelled,
            successRate: settled > 0 ? completed / settled : null,
            sourceChars,
            averageSourceChars: requestCount > 0 ? sourceChars / requestCount : null,
            averageDurationMs: latencyCount > 0 ? tuple[STATS_TUPLE.LAT_MS] / latencyCount : null,
            maxDurationMs: latencyCount > 0 ? tuple[STATS_TUPLE.LAT_MAX_MS] : null,
            share: totals.requestCount > 0 ? requestCount / totals.requestCount : 0,
        });
    }
    services.sort((left, right) => (
        right.requestCount - left.requestCount
        || STATS_LOCALE_COLLATOR.compare(left.serviceId, right.serviceId)
        || STATS_LOCALE_COLLATOR.compare(left.model, right.model)
    ));

    // 步骤 4：整理可用服务/模型筛选维度并附加免费线路排行返回快照。
    const dimensions = modelsByService
        ? finalizeServiceModelDimensions(modelsByService)
        : input.dimensions!.map((dimension) => ({serviceId: dimension.serviceId, models: [...dimension.models]}));

    const availableServices = dimensions.map((dimension) => dimension.serviceId);
    const availableModels: Record<string, string[]> = {};
    for (const dimension of dimensions) {
        const namedModels = dimension.models.filter(Boolean);
        if (namedModels.length > 0) availableModels[dimension.serviceId] = namedModels;
    }

    const routes = input.routeRollups?.length
        ? buildRouteItems(input.routeRollups, validBucketKeys, filter.serviceId)
        : [];

    return {
        updatedAt,
        earliestTimestamp: input.earliestTimestamp ?? null,
        logTotalCount: input.logTotalCount ?? 0,
        filter,
        availableServices,
        availableModels,
        dimensions,
        totals,
        timeline,
        services,
        routes,
    };
}
