/**
 * @file src/core/stats/modelUsageCodec.ts
 * 文件职责：实现模型用量 v2 调用事件白名单校验、精简短键编解码、相等比对、v1 备份文件解析校验及旧版 DB 记录迁移转换。
 * 主要内容：重新导出 modelUsageTuples 中的全部元组常量与折叠操作；提供 CompactModelUsageEvent 契约、事件归一化与零分配比对、压缩与解包、v1 传输文档严格解析及旧版迁移函数。
 * 模块边界：本文件只处理纯数据校验与编解码，不访问 IndexedDB、浏览器 runtime、配置或供应商网络协议。
 */

import {
    assertFiniteNonNegative,
    assertMember,
    isPlainRecord,
    normalizeIdentifier,
    normalizeStrictEventId,
    optionalHttpStatusCode,
    optionalIdentifier,
    optionalSafeCount,
    STATS_MAX_TIMESTAMP,
} from './sanitize';
import {
    MODEL_USAGE_AVAILABILITIES,
    MODEL_USAGE_LEGACY_SCHEMA_VERSION,
    MODEL_USAGE_OUTCOMES,
    MODEL_USAGE_PURPOSES,
    MODEL_USAGE_SCHEMA_VERSION,
    MODEL_USAGE_TRANSFER_FORMAT,
    MODEL_USAGE_TRANSFER_MAX_BYTES,
    MODEL_USAGE_TRANSFER_MAX_EVENTS,
    MODEL_USAGE_TRANSFER_VERSION,
    type ModelUsageAvailability,
    type ModelUsageEvent,
    type ModelUsageOutcome,
    type ModelUsagePurpose,
    type ModelUsageTransferDocument,
    type ModelUsageTransferEvent,
    type StoredModelUsageEvent,
} from './modelUsageTypes';

export {
    cloneUsageTuple,
    createEmptyUsageTuple,
    foldModelUsageEventIntoTuple,
    mergeModelUsageTuples,
    requestOutputTokensPerSecond,
    USAGE_TUPLE,
    USAGE_TUPLE_LENGTH,
    type PackedModelUsageDailyRollup,
    type PackedModelUsageHourlyRollup,
    type PackedModelUsageTuple,
} from './modelUsageTuples';

/** 落盘在 IndexedDB events 表的紧凑事件记录（仅建 &id 与 [t+id] 两个索引，移除 7 个冗余索引）。 */
export interface CompactModelUsageEvent {
    id: string;
    t: number;
    d: number;
    s: string;
    cm: string;
    am?: string;
    m: string;
    p: number;
    o: number;
    a: number;
    it?: number;
    ot?: number;
    tt?: number;
    cr?: number;
    cw?: number;
    rt?: number;
    sc?: number;
}

const TRANSFER_DOCUMENT_KEYS = new Set(['format', 'version', 'exportedAt', 'events']);
const TRANSFER_EVENT_KEYS = new Set([
    'id',
    'schemaVersion',
    'startedAt',
    'durationMs',
    'serviceId',
    'configuredModel',
    'actualModel',
    'purpose',
    'outcome',
    'usageAvailability',
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'cachedInputTokens',
    'cacheWriteTokens',
    'reasoningTokens',
    'statusCode',
]);

/** 白名单归一化模型用量事件，拒绝原文、URL、凭据或非法 Token 关系。 */
export function normalizeStoredModelUsageEvent(event: ModelUsageEvent): StoredModelUsageEvent {
    // 步骤 1：校验对象形状、版本号以及用途/结果/可用性枚举。
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
        throw new TypeError('模型用量事件必须是对象');
    }
    if (
        event.schemaVersion !== undefined
        && event.schemaVersion !== MODEL_USAGE_LEGACY_SCHEMA_VERSION
        && event.schemaVersion !== MODEL_USAGE_SCHEMA_VERSION
    ) {
        throw new TypeError('模型用量事件版本不受支持');
    }
    const purpose = assertMember(event.purpose, MODEL_USAGE_PURPOSES, '模型用量事件 purpose');
    const outcome = assertMember(event.outcome, MODEL_USAGE_OUTCOMES, '模型用量事件 outcome');
    const usageAvailability = assertMember(
        event.usageAvailability,
        MODEL_USAGE_AVAILABILITIES,
        '模型用量事件 usageAvailability',
    );
    const configuredModel = normalizeIdentifier(event.configuredModel || 'unknown', '模型用量事件 configuredModel');
    const actualModel = optionalIdentifier(event.actualModel, '模型用量事件 actualModel');

    // 步骤 2：校验全部可选 Token 与 HTTP 状态码，并核验 reported/unreported 与缓存一致性约束。
    const inputTokens = optionalSafeCount(event.inputTokens, '模型用量事件 inputTokens');
    const outputTokens = optionalSafeCount(event.outputTokens, '模型用量事件 outputTokens');
    const totalTokens = optionalSafeCount(event.totalTokens, '模型用量事件 totalTokens');
    const cachedInputTokens = optionalSafeCount(event.cachedInputTokens, '模型用量事件 cachedInputTokens');
    const cacheWriteTokens = optionalSafeCount(event.cacheWriteTokens, '模型用量事件 cacheWriteTokens');
    const reasoningTokens = optionalSafeCount(event.reasoningTokens, '模型用量事件 reasoningTokens');
    const statusCode = optionalHttpStatusCode(event.statusCode, '模型用量事件 statusCode');

    if (
        usageAvailability === 'reported'
        && (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined)
    ) {
        throw new TypeError('模型用量事件已上报 usage 必须包含输入、输出和总 Token');
    }
    if (
        usageAvailability !== 'reported'
        && (
            inputTokens !== undefined
            || outputTokens !== undefined
            || totalTokens !== undefined
            || cachedInputTokens !== undefined
            || cacheWriteTokens !== undefined
            || reasoningTokens !== undefined
        )
    ) {
        throw new TypeError('模型用量事件未上报或异常 usage 不能携带 Token 明细');
    }
    if (
        inputTokens !== undefined
        && (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0) > inputTokens
    ) {
        throw new TypeError('模型用量事件缓存 Token 不能超过输入 Token');
    }

    // 步骤 3：组装仅包含白名单字段与派生 `model` 的标准事件。
    return {
        id: normalizeStrictEventId(event.id, 'usage', '模型用量事件 id'),
        schemaVersion: MODEL_USAGE_SCHEMA_VERSION,
        startedAt: assertFiniteNonNegative(event.startedAt, '模型用量事件 startedAt', STATS_MAX_TIMESTAMP),
        durationMs: assertFiniteNonNegative(event.durationMs, '模型用量事件 durationMs'),
        serviceId: normalizeIdentifier(event.serviceId, '模型用量事件 serviceId'),
        configuredModel,
        ...(actualModel ? {actualModel} : {}),
        model: actualModel || configuredModel,
        purpose,
        outcome,
        usageAvailability,
        ...(inputTokens !== undefined ? {inputTokens} : {}),
        ...(outputTokens !== undefined ? {outputTokens} : {}),
        ...(totalTokens !== undefined ? {totalTokens} : {}),
        ...(cachedInputTokens !== undefined ? {cachedInputTokens} : {}),
        ...(cacheWriteTokens !== undefined ? {cacheWriteTokens} : {}),
        ...(reasoningTokens !== undefined ? {reasoningTokens} : {}),
        ...(statusCode !== undefined ? {statusCode} : {}),
    };
}

/** 零分配逐字段比对两条规范化事件是否语义一致（替代 JSON.stringify 冲突检查）。 */
export function isSameStoredModelUsageEvent(
    left: StoredModelUsageEvent,
    right: StoredModelUsageEvent,
): boolean {
    // 步骤 1：逐项比对标识、时间戳、服务/模型及枚举字段。
    const baseMatch = left.id === right.id
        && left.startedAt === right.startedAt
        && left.durationMs === right.durationMs
        && left.serviceId === right.serviceId
        && left.configuredModel === right.configuredModel
        && left.actualModel === right.actualModel
        && left.model === right.model
        && left.purpose === right.purpose
        && left.outcome === right.outcome
        && left.usageAvailability === right.usageAvailability;
    if (!baseMatch) return false;
    // 步骤 2：逐项比对全部可选 Token 与 HTTP 状态码字段。
    return left.inputTokens === right.inputTokens
        && left.outputTokens === right.outputTokens
        && left.totalTokens === right.totalTokens
        && left.cachedInputTokens === right.cachedInputTokens
        && left.cacheWriteTokens === right.cacheWriteTokens
        && left.reasoningTokens === right.reasoningTokens
        && left.statusCode === right.statusCode;
}

/** 把标准事件压缩为短键存储记录。 */
export function packModelUsageEvent(event: StoredModelUsageEvent): CompactModelUsageEvent {
    // 步骤 1：将枚举值压缩为数组下标并保留基础字段。
    const packed: CompactModelUsageEvent = {
        id: event.id,
        t: event.startedAt,
        d: event.durationMs,
        s: event.serviceId,
        cm: event.configuredModel,
        ...(event.actualModel ? {am: event.actualModel} : {}),
        m: event.model,
        p: MODEL_USAGE_PURPOSES.indexOf(event.purpose),
        o: MODEL_USAGE_OUTCOMES.indexOf(event.outcome),
        a: MODEL_USAGE_AVAILABILITIES.indexOf(event.usageAvailability),
    };
    // 步骤 2：仅在字段存在时附加可选 Token 与状态码短键。
    if (event.inputTokens !== undefined) packed.it = event.inputTokens;
    if (event.outputTokens !== undefined) packed.ot = event.outputTokens;
    if (event.totalTokens !== undefined) packed.tt = event.totalTokens;
    if (event.cachedInputTokens !== undefined) packed.cr = event.cachedInputTokens;
    if (event.cacheWriteTokens !== undefined) packed.cw = event.cacheWriteTokens;
    if (event.reasoningTokens !== undefined) packed.rt = event.reasoningTokens;
    if (event.statusCode !== undefined) packed.sc = event.statusCode;
    return packed;
}

/** 把短键存储记录解包为标准事件对象。 */
export function unpackModelUsageEvent(record: CompactModelUsageEvent): StoredModelUsageEvent {
    // 步骤 1：按枚举下标还原用途、结果与可用性，缺失越界时采用安全默认值。
    const purpose: ModelUsagePurpose = MODEL_USAGE_PURPOSES[record.p] ?? 'translation';
    const outcome: ModelUsageOutcome = MODEL_USAGE_OUTCOMES[record.o] ?? 'success';
    const usageAvailability: ModelUsageAvailability = MODEL_USAGE_AVAILABILITIES[record.a] ?? 'unreported';
    // 步骤 2：重组完整标准事件对象并恢复可选明细字段。
    return {
        id: record.id,
        schemaVersion: MODEL_USAGE_SCHEMA_VERSION,
        startedAt: record.t,
        durationMs: record.d,
        serviceId: record.s,
        configuredModel: record.cm,
        ...(record.am ? {actualModel: record.am} : {}),
        model: record.m,
        purpose,
        outcome,
        usageAvailability,
        ...(record.it !== undefined ? {inputTokens: record.it} : {}),
        ...(record.ot !== undefined ? {outputTokens: record.ot} : {}),
        ...(record.tt !== undefined ? {totalTokens: record.tt} : {}),
        ...(record.cr !== undefined ? {cachedInputTokens: record.cr} : {}),
        ...(record.cw !== undefined ? {cacheWriteTokens: record.cw} : {}),
        ...(record.rt !== undefined ? {reasoningTokens: record.rt} : {}),
        ...(record.sc !== undefined ? {statusCode: record.sc} : {}),
    };
}

/** 转为与现有完整备份 100% 兼容的 v1 传输事件（不含派生 model 字段）。 */
export function toModelUsageTransferEvent(event: StoredModelUsageEvent): ModelUsageTransferEvent {
    const {model: _model, schemaVersion: _schemaVersion, ...rest} = event;
    return {
        ...rest,
        schemaVersion: MODEL_USAGE_LEGACY_SCHEMA_VERSION,
    };
}

/** 断言对象仅包含白名单键名，拦截未知或冗余注入字段。 */
function assertOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
    const unknownKey = Object.keys(record).find((key) => !allowed.has(key));
    if (unknownKey) throw new TypeError(`${label} 包含不支持的字段 ${unknownKey}`);
}

/** 计算值经 JSON 序列化后的 UTF-8 字节长度，无法序列化时抛出 TypeError。 */
export function serializedUtf8ByteLength(value: unknown): number {
    try {
        return new TextEncoder().encode(JSON.stringify(value)).byteLength;
    } catch {
        throw new TypeError('模型用量导入文件无法序列化');
    }
}

/** 严格校验 v1 模型用量导入文档，任一非法项都会在事务前拒绝整份文件。 */
export function parseModelUsageTransferDocument(value: unknown): ModelUsageTransferDocument {
    // 步骤 1：校验顶层对象形状、键白名单、字节上限、格式标识与版本。
    if (!isPlainRecord(value)) throw new TypeError('模型用量导入文件必须是对象');
    assertOnlyKeys(value, TRANSFER_DOCUMENT_KEYS, '模型用量导入文件');
    if (serializedUtf8ByteLength(value) > MODEL_USAGE_TRANSFER_MAX_BYTES) {
        throw new TypeError('模型用量导入文件超过 128 MiB 上限');
    }
    if (value.format !== MODEL_USAGE_TRANSFER_FORMAT) throw new TypeError('模型用量导入文件类型无效');
    if (value.version !== MODEL_USAGE_TRANSFER_VERSION) throw new TypeError('模型用量导入文件版本不受支持');
    // 步骤 2：校验导出时间戳与事件数组长度上限。
    const exportedAt = assertFiniteNonNegative(value.exportedAt, '模型用量导入文件 exportedAt', STATS_MAX_TIMESTAMP);
    if (!Array.isArray(value.events)) throw new TypeError('模型用量导入文件 events 必须是数组');
    if (value.events.length > MODEL_USAGE_TRANSFER_MAX_EVENTS) {
        throw new TypeError(`模型用量导入文件最多包含 ${MODEL_USAGE_TRANSFER_MAX_EVENTS} 条事件`);
    }

    // 步骤 3：逐条严格验证白名单字段、稳定 ID 与 v1 版本并归一化为传输事件。
    const events = value.events.map((candidate, index) => {
        if (!isPlainRecord(candidate)) throw new TypeError(`模型用量导入事件 ${index + 1} 必须是对象`);
        assertOnlyKeys(candidate, TRANSFER_EVENT_KEYS, `模型用量导入事件 ${index + 1}`);
        if (typeof candidate.id !== 'string' || !candidate.id.trim()) {
            throw new TypeError(`模型用量导入事件 ${index + 1} 缺少稳定 id`);
        }
        if (candidate.schemaVersion !== MODEL_USAGE_LEGACY_SCHEMA_VERSION) {
            throw new TypeError(`模型用量导入事件 ${index + 1} 版本不受支持`);
        }
        return toModelUsageTransferEvent(normalizeStoredModelUsageEvent(candidate as unknown as ModelUsageEvent));
    });

    return {
        format: MODEL_USAGE_TRANSFER_FORMAT,
        version: MODEL_USAGE_TRANSFER_VERSION,
        exportedAt,
        events,
    };
}

/** 把旧版 DB v2 事件转换为标准与紧凑双视图供 v2->v3 升级回填汇总，坏数据返回 null。 */
export function convertLegacyModelUsageEvent(value: unknown): {
    stored: StoredModelUsageEvent;
    compact: CompactModelUsageEvent;
} | null {
    if (!isPlainRecord(value)) return null;
    try {
        const stored = normalizeStoredModelUsageEvent(value as unknown as ModelUsageEvent);
        return {stored, compact: packModelUsageEvent(stored)};
    } catch {
        return null;
    }
}
