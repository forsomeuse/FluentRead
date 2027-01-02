/**
 * @file src/core/site-adaptation/selectorAnalysis.ts
 * 文件职责：分析站点适配规则选择器的属性观察依赖、`:has(...)` 关系选择器安全范围锚点，以及属性变更后的最小复验根集合。
 * 主要内容：提供 `getSiteRuleObservedAttributes`、`getSiteAdapterAttributeFilter`、`getSiteRuleHasScopeAnchors`、`getSiteAdapterHasScopeAnchors`、`registerAdapterHasScopeAnchors`、`resolveSiteAdapterHasScopeRoots` 与 `resolveSiteAttributeMutationRoots`，在不可穷举语法或兄弟组合器上保守 fail-closed。
 * 模块边界：位于 `src/core/site-adaptation` 纯分析子层，仅依赖 `getComposedParent` 与类型定义，不执行规则编译、缓存或页面监听。
 */

import {getComposedParent} from '@/src/core/translation/dom';
import type {TranslationSiteAdapter} from '@/src/core/translation/types';
import type {SiteRecipe} from './types';

const adapterHasScopeAnchorsResolver = new WeakMap<TranslationSiteAdapter, () => readonly string[] | null>();

/** 为已编译适配器绑定惰性 `:has(...)` 范围锚点解析器。 */
export function registerAdapterHasScopeAnchors(
    adapter: TranslationSiteAdapter,
    resolver: () => readonly string[] | null,
): void {
    adapterHasScopeAnchorsResolver.set(adapter, resolver);
}

/** 收集单条配方内所有可能影响翻译决策或观察过滤的 CSS 选择器。 */
function collectRecipeSelectors(recipe: SiteRecipe): string[] {
    return [
        ...(recipe.content ?? []).flatMap((content) => content.css),
        ...(recipe.protect ?? []),
        ...(recipe.exclude ?? []),
        ...(recipe.watchIgnore ?? []),
        ...(recipe.forceTranslate ?? []),
        ...(recipe.omit ?? []),
        ...(recipe.literalLabels ?? []),
        ...(recipe.literalTokens ?? []),
    ];
}

/** 只提取 CSS 的属性依赖；无法准确读取的语法使用全属性观察，不猜测其含义。 */
export function getSiteRuleObservedAttributes(recipe: SiteRecipe, attributeDependenciesOnly = false): string[] | null {
    // 步骤 1：初始化默认观察属性集合并汇总配方中全部选择器。
    const attributes = new Set(['id', 'class']);
    if (recipe.literalLabels?.length) attributes.add('data-fr-translation-owned');
    const selectors = collectRecipeSelectors(recipe);
    const structuralPseudos = new Set(['is', 'where', 'not', 'nth-child', 'nth-last-child',
        'nth-of-type', 'nth-last-of-type', 'first-child', 'last-child', 'only-child',
        'first-of-type', 'last-of-type', 'only-of-type', 'empty', 'root', 'scope']);
    if (attributeDependenciesOnly) structuralPseudos.add('has');
    // 仅对纯属性驱动且无反向祖先依赖的状态伪类收敛属性依赖；:checked 与 :has(...) 必须保守退化为全属性观察防漏扫。
    const statePseudoAttributes: Readonly<Record<string, readonly string[]>> = {
        lang: ['lang'],
        dir: ['dir'],
        disabled: ['disabled'],
        enabled: ['disabled'],
        open: ['open'],
        required: ['required'],
        optional: ['required'],
        'read-only': ['readonly', 'contenteditable'],
        'read-write': ['readonly', 'contenteditable'],
        'placeholder-shown': ['placeholder', 'value'],
        'any-link': ['href'],
        link: ['href'],
    };
    // 步骤 2：逐条扫描属性选择器与伪类名称；遇到转义、注释或未知动态伪类时保守返回 null。
    for (const selector of selectors) {
        if (selector.includes('\\') || selector.includes('/*')) return null;
        for (let index = 0; index < selector.length; index += 1) {
            if (selector[index] === '[') {
                const attribute = /^\[\s*([a-zA-Z_][a-zA-Z0-9_-]*)(?:\s*[~|^$*]?=\s*(?:"[^"]*"|'[^']*'|[^\s\]"']+)\s*(?:[isIS]\s*)?)?\s*\]/u.exec(selector.slice(index));
                if (!attribute) return null;
                attributes.add(attribute[1]!.toLowerCase());
                index += attribute[0].length - 1;
            } else if (selector[index] === ']') {
                return null;
            } else if (selector[index] === ':') {
                const pseudo = /^:([a-z-]+)/iu.exec(selector.slice(index));
                if (!pseudo) return null;
                const name = pseudo[1]!.toLowerCase();
                if (name === 'has' && !attributeDependenciesOnly) return null;
                const mapped = statePseudoAttributes[name];
                if (mapped) {
                    mapped.forEach((attribute) => attributes.add(attribute));
                } else if (!structuralPseudos.has(name)) {
                    return null;
                }
                index += pseudo[0].length - 1;
            }
        }
    }
    return [...attributes];
}

/** 合并旧的通用观察范围；任一匹配规则不能穷举属性时保守地取消过滤。 */
export function getSiteAdapterAttributeFilter(
    adapters: readonly TranslationSiteAdapter[],
    defaults: readonly string[] = [],
    attributeDependenciesOnly = false,
): string[] | null {
    const attributes = new Set(defaults);
    for (const adapter of adapters) {
        const observed = attributeDependenciesOnly && adapter.attributeDependencies !== undefined
            ? adapter.attributeDependencies : adapter.observedAttributes;
        if (observed === null) return null;
        observed?.forEach((attribute) => attributes.add(attribute));
    }
    return [...attributes];
}

/** 按顶层逗号切分选择器列表，正确忽略括号、方括号与引号字符串内的逗号。 */
function splitTopLevelSelectors(selector: string): string[] {
    // 步骤 1：维护引号与括弧嵌套深度，仅在顶层遇到逗号时切分片段。
    const parts: string[] = [];
    let start = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let quote: string | null = null;
    for (let i = 0; i < selector.length; i += 1) {
        const ch = selector[i]!;
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '(') parenDepth += 1;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === '[') bracketDepth += 1;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
            parts.push(selector.slice(start, i));
            start = i + 1;
        }
    }
    // 步骤 2：追加末尾残余选择器片段。
    parts.push(selector.slice(start));
    return parts;
}

/** 查找与指定左括号匹配的右括号索引，跳过引号字符串内的括号。 */
function findMatchingCloseParen(text: string, openIndex: number): number {
    let depth = 0;
    let quote: string | null = null;
    for (let i = openIndex; i < text.length; i += 1) {
        const ch = text[i]!;
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '(') depth += 1;
        else if (ch === ')') {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return -1;
}

/** 在引号外大小写不敏感地查找 `:has(` 起始索引，避免误判属性值中的字面量文本。 */
function findUnquotedHasIndex(text: string, fromIndex: number): number {
    let quote: string | null = null;
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]!;
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (i >= fromIndex && ch === ':' && text.slice(i, i + 5).toLowerCase() === ':has(') {
            return i;
        }
    }
    return -1;
}

/** 提取 compound 开头不含伪类的基础锚点（标签、ID、类名与属性），无法安全限定范围时返回空串。 */
function extractCompoundBaseAnchor(compound: string): string {
    // 步骤 1：在方括号与引号之外定位首个伪类冒号位置。
    let end = compound.length;
    let bracketDepth = 0;
    let quote: string | null = null;
    for (let i = 0; i < compound.length; i += 1) {
        const ch = compound[i]!;
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '[') bracketDepth += 1;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === ':' && bracketDepth === 0) {
            end = i;
            break;
        }
    }
    // 步骤 2：去除通配符 `*` 并返回可用于 closest() 的基础锚点。
    const base = compound.slice(0, end).trim();
    return base && base !== '*' ? base : '';
}

/** 扫描单个 complex selector 内顶层复合片段中的 `:has(...)` 锚点；兄弟关系或裸 `:has` 均 fail-closed 返回 false。 */
function collectComplexSelectorHasAnchors(complex: string, anchors: Set<string>): boolean {
    const trimmed = complex.trim();
    if (!trimmed) return true;
    // 步骤 1：按顶层组合器切分复合段，并记录每个复合段紧随其后的组合器。
    const compounds: Array<{text: string; nextCombinator: string}> = [];
    let start = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let quote: string | null = null;
    for (let i = 0; i < trimmed.length; i += 1) {
        const ch = trimmed[i]!;
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '(') parenDepth += 1;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === '[') bracketDepth += 1;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (parenDepth === 0 && bracketDepth === 0 && (ch === ' ' || ch === '\t' || ch === '\n' || ch === '>' || ch === '+' || ch === '~')) {
            const text = trimmed.slice(start, i).trim();
            let combinator = ch;
            let cursor = i + 1;
            while (cursor < trimmed.length) {
                const next = trimmed[cursor]!;
                if (next === ' ' || next === '\t' || next === '\n') {
                    cursor += 1;
                } else if (next === '>' || next === '+' || next === '~') {
                    combinator = next;
                    cursor += 1;
                } else {
                    break;
                }
            }
            compounds.push({text, nextCombinator: combinator});
            start = cursor;
            i = cursor - 1;
        }
    }
    compounds.push({text: trimmed.slice(start).trim(), nextCombinator: ''});

    // 步骤 2：逐段检查引号外的 `:has(...)`，排除兄弟组合器与无安全基础锚点的情况。
    for (let idx = 0; idx < compounds.length; idx += 1) {
        const {text, nextCombinator} = compounds[idx]!;
        let hasPos = findUnquotedHasIndex(text, 0);
        if (hasPos < 0) continue;
        // :has(...) 后紧跟兄弟组合器（+ / ~）会向后影响兄弟节点，保守回退整文档。
        if (nextCombinator === '+' || nextCombinator === '~') return false;
        const base = extractCompoundBaseAnchor(text);
        if (!base) return false;
        while (hasPos >= 0) {
            const openParen = hasPos + 4;
            const closeParen = findMatchingCloseParen(text, openParen);
            if (closeParen < 0) return false;
            const inner = text.slice(openParen + 1, closeParen).trim();
            // 相对兄弟 :has(+ ...) / :has(~ ...) 会反向影响前驱兄弟，保守回退整文档。
            for (const branch of splitTopLevelSelectors(inner)) {
                const trimmedBranch = branch.trim();
                if (trimmedBranch.startsWith('+') || trimmedBranch.startsWith('~')) return false;
            }
            hasPos = findUnquotedHasIndex(text, closeParen + 1);
        }
        anchors.add(base);
    }
    return true;
}

/**
 * 保守提取规则中所有 `:has(...)` 的祖先范围锚点；
 * 若规则属性依赖不可穷举（如 `:checked`、转义、注释、动态伪类），或任一 `:has(...)` 涉及兄弟组合器/裸 `:has`，返回 null（回退整文档）。
 */
export function getSiteRuleHasScopeAnchors(recipe: SiteRecipe): string[] | null {
    // 步骤 1：先确认排除 `:has` 后的属性依赖可穷举。
    if (getSiteRuleObservedAttributes(recipe, true) === null) return null;
    // 步骤 2：遍历全部含引号外 `:has(` 的选择器并收集祖先锚点。
    const selectors = collectRecipeSelectors(recipe);
    const anchors = new Set<string>();
    for (const selector of selectors) {
        if (findUnquotedHasIndex(selector, 0) < 0) continue;
        for (const complex of splitTopLevelSelectors(selector)) {
            if (!collectComplexSelectorHasAnchors(complex, anchors)) return null;
        }
    }
    return [...anchors];
}

/**
 * 合并适配器的 `:has(...)` 范围锚点：
 * - 不存在广域规则（observedAttributes 均非 null）时返回空数组；
 * - 任一广域适配器属性依赖不可穷举或无法提取安全锚点时 fail-closed 返回 null。
 */
export function getSiteAdapterHasScopeAnchors(adapters: readonly TranslationSiteAdapter[]): string[] | null {
    const anchors = new Set<string>();
    for (const adapter of adapters) {
        if (adapter.observedAttributes !== null) continue;
        if (adapter.attributeDependencies === null) return null;
        const resolver = adapterHasScopeAnchorsResolver.get(adapter);
        if (!resolver) return null;
        const resolved = resolver();
        if (resolved === null) return null;
        for (const anchor of resolved) anchors.add(anchor);
    }
    return [...anchors];
}

/** 沿祖先链向上查找最外层匹配指定选择器的容器元素；非法选择器安全返回 null。 */
function outermostClosestAnchor(element: Element, selector: string): Element | null {
    let top: Element | null = null;
    try {
        top = element.closest(selector);
        while (top?.parentElement) {
            const higher = top.parentElement.closest(selector);
            if (!higher) break;
            top = higher;
        }
    } catch {
        return null;
    }
    return top;
}

/** 将 `:has()` 关系选择器的属性变更复验收敛到最外层匹配锚点；未命中时回退至父元素或自身。 */
export function resolveSiteAdapterHasScopeRoots(mutationElement: Element, anchors: readonly string[]): Element[] {
    const roots: Element[] = [];
    for (const anchor of anchors) {
        const matched = outermostClosestAnchor(mutationElement, anchor);
        if (matched && !roots.includes(matched)) roots.push(matched);
    }
    return roots.length > 0 ? roots : [getComposedParent(mutationElement) ?? mutationElement];
}

/** 计算站点属性变更后需要复验的最小安全子树根集合。 */
export function resolveSiteAttributeMutationRoots(
    mutationElement: Element,
    siteAttributes: readonly string[] | null,
    hasScopeAnchors: readonly string[] | null,
    fallbackDocumentRoot: Element,
): Element[] {
    if (siteAttributes !== null) return [getComposedParent(mutationElement) ?? mutationElement];
    if (hasScopeAnchors === null) return [fallbackDocumentRoot];
    return resolveSiteAdapterHasScopeRoots(mutationElement, hasScopeAnchors);
}
