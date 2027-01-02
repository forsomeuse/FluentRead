/**
 * @file src/core/glossary/model.ts
 * 文件职责：定义个人术语库的纯数据契约、配置边界和稳定版本，供配置存储、设置界面及翻译请求共同使用。
 * 主要内容：约束术语库与条目数量，规范 Unicode、语言及域名，将常见中文旧语言标签统一到简繁脚本；生成无冲突标识并保留显式停用选择，非法网站范围不会扩大成全局范围。
 * 模块边界：只处理传入数据并计算同步 SHA-256，不读取浏览器状态、不发网络请求，也不承担提示词或界面渲染。
 */
import {sha256Hex} from '@/src/shared/function/sha256';
import {normalizeChineseLanguageCode} from '@/src/core/language/chinese';

export interface GlossaryEntry {
    id: string;
    source: string;
    target: string;
    caseSensitive: boolean;
}

export interface GlossaryLibrary {
    id: string;
    name: string;
    enabled: boolean;
    sourceLanguage: string;
    targetLanguage: string;
    domains: string[];
    entries: GlossaryEntry[];
    /** 仅记录初始模板来源；词条始终是用户可编辑的独立副本，不用于翻译或自动覆盖。 */
    preset?: {id: string; version: number};
}

export const GLOSSARY_LIMITS = {
    libraries: 20,
    entriesPerLibrary: 500,
    totalEntries: 5000,
    termLength: 200,
    nameLength: 80,
    domainsPerLibrary: 50,
    importBytes: 2_000_000,
} as const;

const INVALID_DOMAIN = '!invalid-domain';
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u;

/** 将未知值收窄为非空非数组的普通记录对象，否则返回 null。 */
export function glossaryRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : null;
}

/** 清理不可见控制字符和孤立代理项，保留换行、标点与 $、<、> 的字面含义。 */
export function cleanGlossaryText(value: unknown): string {
    return typeof value === 'string'
        ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
            .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, '\uFFFD')
            .normalize('NFC').trim()
        : '';
}

/** 先执行 NFC 归一化再按完整码点计数截断到最大长度，防止拆断组合字符或代理对。 */
function boundedText(value: unknown, length: number): string {
    // 必须先做 NFC：一个显示字符可由四个分解码点组成，提前按原始长度截断会悄悄丢掉有效术语。
    const cleaned = cleanGlossaryText(value);
    const limit = Math.min(cleaned.length, length * 2);
    let end = 0;
    let count = 0;
    while (end < limit && count < length) {
        const code = cleaned.charCodeAt(end);
        end += code >= 0xd800 && code <= 0xdbff && end + 1 < limit
            && cleaned.charCodeAt(end + 1) >= 0xdc00 && cleaned.charCodeAt(end + 1) <= 0xdfff ? 2 : 1;
        count += 1;
    }
    return cleaned.slice(0, end);
}

/** 归一化术语库语言标签并统一中文简繁脚本标识；非法值或 auto 返回空串。 */
export function normalizeGlossaryLanguage(value: unknown): string {
    const language = cleanGlossaryText(value).toLowerCase().replaceAll('_', '-');
    if (language.length > 40 || language === 'auto' || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u.test(language)) return '';
    // 术语语言沿用请求的简繁身份，旧 zh 归入简体，不能让简体译名命中繁体请求。
    return normalizeChineseLanguageCode(language).toLowerCase();
}

/** 裸域名包含本域与子域；以 *. 开头时仅包含子域。URL、路径、端口和任意通配符不是规则。 */
export function normalizeGlossaryDomain(value: unknown): string | null {
    // 步骤 1：清洗空白、尾点并识别 `*.` 子域通配前缀，拒绝 URL/端口等非法字符。
    if (typeof value !== 'string') return null;
    const candidate = value.trim().toLowerCase().replace(/\.$/u, '');
    const wildcard = candidate.startsWith('*.');
    const host = wildcard ? candidate.slice(2) : candidate;
    if (!host || host.length > 253 || /[\s/:@?#*\\]/u.test(host)) return null;
    // 步骤 2：借 URL 解析完成 Punycode 归一化并逐标签校验 DNS 规则。
    try {
        const ascii = new URL(`https://${host}`).hostname;
        if (ascii.length > 253) return null;
        if (!ascii.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) return null;
        return `${wildcard ? '*.' : ''}${ascii}`;
    } catch {
        return null;
    }
}

/** 校验候选 ID 或按前缀递增生成不与已用/预留集合冲突的唯一 ID。 */
function uniqueId(candidate: unknown, used: Set<string>, prefix: string, reserved?: ReadonlySet<string>): string {
    // 步骤 1：候选 ID 格式合法且尚未被占用时直接采纳。
    if (typeof candidate === 'string' && ID_PATTERN.test(candidate) && !used.has(candidate)) {
        used.add(candidate);
        return candidate;
    }
    // 步骤 2：顺序递增查找首个未冲突的 `<prefix>-<n>` 标识。
    let index = 1;
    while (used.has(`${prefix}-${index}`) || reserved?.has(`${prefix}-${index}`)) index += 1;
    const id = `${prefix}-${index}`;
    used.add(id);
    return id;
}

/** 修复缺失 ID 时先预留后续已有 ID，避免快捷方案原来指向的有效库被一个新生成的库冒占。 */
function reservedIds(values: unknown[]): ReadonlySet<string> {
    return new Set(values.map((value) => glossaryRecord(value)?.id)
        .filter((id): id is string => typeof id === 'string' && ID_PATTERN.test(id)));
}

/** 创建带唯一 ID 的空白术语条目。 */
export function createGlossaryEntry(entries: readonly Pick<GlossaryEntry, 'id'>[]): GlossaryEntry {
    return {id: uniqueId(null, new Set(entries.map((entry) => entry.id)), 'term'), source: '', target: '', caseSensitive: false};
}

/** 创建带唯一 ID 的默认空术语库。 */
export function createGlossaryLibrary(libraries: readonly Pick<GlossaryLibrary, 'id'>[]): GlossaryLibrary {
    return {
        id: uniqueId(null, new Set(libraries.map((library) => library.id)), 'glossary'),
        name: '新术语库', enabled: true, sourceLanguage: '', targetLanguage: '', domains: [], entries: [],
    };
}

/** 按容量上限与域/语言/Unicode 规则归一化整组术语库配置。 */
export function normalizeGlossaryLibraries(value: unknown): GlossaryLibrary[] {
    // 步骤 1：校验数组并预留已有库 ID，初始化总词条剩余配额。
    if (!Array.isArray(value)) return [];
    const candidates = value.slice(0, GLOSSARY_LIMITS.libraries);
    const reservedLibraryIds = reservedIds(candidates);
    const libraryIds = new Set<string>();
    let remaining = GLOSSARY_LIMITS.totalEntries as number;
    // 步骤 2：逐库校验 preset 来源、词条集合与站点规则，保留非法域名占位以免扩大为全局范围。
    return candidates.flatMap((raw) => {
        const library = glossaryRecord(raw);
        if (!library) return [];
        const preset = glossaryRecord(library.preset);
        const origin = preset && typeof preset.id === 'string' && ID_PATTERN.test(preset.id)
            && typeof preset.version === 'number' && Number.isSafeInteger(preset.version) && preset.version > 0
            ? {id: preset.id, version: preset.version} : null;
        const entryIds = new Set<string>();
        const rawEntries = (Array.isArray(library.entries) ? library.entries : [])
            .slice(0, Math.min(GLOSSARY_LIMITS.entriesPerLibrary, remaining));
        const reservedEntryIds = reservedIds(rawEntries);
        const entries = rawEntries.flatMap((rawEntry) => {
                const entry = glossaryRecord(rawEntry);
                if (!entry) return [];
                const source = boundedText(entry.source, GLOSSARY_LIMITS.termLength);
                if (!source) return [];
                return [{id: uniqueId(entry.id, entryIds, 'term', reservedEntryIds), source,
                    target: boundedText(entry.target, GLOSSARY_LIMITS.termLength), caseSensitive: entry.caseSensitive === true}];
            });
        remaining -= entries.length;
        const rawDomains = library.domains == null ? [] : Array.isArray(library.domains) ? library.domains : [null];
        const domains = [...new Set(Array.from(rawDomains.slice(0, GLOSSARY_LIMITS.domainsPerLibrary),
            (domain) => normalizeGlossaryDomain(domain) ?? INVALID_DOMAIN))];
        return [{
            id: uniqueId(library.id, libraryIds, 'glossary', reservedLibraryIds),
            name: boundedText(library.name, GLOSSARY_LIMITS.nameLength) || '未命名术语库',
            enabled: library.enabled !== false,
            sourceLanguage: normalizeGlossaryLanguage(library.sourceLanguage),
            targetLanguage: normalizeGlossaryLanguage(library.targetLanguage),
            domains, entries,
            ...(origin ? {preset: origin} : {}),
        }];
    });
}

/** null 表示继承，空数组表示明确停用；移除失效 ID 不得把停用误变为继承。 */
export function normalizeGlossaryIds(
    value: unknown,
    libraries?: readonly Pick<GlossaryLibrary, 'id'>[],
): string[] | null {
    if (!Array.isArray(value)) return null;
    const known = libraries ? new Set(libraries.map((library) => library.id)) : null;
    return [...new Set(value.filter((id): id is string => typeof id === 'string'
        && ID_PATTERN.test(id) && (!known || known.has(id))))].slice(0, GLOSSARY_LIMITS.libraries);
}

/** 判断术语库数组及其所有库对象、域名列表与词条是否均已冻结。 */
export function isDeeplyFrozenGlossaryLibraries(libraries: readonly GlossaryLibrary[]): boolean {
    return Object.isFrozen(libraries) && libraries.every(library =>
        Object.isFrozen(library)
        && Array.isArray(library.domains) && Object.isFrozen(library.domains)
        && Array.isArray(library.entries) && Object.isFrozen(library.entries)
        && library.entries.every(entry => Object.isFrozen(entry)),
    );
}

const frozenRevisionCache = new WeakMap<readonly GlossaryLibrary[], string>();

/** 忽略库名称和条目标识等展示信息，但保留顺序及全部作用域；保证长任务不会混用变更前后的词表。 */
export function buildGlossaryRevision(
    libraries: readonly GlossaryLibrary[] | undefined,
    enabled: boolean | undefined,
): string {
    // 步骤 1：关闭总开关时返回固定禁用版本；深度冻结快照优先命中 WeakMap 缓存。
    if (!enabled) return 'glossary-v1:disabled';
    const canCache = Array.isArray(libraries) && isDeeplyFrozenGlossaryLibraries(libraries);
    if (canCache) {
        const cached = frozenRevisionCache.get(libraries);
        if (cached !== undefined) return cached;
    }
    // 步骤 2：归一化并仅序列化影响匹配的语义字段后计算 SHA-256 摘要。
    const normalized = normalizeGlossaryLibraries(libraries);
    const parts: string[] = ['['];
    for (let i = 0; i < normalized.length; i += 1) {
        if (i > 0) parts.push(',');
        const library = normalized[i]!;
        parts.push(JSON.stringify({
            id: library.id, enabled: library.enabled, sourceLanguage: library.sourceLanguage,
            targetLanguage: library.targetLanguage, domains: library.domains,
            entries: library.entries.map(({source, target, caseSensitive}) => ({source, target, caseSensitive})),
        }));
    }
    parts.push(']');
    const revision = `glossary-v1:${sha256Hex(parts.join(''))}`;
    if (canCache) frozenRevisionCache.set(libraries, revision);
    return revision;
}
