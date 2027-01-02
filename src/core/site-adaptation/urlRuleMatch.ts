/**
 * @file src/core/site-adaptation/urlRuleMatch.ts
 * 文件职责：为站点适配规则提供预编译主机名/路径匹配、深度冻结规则包缓存校验与按 URL 快速预览索引。
 * 主要内容：实现 `normalizeMatchHost`、`compileMatchHost`、`matchesCompiledHostList`、`compilePathPatterns`、`matchesRulePaths`、`isCacheableRulePack`（含防循环引用保护）、`getSiteRuleHostIndex` 与 `matchSiteRulesForUrl`，避免每次预览全量编译 200+ 适配器。
 * 模块边界：位于 `src/core/site-adaptation` 纯索引与匹配子层，仅依赖 `builtinSiteRulePack` 与站点规则类型，不涉及声明式适配器构建或 DOM 操作。
 */

import {builtinSiteRulePack} from './catalog';
import type {SiteRule, SiteRulePack} from './types';

export interface HostPreviewRuleEntry {
    index: number;
    rule: SiteRule;
    includePaths: readonly (readonly string[])[];
    excludePaths: readonly (readonly string[])[];
}

export interface SiteRuleHostIndex {
    exact: Map<string, HostPreviewRuleEntry[]>;
    wildcard: Map<string, HostPreviewRuleEntry[]>;
    orderById: Map<string, number>;
}

export interface CompiledMatchHost {
    readonly hostname: string;
    readonly includeSubdomains: boolean;
    readonly suffix: string;
}

const frozenHostIndexCache = new WeakMap<SiteRulePack, SiteRuleHostIndex>();
const deeplyFrozenPacks = new WeakSet<SiteRulePack>();

/** 将主机名归一化为小写并移除可选尾部根域点。 */
export function normalizeMatchHost(host: string): string {
    return host.toLowerCase().replace(/\.$/u, '');
}

/** 仅 `*` 具有特殊含义；预拆分静态片段，避免每次匹配重复切分路径或构造正则。 */
export function compilePathPatterns(patterns: readonly string[] | undefined): readonly (readonly string[])[] {
    return patterns?.length ? patterns.map((pattern) => pattern.split('*')) : [];
}

/** 使用预拆分片段按顺序匹配路径通配模式，保证首尾与中间片段不重叠越界。 */
function matchesCompiledPath(pathname: string, parts: readonly string[]): boolean {
    // 步骤 1：校验前缀并在无通配符时直接执行精确相等判断。
    if (!pathname.startsWith(parts[0]!)) return false;
    if (parts.length === 1) return pathname === parts[0]!;
    // 步骤 2：依次向前搜索中间静态片段并核对末尾后缀不侵入已匹配偏移。
    let offset = parts[0]!.length;
    for (let index = 1; index < parts.length - 1; index += 1) {
        const position = pathname.indexOf(parts[index]!, offset);
        if (position < 0) return false;
        offset = position + parts[index]!.length;
    }
    const suffix = parts[parts.length - 1]!;
    return pathname.length - suffix.length >= offset && pathname.endsWith(suffix);
}

/** 判定路径是否同时满足包含白名单（为空视为全放行）且未命中排除黑名单。 */
export function matchesRulePaths(
    pathname: string,
    includePaths: readonly (readonly string[])[],
    excludePaths: readonly (readonly string[])[],
): boolean {
    return (!includePaths.length || includePaths.some((parts) => matchesCompiledPath(pathname, parts)))
        && !excludePaths.some((parts) => matchesCompiledPath(pathname, parts));
}

/** 将规则声明的原始主机名模式（含 `*.` 通配前缀）预编译为规范化匹配结构。 */
export function compileMatchHost(raw: string): CompiledMatchHost {
    const includeSubdomains = raw.startsWith('*.');
    const hostname = normalizeMatchHost(includeSubdomains ? raw.slice(2) : raw);
    return {hostname, includeSubdomains, suffix: `.${hostname}`};
}

/** 判定归一化后的主机名是否命中预编译主机名列表。 */
export function matchesCompiledHostList(hostname: string, hosts: readonly CompiledMatchHost[]): boolean {
    for (const host of hosts) {
        if (hostname === host.hostname || (host.includeSubdomains && hostname.endsWith(host.suffix))) {
            return true;
        }
    }
    return false;
}

/** 构建面向 URL 预览的精确/通配主机名哈希索引与声明顺序映射。 */
function buildSiteRuleHostIndex(pack: SiteRulePack): SiteRuleHostIndex {
    // 步骤 1：初始化精确主机名、通配后缀与规则序号三张索引表。
    const exact = new Map<string, HostPreviewRuleEntry[]>();
    const wildcard = new Map<string, HostPreviewRuleEntry[]>();
    const orderById = new Map<string, number>();
    const add = (bucket: Map<string, HostPreviewRuleEntry[]>, key: string, entry: HostPreviewRuleEntry) => {
        const list = bucket.get(key);
        if (list) list.push(entry);
        else bucket.set(key, [entry]);
    };
    // 步骤 2：遍历规则预编译路径片段并按精确或 `*.` 通配键入桶。
    pack.rules.forEach((rule, index) => {
        orderById.set(rule.id, index);
        const entry: HostPreviewRuleEntry = {
            index,
            rule,
            includePaths: compilePathPatterns(rule.match.paths),
            excludePaths: compilePathPatterns(rule.match.excludePaths),
        };
        for (const rawHost of rule.match.hosts) {
            const normalized = normalizeMatchHost(rawHost);
            if (normalized.startsWith('*.')) add(wildcard, normalized.slice(2), entry);
            else if (normalized) add(exact, normalized, entry);
        }
    });
    return {exact, wildcard, orderById};
}

/** 递归校验对象是否深度冻结，并使用 WeakSet 防止循环引用导致栈溢出。 */
function isDeeplyFrozen(value: unknown, seen = new WeakSet<object>()): boolean {
    if (typeof value !== 'object' || value === null) return true;
    if (seen.has(value)) return true;
    if (!Object.isFrozen(value)) return false;
    seen.add(value);
    return Object.values(value).every((child) => isDeeplyFrozen(child, seen));
}

/** 判断规则包是否不可变（内置包或已深度冻结），符合条件时允许写入 WeakMap 缓存。 */
export function isCacheableRulePack(pack: SiteRulePack): boolean {
    if (pack === builtinSiteRulePack || deeplyFrozenPacks.has(pack)) return true;
    if (!isDeeplyFrozen(pack)) return false;
    deeplyFrozenPacks.add(pack);
    return true;
}

/** 获取指定规则包的主机名哈希索引，不可变包自动复用 WeakMap 缓存。 */
export function getSiteRuleHostIndex(pack: SiteRulePack): SiteRuleHostIndex {
    if (!isCacheableRulePack(pack)) return buildSiteRuleHostIndex(pack);
    let cached = frozenHostIndexCache.get(pack);
    if (!cached) {
        cached = buildSiteRuleHostIndex(pack);
        frozenHostIndexCache.set(pack, cached);
    }
    return cached;
}

/** 使用预建哈希索引检索命中目标 URL 的全部规则，保持原始声明顺序并校验路径条件。 */
export function matchIndexedRulesForUrl(index: SiteRuleHostIndex, url: URL): HostPreviewRuleEntry[] {
    // 步骤 1：限定 http/https 协议并归一化目标主机名。
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return [];
    const hostname = normalizeMatchHost(url.hostname);
    if (!hostname) return [];
    // 步骤 2：依次收集精确命中、同级通配及所有父域通配条目并按规则下标去重排序。
    const matched = new Map<number, HostPreviewRuleEntry>();
    const collect = (entries: readonly HostPreviewRuleEntry[] | undefined) => {
        if (!entries) return;
        for (const entry of entries) matched.set(entry.index, entry);
    };
    collect(index.exact.get(hostname));
    collect(index.wildcard.get(hostname));
    let dot = hostname.indexOf('.');
    while (dot >= 0) {
        collect(index.wildcard.get(hostname.slice(dot + 1)));
        dot = hostname.indexOf('.', dot + 1);
    }
    // 步骤 3：恢复声明顺序后执行包含/排除路径过滤。
    return [...matched.values()]
        .sort((left, right) => left.index - right.index)
        .filter((entry) => matchesRulePaths(url.pathname, entry.includePaths, entry.excludePaths));
}

/** 按主机名哈希索引与预编译路径片段快速查找命中 URL 的规则，避免为预览全量编译 200+ 适配器。 */
export function matchSiteRulesForUrl(pack: SiteRulePack, url: URL): SiteRule[] {
    return matchIndexedRulesForUrl(getSiteRuleHostIndex(pack), url).map((entry) => entry.rule);
}
