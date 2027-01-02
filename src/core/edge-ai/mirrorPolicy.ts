/**
 * @file src/core/edge-ai/mirrorPolicy.ts
 * 文件职责：实现端侧 AI 模型下载源的统一镜像规范化、测速缓存与优先级排序纯规则。
 * 主要内容：合并用户的自动/镜像/官方偏好、经严格 HTTPS 校验的自定义镜像地址、带 TTL 的实时延迟测速结果，以及 core/assets/mirrors.ts 中的会话级优选与降权记录，输出去重且可完整回退的下载来源列表。
 * 模块边界：本文件属于 core 纯算法层，仅处理 URL 规范化、测速快照缓存与确定性排序，不直接发起网络请求、不读写持久存储也不依赖浏览器扩展 API。
 */

import {
    detectPreferredMirrorLocale,
    isChinaPreferredLocale,
    isMirrorOriginDemoted,
    orderMirrorUrls,
} from '@/src/core/assets/mirrors';
import type {
    EdgeMirrorId,
    EdgeMirrorProbeResult,
    EdgeMirrorSourcePreference,
} from './types';

export const EDGE_MIRROR_ORIGINS: Readonly<Record<Exclude<EdgeMirrorId, 'custom'>, string>> = Object.freeze({
    huggingface: 'https://huggingface.co',
    'hf-mirror': 'https://hf-mirror.com',
    modelscope: 'https://modelscope.cn',
});

export const EDGE_MIRROR_PROBE_TTL_MS = 10 * 60_000;
export const EDGE_MIRROR_PROBE_SESSION_KEY = 'fluentread:edge-mirror-probes:v1';

export interface RankModelDownloadOriginsOptions {
    readonly preference?: EdgeMirrorSourcePreference;
    readonly customMirrorUrl?: string;
    readonly probes?: readonly EdgeMirrorProbeResult[];
    readonly locale?: string;
    readonly now?: number;
    readonly probeTtlMs?: number;
    readonly respectSessionDemotions?: boolean;
}

interface SessionStorageArea {
    get?(key: string): Promise<Record<string, unknown>>;
    set?(items: Record<string, unknown>): Promise<void>;
    remove?(key: string): Promise<void>;
}

/** 获取浏览器会话存储接口（优先 browser.storage.session，回退 chrome.storage.session）。 */
function getSessionStorage(): SessionStorageArea | undefined {
    const scope = globalThis as {
        browser?: {storage?: {session?: SessionStorageArea}};
        chrome?: {storage?: {session?: SessionStorageArea}};
    };
    return scope.browser?.storage?.session ?? scope.chrome?.storage?.session;
}

/** 校验从会话存储恢复的测速记录结构是否包含合法 origin、可达标记与时间戳。 */
function isValidMirrorProbeEntry(item: unknown): item is EdgeMirrorProbeResult {
    if (!item || typeof item !== 'object') return false;
    const record = item as Partial<EdgeMirrorProbeResult>;
    return typeof record.origin === 'string'
        && typeof record.reachable === 'boolean'
        && typeof record.probedAt === 'number'
        && Number.isFinite(record.probedAt);
}

let cachedProbeResults: EdgeMirrorProbeResult[] = [];

const NUMERIC_HOST_RE = /^(?:\d+|0x[\da-f]+)(?:\.(?:\d+|0x[\da-f]+))*$/u;
const CANONICAL_IPV4_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/u;
const IPV6_GROUP_RE = /^[\da-f]{1,4}$/u;

/** 解析规范十进制 IPv4 地址为四个 0..255 整数段，拒绝前导零与非十进制形式。 */
function parseIpv4Octets(host: string): [number, number, number, number] | null {
    if (!CANONICAL_IPV4_RE.test(host)) return null;
    const octets = host.split('.').map(part => Number(part));
    if (octets.some(octet => octet > 255)) return null;
    return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

/** 判断 IPv4 地址段是否属于公网可路由单播地址，拦截回环/私网/链路本地/文档测试网段。 */
function isPublicIpv4(octets: readonly [number, number, number, number]): boolean {
    // 步骤 1：拒绝本网、私网 10/8、回环 127/8 与多播/保留段。
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    // 步骤 2：拒绝 CGNAT、链路本地、私网 172.16/12 与 192.168/16 及 RFC 基准/文档段。
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
}

/** 解析完整或压缩格式 IPv6 地址（含 IPv4 映射尾部）为 8 个 16 位十六进制分组。 */
function parseIpv6Groups(raw: string): number[] | null {
    // 步骤 1：若包含点分 IPv4 尾部，先转换其为两个 16 位十六进制组。
    let body = raw;
    if (body.includes('.')) {
        const lastColon = body.lastIndexOf(':');
        const v4 = parseIpv4Octets(body.slice(lastColon + 1));
        if (!v4) return null;
        const hi = ((v4[0] << 8) | v4[1]).toString(16);
        const lo = ((v4[2] << 8) | v4[3]).toString(16);
        body = `${body.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
    // 步骤 2：校验双冒号至多出现一次并按左右两段补零展开至 8 组。
    const halves = body.split('::');
    if (halves.length > 2) return null;
    const parseSide = (side: string): number[] | null => {
        if (!side) return [];
        const parts = side.split(':');
        if (parts.some(part => !IPV6_GROUP_RE.test(part))) return null;
        return parts.map(part => parseInt(part, 16));
    };
    const left = parseSide(halves[0]!);
    if (!left) return null;
    if (halves.length === 1) return left.length === 8 ? left : null;
    const right = parseSide(halves[1]!);
    if (!right || left.length + right.length >= 8) return null;
    const missing = 8 - left.length - right.length;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** 判断展开后的 8 组 IPv6 地址是否属于公网单播范围。 */
function isPublicIpv6(groups: readonly number[]): boolean {
    // 步骤 1：拒绝未指定 ::、回环 ::1、IPv4 映射及兼容地址。
    const [g0, g1, g2, g3, g4, g5] = groups as [number, number, number, number, number, number];
    const allZeroBefore5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
    // 拒绝未指定 ::、回环 ::1、IPv4 映射 ::ffff:0:0/96 与 IPv4 兼容 ::0:0/96
    if (allZeroBefore5 && (g5 === 0 || g5 === 0xffff)) return false;
    // 步骤 2：拒绝 ULA、链路本地、站点本地、多播与文档测试前缀。
    // 拒绝 ULA fc00::/7、链路本地 fe80::/10、已弃用站点本地 fec0::/10、多播 ff00::/8、文档 2001:db8::/32
    if ((g0 & 0xfe00) === 0xfc00) return false;
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return false;
    if ((g0 & 0xff00) === 0xff00) return false;
    if (g0 === 0x2001 && g1 === 0x0db8) return false;
    return true;
}

/** 严格校验自定义镜像主机名为公网地址，拦截本机回环、私网网段、链路本地与非十进制 IP 伪装以防范 SSRF。 */
export function isPublicMirrorHostname(hostname: string): boolean {
    // 步骤 1：规范化文本并剥离 IPv6 方括号，IPv6 直接按展开分组判定。
    const raw = hostname.trim().toLowerCase();
    if (!raw || raw.startsWith('.') || raw.endsWith('.') || raw.includes('..')) return false;
    const unwrapped = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
    if (unwrapped.includes(':')) {
        const groups = parseIpv6Groups(unwrapped);
        return groups !== null && isPublicIpv6(groups);
    }
    // 步骤 2：拦截本机/内网保留后缀及数字形式 IP，最终要求域名至少包含一个点号。
    if (unwrapped === 'localhost'
        || unwrapped.endsWith('.localhost')
        || unwrapped.endsWith('.local')
        || unwrapped.endsWith('.internal')
        || unwrapped.endsWith('.home.arpa')) {
        return false;
    }
    if (NUMERIC_HOST_RE.test(unwrapped)) {
        const octets = parseIpv4Octets(unwrapped);
        return octets !== null && isPublicIpv4(octets);
    }
    return unwrapped.includes('.');
}

/** 严格规范化自定义模型镜像地址：仅允许公网 HTTPS、无认证信息、无查询串或哈希，并移除尾部斜杠。 */
export function normalizeCustomMirrorUrl(value: unknown): string | undefined {
    // 步骤 1：校验字符串非空并解析为不含凭据、查询串与哈希的 HTTPS URL。
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
            return undefined;
        }
        // 步骤 2：双重校验原始与解析后主机名均为公网地址，并去除尾部多余斜杠。
        // 在 URL 解析规范化之外，同步拒绝原始文本中的非十进制 IPv4 伪装（如 0x7f000001 / 2130706433 / 0177.0.0.1 / 127.1）与尾部点域名。
        const rawHost = /^https:\/\/([^/?#@]+)/iu.exec(trimmed)![1]!.replace(/:\d+$/u, '');
        if (!isPublicMirrorHostname(rawHost) || !isPublicMirrorHostname(parsed.hostname)) {
            return undefined;
        }
        const normalizedPath = parsed.pathname.replace(/\/+$/u, '');
        return `${parsed.origin}${normalizedPath}`;
    } catch {
        return undefined;
    }
}

export function normalizeEdgeMirrorPreference(value: unknown): EdgeMirrorSourcePreference {
    return value === 'mirror' || value === 'official' ? value : 'auto';
}

/** 根据规范化 origin 映射到对应的镜像来源标识。 */
export function classifyMirrorOrigin(origin: string): EdgeMirrorId {
    if (origin === EDGE_MIRROR_ORIGINS.huggingface) return 'huggingface';
    if (origin === EDGE_MIRROR_ORIGINS['hf-mirror']) return 'hf-mirror';
    if (origin === EDGE_MIRROR_ORIGINS.modelscope) return 'modelscope';
    return 'custom';
}

/** 将最新镜像测速结果写入内存缓存并尽力同步到 MV3 会话存储（失败不影响主流程）。 */
export function recordMirrorProbeResults(results: readonly EdgeMirrorProbeResult[]): void {
    cachedProbeResults = results.map(item => ({...item}));
    const session = getSessionStorage();
    if (typeof session?.set === 'function') {
        void Promise.resolve(session.set({[EDGE_MIRROR_PROBE_SESSION_KEY]: cachedProbeResults})).catch(() => undefined);
    }
}

/** 读取尚未超过 TTL 的内存镜像测速结果副本。 */
export function getCachedMirrorProbeResults(
    now = Date.now(),
    ttlMs = EDGE_MIRROR_PROBE_TTL_MS,
): readonly EdgeMirrorProbeResult[] {
    if (cachedProbeResults.length === 0) return [];
    return cachedProbeResults
        .filter(item => now - item.probedAt <= ttlMs)
        .map(item => ({...item}));
}

/** 尽力从 MV3 chrome/browser.storage.session 恢复镜像测速缓存，防止 Service Worker 休眠唤醒后丢失测速结果。 */
export async function hydrateMirrorProbeResultsFromSession(
    now = Date.now(),
    ttlMs = EDGE_MIRROR_PROBE_TTL_MS,
): Promise<readonly EdgeMirrorProbeResult[]> {
    // 步骤 1：检测会话存储可用性，不可用时直接返回内存缓存快照。
    const session = getSessionStorage();
    if (typeof session?.get !== 'function') return getCachedMirrorProbeResults(now, ttlMs);
    // 步骤 2：读取、校验并过滤未过期的测速条目，仅在内存为空时回填避免覆盖新结果。
    try {
        const stored = await session.get(EDGE_MIRROR_PROBE_SESSION_KEY);
        const raw = stored?.[EDGE_MIRROR_PROBE_SESSION_KEY];
        if (!Array.isArray(raw)) return getCachedMirrorProbeResults(now, ttlMs);
        const valid = raw.filter(isValidMirrorProbeEntry).filter(item => now - item.probedAt <= ttlMs);
        if (valid.length > 0 && cachedProbeResults.length === 0) {
            cachedProbeResults = valid.map(item => ({...item}));
        }
    } catch {
        // session storage 不可用时仅依赖内存缓存。
    }
    return getCachedMirrorProbeResults(now, ttlMs);
}

/** 清空内存及会话存储中的镜像测速缓存（会话存储清理为尽力异步操作）。 */
export function resetMirrorProbeResults(): void {
    cachedProbeResults = [];
    const session = getSessionStorage();
    if (typeof session?.remove === 'function') {
        void Promise.resolve(session.remove(EDGE_MIRROR_PROBE_SESSION_KEY)).catch(() => undefined);
    }
}

/** 提取仅限 HTTPS 的规范 origin+去尾斜杠路径键，非法或非 HTTPS 返回 undefined。 */
function canonicalOriginKey(value: string): string | undefined {
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'https:') return undefined;
        const normalizedPath = parsed.pathname.replace(/\/+$/u, '');
        return `${parsed.origin}${normalizedPath}`;
    } catch {
        return undefined;
    }
}

function isOfficialOrigin(origin: string): boolean {
    return origin === EDGE_MIRROR_ORIGINS.huggingface;
}

/**
 * 按来源偏好、自定义 HTTPS 镜像、有效 TTL 测速延迟与会话级优选/降权状态对候选下载源排序。
 * 所有有效候选源均保留在结果中以维持多源回退能力，仅调整尝试顺序。
 */
export function rankModelDownloadOrigins(
    candidates: readonly string[],
    options: RankModelDownloadOriginsOptions = {},
): string[] {
    const preference = normalizeEdgeMirrorPreference(options.preference);
    const now = options.now ?? Date.now();
    const probeTtlMs = options.probeTtlMs ?? EDGE_MIRROR_PROBE_TTL_MS;
    const customMirror = normalizeCustomMirrorUrl(options.customMirrorUrl);
    const locale = options.locale ?? detectPreferredMirrorLocale();
    const preferMirrorInAuto = isChinaPreferredLocale(locale);

    // 步骤 1：清洗并去重候选源，自定义合法 HTTPS 镜像在启用时纳入候选集合。
    const unique: string[] = [];
    const seen = new Set<string>();
    const appendUnique = (raw: string) => {
        const canonical = canonicalOriginKey(raw);
        if (!canonical || seen.has(canonical)) return;
        seen.add(canonical);
        unique.push(canonical);
    };
    if (customMirror) appendUnique(customMirror);
    for (const candidate of candidates) appendUnique(candidate);
    if (unique.length <= 1) return unique;

    // 步骤 2：先按 options.now 结算会话级降权状态并清理已过冷却期的条目，再按会话级优选/降权确定参考顺序。
    const respectSession = options.respectSessionDemotions !== false;
    const demotedOrigins = respectSession
        ? new Set(unique.filter(origin => isMirrorOriginDemoted(origin, now)))
        : undefined;
    const sessionOrdered = respectSession ? orderMirrorUrls(unique) : [...unique];
    const sessionOrderIndex = new Map(sessionOrdered.map((origin, index) => [origin, index]));

    // 步骤 3：收集尚未过期的镜像测速结果，区分可达延迟与明确不可达源。
    const activeProbes = (options.probes ?? getCachedMirrorProbeResults(now, probeTtlMs))
        .filter(probe => Number.isFinite(probe.probedAt) && now - probe.probedAt <= probeTtlMs);
    const probeByOrigin = new Map<string, EdgeMirrorProbeResult>();
    for (const probe of activeProbes) {
        const key = canonicalOriginKey(probe.origin);
        if (key) probeByOrigin.set(key, probe);
    }

    // 步骤 4：按固定层级计算每个候选的排序键：
    //   bucket 0: 自定义镜像（非不可达）
    //   bucket 1: 偏好主组（official -> 官方；mirror -> 镜像；auto -> 按测速优先或按地区默认）
    //   bucket 2: 偏好次组（用于主组失败后回退）
    //   bucket 3: 本轮测速明确不可达或被降权后置的来源
    const score = (origin: string) => {
        const probe = probeByOrigin.get(origin);
        const unreachable = probe !== undefined && !probe.reachable;
        const latency = probe?.reachable && typeof probe.latencyMs === 'number' && Number.isFinite(probe.latencyMs)
            ? probe.latencyMs
            : Number.POSITIVE_INFINITY;
        const isCustom = customMirror !== undefined && origin === customMirror;
        const official = isOfficialOrigin(origin);

        let bucket: number;
        if (unreachable) {
            bucket = 3;
        } else if (isCustom) {
            bucket = 0;
        } else if (preference === 'official') {
            bucket = official ? 1 : 2;
        } else if (preference === 'mirror') {
            bucket = official ? 2 : 1;
        } else if (Number.isFinite(latency)) {
            bucket = 1;
        } else if (preferMirrorInAuto) {
            bucket = official ? 2 : 1;
        } else {
            bucket = official ? 1 : 2;
        }

        // 仅当该源在 session 中被显式失败降权且无更优实测延迟时后移至 bucket 3，避免优选其他源误伤自定义/官方源。
        const sessionPos = sessionOrderIndex.get(origin)!;
        const sessionDemoted = Boolean(demotedOrigins?.has(origin)) && !Number.isFinite(latency);
        if (sessionDemoted && bucket < 3) bucket = 3;

        return {
            origin,
            bucket,
            latency,
            sessionPos,
        };
    };

    return unique
        .map(score)
        .sort((left, right) =>
            left.bucket - right.bucket
            || left.latency - right.latency
            || left.sessionPos - right.sessionPos,
        )
        .map(item => item.origin);
}
