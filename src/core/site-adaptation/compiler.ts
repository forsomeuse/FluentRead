/**
 * @file src/core/site-adaptation/compiler.ts
 * 文件职责：将网站适配 JSON 编译为既有候选引擎使用的适配器，并组合内置与用户规则。
 * 主要内容：编排 `selectorAnalysis.ts`（属性依赖与 `:has(...)` 锚点）与 `urlRuleMatch.ts`（主机名/路径索引与预览匹配），按规则惰性编译声明式选择器，支持按 URL 精准组合并缓存冻结规则包；内置 Mastodon、man7、BBC、Facebook 与 X 专站装饰能力，整条替换撤销内置能力而差分补丁保留专站能力。
 * 模块边界：仅匹配 URL 与声明内容边界，不注入脚本或样式，不监听页面生命周期。
 */

import {
    buildHostnameSuffixTrie,
    HostnameSuffixIndex,
    type IndexedSiteRuleEntry,
    type PrebuiltHostnameSuffixTrie,
} from './hostIndex';
import {isLiteralLabel, isLiteralToken} from './literalLabel';
import {
    isBuiltinInheritingRule,
    resolveRecipe,
    resolveSiteRule,
    resolveSiteRuleOverride,
    type SiteRuleOverrideBase,
} from './ruleOverride';
import {
    getSiteAdapterAttributeFilter,
    getSiteAdapterHasScopeAnchors,
    getSiteRuleHasScopeAnchors,
    getSiteRuleObservedAttributes,
    registerAdapterHasScopeAnchors,
    resolveSiteAdapterHasScopeRoots,
    resolveSiteAttributeMutationRoots,
} from './selectorAnalysis';
import {
    compileMatchHost,
    compilePathPatterns,
    getSiteRuleHostIndex,
    isCacheableRulePack,
    matchesCompiledHostList,
    matchesRulePaths,
    matchIndexedRulesForUrl,
    matchSiteRulesForUrl,
    normalizeMatchHost,
} from './urlRuleMatch';
import {withBbcCreditCaptionProtection} from './bbcCreditCaption';
import {withXGifLabelProtection} from './xGifLabel';
import {withXProtectedChrome} from './xProtectedChrome';
import {withFacebookPublicPostDialogLabelProtection} from './facebookPublicPostDialogLabel';
import {withFacebookPublicPostReplySummaryProtection} from './facebookPublicPostReplySummary';
import {withFacebookPublicPostControlsProtection} from './facebookPublicPostControls';
import {createDeclarativeAdapter} from '@/src/core/translation/adapters/declarative';
import {hasContentEditableMarker, isHiddenTranslationElement} from '@/src/core/translation/dom';
import type {AdapterContext, TranslationSiteAdapter} from '@/src/core/translation/types';
import type {SiteAdaptationSettings, SiteRecipe, SiteRule, SiteRulePack} from './types';

export {
    getSiteAdapterAttributeFilter,
    getSiteAdapterHasScopeAnchors,
    getSiteRuleHasScopeAnchors,
    getSiteRuleObservedAttributes,
    matchSiteRulesForUrl,
    resolveSiteAdapterHasScopeRoots,
    resolveSiteAttributeMutationRoots,
    resolveSiteRule,
    resolveSiteRuleOverride,
};

/** 编译单条站点适配规则；供全量编译与 HostnameSuffixIndex 按需惰性编译共用，并将声明式选择器展开延迟到首次真正命中页面时。 */
export function compileSiteRule(pack: SiteRulePack, rule: SiteRule): TranslationSiteAdapter & {observedAttributes: string[] | null} {
    // 步骤 1：预编译并归一化主机名与路径匹配信息，推迟重型模板展开。
    const compiledHosts = rule.match.hosts.map(compileMatchHost).filter((host) => host.hostname !== '');
    const includePaths = compilePathPatterns(rule.match.paths);
    const excludePaths = compilePathPatterns(rule.match.excludePaths);
    const mode = rule.mode ?? (rule.profile ? pack.profiles?.[rule.profile]?.mode : undefined) ?? 'augment';
    let compiled: {recipe: SiteRecipe; adapter: TranslationSiteAdapter} | undefined;
    const ensureCompiled = () => {
        if (!compiled) {
            const recipe = resolveRecipe(pack, rule);
            const adapter = createDeclarativeAdapter({
                id: rule.id,
                priority: rule.priority,
                hosts: compiledHosts.map((host) => host.includeSubdomains
                    ? {hostname: host.hostname, includeSubdomains: true} : host.hostname),
                genericCandidatePolicy: recipe.mode === 'focus' ? 'targets-only' : 'allow',
                targets: recipe.content!.map((content) => ({
                    selector: content.css, match: content.resolve, atomic: content.atomic, splitOnBr: content.splitOnBr,
                    reason: content.key ?? `${rule.id}:content`,
                })),
                prune: [{selector: [...new Set([...recipe.exclude!, ...recipe.omit!])], reason: `${rule.id}:exclude`}],
                // 排除区域也必须进入文本保护，避免祖先候选的快照包含被裁剪子树。
                keepOriginal: [{selector: [...new Set([...recipe.protect!, ...recipe.exclude!, ...recipe.omit!])], reason: `${rule.id}:protect`}],
                omitFromTranslation: [{selector: recipe.omit!, reason: `${rule.id}:omit`}],
                mutationExclude: [{selector: recipe.watchIgnore!, reason: `${rule.id}:watch-ignore`}],
            });
            compiled = {recipe, adapter};
        }
        return compiled;
    };
    // 步骤 2：构造惰性适配器包装并注册 `:has(...)` 范围锚点解析器。
    let observedAttributes: string[] | null | undefined;
    let attributeDependencies: string[] | null | undefined;
    let hasScopeAnchors: string[] | null | undefined;
    const siteAdapter: TranslationSiteAdapter & {observedAttributes: string[] | null} = {
        id: rule.id,
        priority: rule.priority,
        genericCandidatePolicy: mode === 'focus' ? 'targets-only' : 'allow',
        allScopes: rule.allScopes,
        get forceTranslate(): readonly string[] | undefined {
            return ensureCompiled().recipe.forceTranslate;
        },
        get observedAttributes(): string[] | null {
            if (observedAttributes === undefined) observedAttributes = getSiteRuleObservedAttributes(ensureCompiled().recipe);
            return observedAttributes;
        },
        /** 关系选择器仍可能影响祖先与兄弟，但不依赖任意无关属性。 */
        get attributeDependencies(): string[] | null {
            if (attributeDependencies === undefined) attributeDependencies = getSiteRuleObservedAttributes(ensureCompiled().recipe, true);
            return attributeDependencies;
        },
        decide(element, context) {
            const {recipe, adapter} = ensureCompiled();
            return isLiteralLabel(element, recipe.literalLabels!)
                ? {kind: 'prune-subtree', reason: `${rule.id}:literal-label`}
                : adapter.decide(element, context);
        },
        shouldStayOriginal(element, context) {
            const {recipe, adapter} = ensureCompiled();
            return isLiteralLabel(element, recipe.literalLabels!) || isLiteralToken(element, recipe.literalTokens!)
                || adapter.shouldStayOriginal!(element, context);
        },
        shouldOmitFromTranslation(element, context) {
            const {recipe, adapter} = ensureCompiled();
            return isLiteralLabel(element, recipe.literalLabels!) || adapter.shouldOmitFromTranslation!(element, context);
        },
        shouldIgnoreMutation(element, context) {
            const {recipe, adapter} = ensureCompiled();
            return isLiteralLabel(element, recipe.literalLabels!) || adapter.shouldIgnoreMutation!(element, context);
        },
        matches(url: URL): boolean {
            return (url.protocol === 'https:' || url.protocol === 'http:')
                && matchesCompiledHostList(normalizeMatchHost(url.hostname), compiledHosts)
                && matchesRulePaths(url.pathname, includePaths, excludePaths);
        },
    };
    registerAdapterHasScopeAnchors(siteAdapter, () => {
        if (hasScopeAnchors === undefined) hasScopeAnchors = getSiteRuleHasScopeAnchors(ensureCompiled().recipe);
        return hasScopeAnchors;
    });
    return siteAdapter;
}

/** 批量编译规则包内的全部站点规则为适配器列表。 */
export function compileSiteRulePack(pack: SiteRulePack): TranslationSiteAdapter[] {
    return pack.rules.map((rule) => compileSiteRule(pack, rule));
}

/** 公开页实测结构的窄例外；通用规则只通过 forceTranslate 显式覆盖指定元素的禁译标记。 */
function* discoverMastodonApplicationShellTargets(root: Node, {url}: AdapterContext): Iterable<Element> {
    // 步骤 1：校验 Mastodon 个人主页/单条嘟文 URL 及 `#mastodon` 应用外壳合法性。
    if (url.hostname !== 'mastodon.social' || !/^\/@[^/]+(?:\/\d+)?\/?$/u.test(url.pathname)) return;
    const document = root.nodeType === 9 ? root as Document : root.ownerDocument;
    const shell = document?.getElementById('mastodon');
    const validShell = () => Boolean(shell && shell.id === 'mastodon' && shell.parentElement === document?.body &&
        shell.matches('div.app-holder.notranslate') && shell.getAttribute('translate')?.toLowerCase() !== 'no' &&
        shell.getAttribute('data-notranslate') !== 'true' && !hasContentEditableMarker(shell) &&
        !isHiddenTranslationElement(shell));
    if (!validShell() || !shell || (!root.contains(shell) && !shell.contains(root))) return;
    // 步骤 2：在已通过 light-DOM 包含校验的子树内遍历正文段落，让出后二次校验外壳。
    const scanRoot = root.contains(shell) ? shell : root.nodeType === 1 ? root as Element : root.parentElement!;
    const closestParagraph = scanRoot.closest('p');
    const paragraphs = closestParagraph ? [closestParagraph] : scanRoot.querySelectorAll('p');
    for (const paragraph of paragraphs) {
        if (!validShell()) return;
        if (shell.contains(paragraph) && paragraph.matches('.status__content .status__content__text.translate p') &&
            !paragraph.closest('form, nav, aside, header, footer, [role="navigation"], [role="banner"], [role="complementary"]')) {
            yield paragraph;
        }
    }
}

const frozenBuiltinRuleCache = new WeakMap<SiteRulePack, Map<string, TranslationSiteAdapter>>();
const frozenBuiltinTrieCache = new WeakMap<SiteRulePack, PrebuiltHostnameSuffixTrie>();
const frozenBuiltinRuleByIdCache = new WeakMap<SiteRulePack, Map<string, SiteRule>>();

const DECORATED_BUILTIN_EXTRA_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
    'bbc-news': ['data-testid', 'data-fr-translation-owned', 'role', 'tabindex', 'contenteditable', 'href', 'aria-label', 'aria-labelledby'],
    x: ['class', 'data-fr-translation-owned', 'role', 'tabindex', 'contenteditable', 'href', 'aria-label', 'aria-labelledby', 'dir', 'data-slot', 'src', 'poster'],
    'x-protected-chrome': ['class', 'data-fr-translation-owned', 'dir', 'data-testid', 'href', 'alt', 'data-post-avatar', 'role', 'data-base-ui-tooltip-trigger'],
    'facebook-public-post': [
        'id', 'dir', 'role', 'aria-modal', 'aria-labelledby', 'aria-posinset',
        'data-ad-preview', 'data-ad-comet-preview', 'data-fr-translation-owned',
        'tabindex', 'contenteditable', 'href', 'aria-label', 'lang', 'aria-hidden',
        'aria-haspopup', 'aria-expanded', 'data-ad-rendering-role',
    ],
};

/** 获取内置规则 ID 索引表，不可变内置包走 WeakMap 缓存。 */
function getBuiltinRuleById(builtinPack: SiteRulePack, cacheable: boolean): Map<string, SiteRule> {
    if (cacheable) {
        let cached = frozenBuiltinRuleByIdCache.get(builtinPack);
        if (!cached) {
            cached = new Map(builtinPack.rules.map((rule) => [rule.id, rule]));
            frozenBuiltinRuleByIdCache.set(builtinPack, cached);
        }
        return cached;
    }
    return new Map(builtinPack.rules.map((rule) => [rule.id, rule]));
}

/** 构造并缓存不可变内置规则包的主机名后缀 Trie 索引。 */
function getBuiltinSiteRuleTrie(builtinPack: SiteRulePack): PrebuiltHostnameSuffixTrie {
    let cached = frozenBuiltinTrieCache.get(builtinPack);
    if (!cached) {
        const entries: IndexedSiteRuleEntry[] = builtinPack.rules.map((rule, order) => ({
            order,
            rule,
            pack: builtinPack,
            isBuiltin: true,
        }));
        cached = buildHostnameSuffixTrie(entries);
        frozenBuiltinTrieCache.set(builtinPack, cached);
    }
    return cached;
}

/** 为内置专站规则附加运行时结构核验能力，并把专站依赖的额外 DOM 属性并入观察清单。 */
function decorateBuiltinAdapter(adapter: TranslationSiteAdapter & {observedAttributes: string[] | null}): TranslationSiteAdapter {
    // 步骤 1：按内置站点 ID 挂载专站发现或保护包装器。
    if (adapter.id === 'mastodon') {
        adapter.discoverApplicationShellTargets = discoverMastodonApplicationShellTargets;
        return adapter;
    }
    if (adapter.id === 'man7') {
        adapter.preformattedProse = 'manpage';
        return adapter;
    }
    let decorated: TranslationSiteAdapter = adapter;
    if (adapter.id === 'bbc-news') decorated = withBbcCreditCaptionProtection(adapter);
    else if (adapter.id === 'x') decorated = withXGifLabelProtection(adapter);
    else if (adapter.id === 'x-protected-chrome') decorated = withXProtectedChrome(adapter);
    else if (adapter.id === 'facebook-public-post') {
        decorated = withFacebookPublicPostControlsProtection(
            withFacebookPublicPostReplySummaryProtection(withFacebookPublicPostDialogLabelProtection(adapter)));
    }
    // 步骤 2：存在包装层时合并专站额外观察属性与属性依赖 getter（保留 null 广域回退语义）。
    if (decorated !== adapter) {
        const extra = DECORATED_BUILTIN_EXTRA_ATTRIBUTES[adapter.id]!;
        let resolvedObserved: string[] | null | undefined;
        Object.defineProperty(decorated, 'observedAttributes', {
            enumerable: true,
            configurable: true,
            get(): string[] | null {
                if (resolvedObserved === undefined) {
                    const base = adapter.observedAttributes;
                    resolvedObserved = base === null ? null : [...new Set([...base, ...extra])];
                }
                return resolvedObserved;
            },
        });
        let resolvedDeps: string[] | null | undefined;
        Object.defineProperty(decorated, 'attributeDependencies', {
            enumerable: true,
            configurable: true,
            get(): string[] | null {
                if (resolvedDeps === undefined) {
                    const base = adapter.attributeDependencies;
                    resolvedDeps = base === null || base === undefined ? null : [...new Set([...base, ...extra])];
                }
                return resolvedDeps;
            },
        });
    }
    return decorated;
}

/** 编译并按需缓存单条内置专站适配器。 */
function compileBuiltinRule(builtinPack: SiteRulePack, rule: SiteRule, cacheable: boolean): TranslationSiteAdapter {
    // 步骤 1：可变规则包直接编译并附加专站装饰，不写入缓存。
    if (!cacheable) return decorateBuiltinAdapter(compileSiteRule(builtinPack, rule));
    // 步骤 2：不可变内置包按规则 ID 复用 WeakMap 缓存的装饰适配器。
    let cache = frozenBuiltinRuleCache.get(builtinPack);
    if (!cache) {
        cache = new Map();
        frozenBuiltinRuleCache.set(builtinPack, cache);
    }
    let adapter = cache.get(rule.id);
    if (!adapter) {
        adapter = decorateBuiltinAdapter(compileSiteRule(builtinPack, rule));
        cache.set(rule.id, adapter);
    }
    return adapter;
}

/** 根据索引条目的内置/自定义来源分发到对应编译入口。 */
function compileIndexedEntry(entry: IndexedSiteRuleEntry): TranslationSiteAdapter {
    if (entry.isBuiltin) return compileBuiltinRule(entry.pack, entry.rule, isCacheableRulePack(entry.pack));
    return compileCustomRule(entry.pack, entry.rule);
}

/** 编译用户自定义规则；仅在保留内置继承标记的差分补丁规则上复用内置专站装饰。 */
function compileCustomRule(pack: SiteRulePack, rule: SiteRule): TranslationSiteAdapter {
    const adapter = compileSiteRule(pack, rule);
    return isBuiltinInheritingRule(rule) ? decorateBuiltinAdapter(adapter) : adapter;
}

/** 构造按主机名后缀倒排的惰性编译索引；同名用户规则整条替换并自动撤销内置专站能力。 */
export function createComposedSiteRuleIndex(
    builtinPack: SiteRulePack,
    settings: SiteAdaptationSettings,
): HostnameSuffixIndex {
    // 步骤 1：关闭总开关或无自定义/停用配置时走空索引或内置 Trie 缓存快路径。
    if (!settings.enabled) return new HostnameSuffixIndex([], compileIndexedEntry);
    if (settings.custom.rules.length === 0 && settings.disabledRuleIds.length === 0 && isCacheableRulePack(builtinPack)) {
        return new HostnameSuffixIndex(getBuiltinSiteRuleTrie(builtinPack), compileIndexedEntry);
    }
    // 步骤 2：合并内置规则与用户覆盖规则，并过滤已停用 ID 后建索引。
    const disabled = new Set(settings.disabledRuleIds);
    const merged = new Map<string, {rule: SiteRule; pack: SiteRulePack; isBuiltin: boolean}>();
    for (const rule of builtinPack.rules) {
        merged.set(rule.id, {rule, pack: builtinPack, isBuiltin: true});
    }
    for (const rule of settings.custom.rules) {
        merged.set(rule.id, {
            rule: resolveSiteRuleOverride(settings.custom, rule, (id) => merged.get(id)),
            pack: settings.custom,
            isBuiltin: false,
        });
    }
    const entries: IndexedSiteRuleEntry[] = [];
    let order = 0;
    for (const item of merged.values()) {
        if (disabled.has(item.rule.id)) continue;
        entries.push({order, rule: item.rule, pack: item.pack, isBuiltin: item.isBuiltin});
        order += 1;
    }
    return new HostnameSuffixIndex(entries, compileIndexedEntry);
}

/** 仅按当前 URL 命中的规则编译适配器，保持与全量组合一致的覆盖优先级与声明顺序。 */
export function composeSiteAdaptersForUrl(
    builtinPack: SiteRulePack,
    settings: SiteAdaptationSettings,
    url: URL,
): TranslationSiteAdapter[] {
    // 步骤 1：禁用状态直接返回空数组；无自定义规则时直接过滤内置命中结果。
    if (!settings.enabled) return [];
    const disabled = new Set(settings.disabledRuleIds);
    const cacheable = isCacheableRulePack(builtinPack);
    const builtinIndex = getSiteRuleHostIndex(builtinPack);
    const matchedBuiltin = matchIndexedRulesForUrl(builtinIndex, url);
    if (settings.custom.rules.length === 0) {
        const result: TranslationSiteAdapter[] = [];
        for (const entry of matchedBuiltin) {
            if (!disabled.has(entry.rule.id)) result.push(compileBuiltinRule(builtinPack, entry.rule, cacheable));
        }
        return result;
    }
    // 步骤 2：先收集未被停用或被覆盖的内置命中适配器。
    const customIds = new Set(settings.custom.rules.map((rule) => rule.id));
    const ordered = new Map<string, {order: number; adapter: TranslationSiteAdapter}>();
    for (const entry of matchedBuiltin) {
        const id = entry.rule.id;
        if (disabled.has(id) || customIds.has(id)) continue;
        ordered.set(id, {order: entry.index, adapter: compileBuiltinRule(builtinPack, entry.rule, cacheable)});
    }
    // 步骤 3：解析并叠加用户规则命中项，保留同名内置槽位顺序并追加新规则。
    const customIndex = getSiteRuleHostIndex(settings.custom);
    const builtinRuleById = getBuiltinRuleById(builtinPack, cacheable);
    const findBuiltinBase = (id: string): SiteRuleOverrideBase | undefined => {
        const rule = builtinRuleById.get(id);
        return rule && {pack: builtinPack, rule, isBuiltin: true};
    };
    for (const entry of matchIndexedRulesForUrl(customIndex, url)) {
        const id = entry.rule.id;
        if (disabled.has(id)) continue;
        const builtinOrder = builtinIndex.orderById.get(id);
        ordered.set(id, {
            order: builtinOrder ?? builtinPack.rules.length + entry.index,
            adapter: compileCustomRule(settings.custom, resolveSiteRuleOverride(settings.custom, entry.rule, findBuiltinBase)),
        });
    }
    return [...ordered.values()].sort((left, right) => left.order - right.order).map((item) => item.adapter);
}

/** 用户同名规则整条替换，保留内置位置；新增规则按声明顺序追加。 */
export function composeSiteAdapters(builtinPack: SiteRulePack, settings: SiteAdaptationSettings): TranslationSiteAdapter[] {
    const index = createComposedSiteRuleIndex(builtinPack, settings);
    return index.getEntries().map((entry) => index.getOrCompile(entry));
}
