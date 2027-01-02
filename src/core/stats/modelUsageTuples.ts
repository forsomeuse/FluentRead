/**
 * @file src/core/stats/modelUsageTuples.ts
 * 文件职责：定义模型用量 v2 的 19 元无损汇总元组结构、小时/日落盘汇总接口、单次输出速度计算及原地折叠合并操作。
 * 主要内容：导出 USAGE_TUPLE 索引常量、PackedModelUsageTuple 类型、元组创建与防御性克隆、requestOutputTokensPerSecond、foldModelUsageEventIntoTuple 与 mergeModelUsageTuples。
 * 模块边界：仅包含纯内存元组运算与速度判定，不执行白名单输入校验、传输文档解析、IndexedDB 访问或快照组装。
 */

import type {ModelUsageEvent, StoredModelUsageEvent} from './modelUsageTypes';

/** 19 元模型用量汇总元组索引：精确保留所有可加充分统计量，突破 1,000 条日志上限的 30/90 天历史丢失。 */
export const USAGE_TUPLE = {
    REQ: 0,
    OK: 1,
    ERR: 2,
    TIMEOUT: 3,
    CANCEL: 4,
    DUR_MS: 5,
    REPORTED_REQ: 6,
    IN_TOK: 7,
    OUT_TOK: 8,
    TOT_TOK: 9,
    CACHE_READ_TOK: 10,
    CACHE_WRITE_TOK: 11,
    REASON_TOK: 12,
    CACHE_REP_REQ: 13,
    CACHE_HIT_REQ: 14,
    CACHE_ELIG_IN: 15,
    SPEED_REQ: 16,
    SPEED_DUR_MS: 17,
    SPEED_OUT_TOK: 18,
} as const;
export const USAGE_TUPLE_LENGTH = 19 as const;

export type PackedModelUsageTuple = [
    number, number, number, number, number,
    number, number, number, number, number,
    number, number, number, number, number,
    number, number, number, number,
];

export interface PackedModelUsageHourlyRollup {
    h: number;
    s: string;
    m: string;
    v: PackedModelUsageTuple;
}

export interface PackedModelUsageDailyRollup {
    d: number;
    s: string;
    m: string;
    v: PackedModelUsageTuple;
}

/** 创建全零的 19 元模型用量汇总元组。 */
export function createEmptyUsageTuple(): PackedModelUsageTuple {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
}

/** 防御性克隆 19 元模型用量汇总元组，将非法或负值归零。 */
export function cloneUsageTuple(source?: readonly number[]): PackedModelUsageTuple {
    const next = createEmptyUsageTuple();
    if (source) {
        for (let index = 0; index < USAGE_TUPLE_LENGTH; index += 1) {
            const value = source[index];
            next[index] = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
        }
    }
    return next;
}

/** 输出速度包含首字等待与传输耗时；失败、缺失输出或无效耗时均不参与。 */
export function requestOutputTokensPerSecond(event: Pick<
    ModelUsageEvent,
    'outcome' | 'usageAvailability' | 'outputTokens' | 'durationMs'
>): number | null {
    if (
        event.outcome !== 'success'
        || event.usageAvailability !== 'reported'
        || typeof event.outputTokens !== 'number'
        || !Number.isSafeInteger(event.outputTokens)
        || event.outputTokens < 0
        || !Number.isFinite(event.durationMs)
        || event.durationMs <= 0
    ) {
        return null;
    }
    const speed = event.outputTokens / event.durationMs * 1_000;
    return Number.isFinite(speed) ? speed : null;
}

/** 原地把单条规范化事件折叠进 19 元模型用量汇总元组。 */
export function foldModelUsageEventIntoTuple(
    tuple: PackedModelUsageTuple,
    event: StoredModelUsageEvent,
): void {
    // 步骤 1：累计请求总数、结果状态与总耗时。
    tuple[USAGE_TUPLE.REQ] += 1;
    if (event.outcome === 'success') tuple[USAGE_TUPLE.OK] += 1;
    else if (event.outcome === 'error') tuple[USAGE_TUPLE.ERR] += 1;
    else if (event.outcome === 'timeout') tuple[USAGE_TUPLE.TIMEOUT] += 1;
    else tuple[USAGE_TUPLE.CANCEL] += 1;

    tuple[USAGE_TUPLE.DUR_MS] += event.durationMs;

    // 步骤 2：当服务商上报完整 usage 时累计 Token 与缓存明细。
    if (event.usageAvailability === 'reported') {
        tuple[USAGE_TUPLE.REPORTED_REQ] += 1;
        const inputTokens = event.inputTokens ?? 0;
        const outputTokens = event.outputTokens ?? 0;
        const totalTokens = event.totalTokens ?? 0;
        tuple[USAGE_TUPLE.IN_TOK] += inputTokens;
        tuple[USAGE_TUPLE.OUT_TOK] += outputTokens;
        tuple[USAGE_TUPLE.TOT_TOK] += totalTokens;
        tuple[USAGE_TUPLE.CACHE_WRITE_TOK] += event.cacheWriteTokens ?? 0;
        tuple[USAGE_TUPLE.REASON_TOK] += event.reasoningTokens ?? 0;

        if (event.cachedInputTokens !== undefined) {
            tuple[USAGE_TUPLE.CACHE_READ_TOK] += event.cachedInputTokens;
            tuple[USAGE_TUPLE.CACHE_REP_REQ] += 1;
            if (event.cachedInputTokens > 0) tuple[USAGE_TUPLE.CACHE_HIT_REQ] += 1;
            tuple[USAGE_TUPLE.CACHE_ELIG_IN] += inputTokens;
        }
    }

    // 步骤 3：仅将有效成功样本纳入输出速度加权汇总。
    if (requestOutputTokensPerSecond(event) !== null) {
        tuple[USAGE_TUPLE.SPEED_REQ] += 1;
        tuple[USAGE_TUPLE.SPEED_DUR_MS] += event.durationMs;
        tuple[USAGE_TUPLE.SPEED_OUT_TOK] += event.outputTokens!;
    }
}

/** 原地合并两个 19 元模型用量汇总元组。 */
export function mergeModelUsageTuples(
    target: PackedModelUsageTuple,
    source: readonly number[],
): void {
    for (let index = 0; index < USAGE_TUPLE_LENGTH; index += 1) {
        target[index] += source[index] ?? 0;
    }
}
