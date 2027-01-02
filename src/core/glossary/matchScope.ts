/**
 * @file src/core/glossary/matchScope.ts
 * 文件职责：封装术语库语言、网站域名与用户选中范围的统一判定逻辑，以及原词重复冲突判定。
 * 主要内容：提供页面 URL 主机名解析、范围上下文预处理、域名通配匹配、资格原因枚举（disabled/selection/source/target/website/empty/eligible），以及导出 getGlossaryScopeReason 与 glossarySourcesOverlap。
 * 模块边界：仅依赖同目录 glossary model 纯工具，不执行文本正则或自动机匹配、不读取全局配置、不依赖 DOM 或翻译网络。
 */

import {cleanGlossaryText, normalizeGlossaryDomain, normalizeGlossaryIds, normalizeGlossaryLanguage, type GlossaryLibrary} from './model';

export interface GlossaryContext {
    text: string | string[];
    sourceLanguage: string;
    targetLanguage: string;
    pageUrl?: string;
    glossaryIds?: string[] | null;
}

export interface PreparedScopeContext {
    readonly selected: ReadonlySet<string> | null;
    readonly source: string;
    readonly target: string;
    readonly pageHost: string | null;
}

const CANONICAL_DOMAIN_PATTERN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

/** 解析 HTTP/HTTPS 页面 URL 的规范小写主机名；非网页协议或非法 URL 返回 null。 */
function parsePageHost(pageUrl: string | undefined): string | null {
    if (!pageUrl) return null;
    try {
        const url = new URL(pageUrl);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        return url.hostname.toLowerCase().replace(/\.$/u, '');
    } catch {
        return null;
    }
}

/** 将请求上下文中的选中库 ID、源/目标语言和页面主机名预处理为可复用结构。 */
export function prepareScopeContext(context: GlossaryContext): PreparedScopeContext {
    const selectedIds = normalizeGlossaryIds(context.glossaryIds);
    return {
        selected: selectedIds ? new Set(selectedIds) : null,
        source: normalizeGlossaryLanguage(context.sourceLanguage),
        target: normalizeGlossaryLanguage(context.targetLanguage),
        pageHost: parsePageHost(context.pageUrl),
    };
}

/** 判断语言规则是否匹配实际语言（空规则全匹配，或支持主语言前缀匹配如 zh 匹配 zh-hans）。 */
function languageMatches(rule: string, actual: string): boolean {
    return !rule || rule === actual || actual.startsWith(`${rule}-`);
}

/** 判断当前页面主机名是否命中术语库域名规则集合（空集合表示不限站点）。 */
function domainMatchesHost(domains: readonly string[], pageHost: string | null): boolean {
    if (!domains.length) return true;
    if (!pageHost) return false;
    return domains.some((domain) => {
        const rule = domain.length <= 253 && CANONICAL_DOMAIN_PATTERN.test(domain)
            ? domain : normalizeGlossaryDomain(domain);
        if (!rule) return false;
        if (rule.startsWith('*.')) return pageHost.endsWith(`.${rule.slice(2)}`);
        return pageHost === rule || pageHost.endsWith(`.${rule}`);
    });
}

/** 基于已预处理的上下文判定单个术语库是否参与本次翻译及其排除原因。 */
export function getScopeReasonPrepared(
    library: GlossaryLibrary,
    context: PreparedScopeContext,
    alreadyNormalized = false,
): 'disabled' | 'selection' | 'source' | 'target' | 'website' | 'empty' | 'eligible' {
    // 步骤 1：优先检查总开关与用户显式选中的库集合。
    if (!library.enabled) return 'disabled';
    if (context.selected && !context.selected.has(library.id)) return 'selection';
    // 步骤 2：校验源/目标语言与站点域名范围。
    const sourceRule = alreadyNormalized ? library.sourceLanguage : normalizeGlossaryLanguage(library.sourceLanguage);
    if (context.source && !languageMatches(sourceRule, context.source)) return 'source';
    const targetRule = alreadyNormalized ? library.targetLanguage : normalizeGlossaryLanguage(library.targetLanguage);
    if (!languageMatches(targetRule, context.target)) return 'target';
    if (!domainMatchesHost(library.domains, context.pageHost)) return 'website';
    // 步骤 3：范围全部命中时依据词条是否为空返回 eligible 或 empty。
    return library.entries.length ? 'eligible' : 'empty';
}

/** 与实际请求共用范围判定，界面可解释未参与匹配的原因，不另写一套近似规则。 */
export function getGlossaryScopeReason(library: GlossaryLibrary, context: GlossaryContext):
    'disabled' | 'selection' | 'source' | 'target' | 'website' | 'empty' | 'eligible' {
    return getScopeReasonPrepared(library, prepareScopeContext(context));
}

/** 大小写敏感且拼写不同的词可以并存；其余同源词沿用请求中的优先级规则。 */
export function glossarySourcesOverlap(a: {source: string; caseSensitive: boolean}, b: {source: string; caseSensitive: boolean}): boolean {
    const left = cleanGlossaryText(a.source);
    const right = cleanGlossaryText(b.source);
    return left === right || ((!a.caseSensitive || !b.caseSensitive) && left.toLowerCase() === right.toLowerCase());
}
