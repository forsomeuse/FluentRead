/**
 * @file src/shared/onnx/modelResidencyPolicy.ts
 * 文件职责：提供本地推理引擎常驻内存估算、设备硬件能力读取以及基于内存与核数分档的容量上限、字节预算和空闲保温时长计算策略。
 * 主要内容：导出 estimateLocalModelEngineBytes、normalizeEstimatedBytes、readNavigatorHardware、localModelIdleMs、localModelResidencyLimit 与 localModelMemoryBudgetBytes，供常驻 LRU 协调器与上层调度共享。
 * 模块边界：仅包含无状态纯策略计算与安全 navigator 读取，不持有引擎登记表、定时器、Worker 或驱动状态。
 */

export type LocalModelEngineId = string;

const MIB = 1024 * 1024;
const DEFAULT_ENGINE_BYTES = 128 * MIB;

/** 按引擎标识估算默认常驻内存字节数，使未显式上报体积的既有调用方也能参与字节加权准入。 */
export function estimateLocalModelEngineBytes(id: LocalModelEngineId): number {
    // 步骤 1：统一转为小写以稳定匹配各类模型命名。
    const normalized = id.toLowerCase();
    // 步骤 2：按引擎类型返回保守的常驻内存估算字节数。
    if (normalized.includes('ocr') || normalized.includes('manga')) return 31 * MIB;
    if (normalized.includes('whisper') || normalized.includes('transcription') || normalized.includes('asr')) return 40 * MIB;
    if (normalized.includes('tts') || normalized.includes('kokoro')) return 160 * MIB;
    if (normalized.includes('llm') || normalized.includes('qwen') || normalized.includes('gemma') || normalized.includes('hy-mt')) return 512 * MIB;
    if (normalized.includes('translation') || normalized.includes('opus') || normalized.includes('nmt')) return 240 * MIB;
    return DEFAULT_ENGINE_BYTES;
}

/** 规范化调用方上报的引擎内存字节数；非法值时回退到按引擎标识估算的默认值。 */
export function normalizeEstimatedBytes(value: number | undefined, id: LocalModelEngineId): number {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
    return estimateLocalModelEngineBytes(id);
}

/** 安全读取当前运行时的 deviceMemory 与 hardwareConcurrency 提示值。 */
export function readNavigatorHardware(): {memory: unknown; cores: unknown} {
    const nav = globalThis.navigator as {deviceMemory?: number; hardwareConcurrency?: number} | undefined;
    return {memory: nav?.deviceMemory, cores: nav?.hardwareConcurrency};
}

/** 按设备内存分档计算本地模型空闲保温毫秒数（未知 120s、<=4GB 为 60s、>4GB 为 180s）。 */
export function localModelIdleMs(memory: unknown = readNavigatorHardware().memory): number {
    if (typeof memory !== 'number' || !Number.isFinite(memory) || memory <= 0) return 120_000;
    return memory <= 4 ? 60_000 : 180_000;
}

/**
 * 按设备内存与逻辑核数分档计算 Offscreen 常驻引擎上限：
 * 未显式传 cores 时保持纯内存分档（<=4GB:1、<=8GB:2、>8GB:3、未知:2）；
 * 显式传入 cores 且符合 Chromium 8GB 隐私封顶高配机（memory>=8 && cores>=8）时放宽到 3（>=12 核为 4），避免轻量多引擎频繁抖动驱逐。
 */
export function localModelResidencyLimit(
    memory: unknown = readNavigatorHardware().memory,
    cores?: unknown,
): number {
    if (typeof memory !== 'number' || !Number.isFinite(memory) || memory <= 0) return 2;
    if (memory <= 4) return 1;
    if (typeof cores === 'number' && Number.isFinite(cores) && cores >= 8 && memory >= 8) {
        return cores >= 12 ? 4 : 3;
    }
    if (memory <= 8) return 2;
    return 3;
}

/** 按设备内存与核数计算字节加权常驻总预算，缓解 Chromium deviceMemory 8GB 隐私封顶导致的误驱逐。 */
export function localModelMemoryBudgetBytes(
    memory: unknown = readNavigatorHardware().memory,
    cores: unknown = readNavigatorHardware().cores,
): number {
    if (typeof memory !== 'number' || !Number.isFinite(memory) || memory <= 0) return 512 * MIB;
    if (memory <= 4) return 384 * MIB;
    if (memory >= 8 && typeof cores === 'number' && Number.isFinite(cores) && cores >= 8) {
        return cores >= 12 ? 1024 * MIB : 768 * MIB;
    }
    return memory > 8 ? 1024 * MIB : 512 * MIB;
}
