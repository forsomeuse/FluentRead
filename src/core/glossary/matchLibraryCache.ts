/**
 * @file src/core/glossary/matchLibraryCache.ts
 * 文件职责：为规范化后的术语库集合与作用域子集提供 WeakMap 标量镜像缓存，避免重复归一化和重复编译多模式自动机。
 * 主要内容：实现可变术语库标量镜像构造与一致性比对、按冻结/可变状态缓存规范化词库状态，以及按 eligible 库索引组合有界缓存 CompiledMultiMatcher。
 * 模块边界：依赖同目录 model 与 matchAutomaton，不处理范围条件判定、冲突汇总或最终术语排序输出。
 */

import {compileMultiMatcher, type CompiledMultiMatcher} from './matchAutomaton';
import {isDeeplyFrozenGlossaryLibraries, normalizeGlossaryLibraries, type GlossaryEntry, type GlossaryLibrary} from './model';

export interface IndexedLibraryEntry {
    readonly libraryId: string;
    readonly entry: GlossaryEntry;
}

export interface ScopeCompiledMatcher {
    readonly entries: readonly IndexedLibraryEntry[];
    readonly matcher: CompiledMultiMatcher;
}

export interface CachedLibraryState {
    readonly frozen: boolean;
    readonly mirror: readonly unknown[];
    readonly normalized: GlossaryLibrary[];
    readonly scopeMatchers: Map<string, ScopeCompiledMatcher>;
}

const SCOPE_MATCHER_CACHE_LIMIT = 64;
const cachedLibraryStates = new WeakMap<readonly GlossaryLibrary[], CachedLibraryState>();

/** 提取可变术语库数组的扁平标量快照，用于原地修改检测。 */
function buildLibraryMirror(libraries: readonly GlossaryLibrary[]): unknown[] {
    // 步骤 1：记录库总数作为镜像首项。
    const mirror: unknown[] = [libraries.length];
    // 步骤 2：顺序展平每个库的元数据、域名与词条标量字段。
    for (let i = 0; i < libraries.length; i += 1) {
        const lib = libraries[i];
        const domains = Array.isArray(lib?.domains) ? lib.domains : undefined;
        const entries = Array.isArray(lib?.entries) ? lib.entries : undefined;
        const domainsLen = domains ? domains.length : 0;
        const entriesLen = entries ? entries.length : 0;
        mirror.push(lib?.id, lib?.enabled, lib?.sourceLanguage, lib?.targetLanguage, domainsLen);
        if (domains) {
            for (let d = 0; d < domainsLen; d += 1) mirror.push(domains[d]);
        }
        mirror.push(entriesLen);
        if (entries) {
            for (let e = 0; e < entriesLen; e += 1) {
                const entry = entries[e];
                mirror.push(entry?.id, entry?.source, entry?.target, entry?.caseSensitive);
            }
        }
    }
    return mirror;
}

/** 逐字段比对缓存标量镜像与当前可变术语库数组是否完全一致。 */
function mirrorMatchesLibraries(mirror: readonly unknown[], libraries: readonly GlossaryLibrary[]): boolean {
    // 步骤 1：先校验库总数是否一致。
    let cursor = 0;
    if (mirror[cursor++] !== libraries.length) return false;
    // 步骤 2：逐库比对元数据、域名列表与全部词条标量。
    for (let i = 0; i < libraries.length; i += 1) {
        const lib = libraries[i];
        const domains = Array.isArray(lib?.domains) ? lib.domains : undefined;
        const entries = Array.isArray(lib?.entries) ? lib.entries : undefined;
        const domainsLen = domains ? domains.length : 0;
        const entriesLen = entries ? entries.length : 0;
        if (mirror[cursor++] !== lib?.id || mirror[cursor++] !== lib?.enabled
            || mirror[cursor++] !== lib?.sourceLanguage || mirror[cursor++] !== lib?.targetLanguage
            || mirror[cursor++] !== domainsLen) return false;
        if (domains) {
            for (let d = 0; d < domainsLen; d += 1) {
                if (mirror[cursor++] !== domains[d]) return false;
            }
        }
        if (mirror[cursor++] !== entriesLen) return false;
        if (entries) {
            for (let e = 0; e < entriesLen; e += 1) {
                const entry = entries[e];
                if (mirror[cursor++] !== entry?.id || mirror[cursor++] !== entry?.source
                    || mirror[cursor++] !== entry?.target || mirror[cursor++] !== entry?.caseSensitive) return false;
            }
        }
    }
    return true;
}

/** 获取或重建术语库规范化状态缓存（深度冻结对象免镜像比对）。 */
export function getCachedLibraryState(libraries: readonly GlossaryLibrary[]): CachedLibraryState {
    const cached = cachedLibraryStates.get(libraries);
    if (cached && (cached.frozen || mirrorMatchesLibraries(cached.mirror, libraries))) {
        return cached;
    }
    const normalized = normalizeGlossaryLibraries(libraries);
    const frozen = isDeeplyFrozenGlossaryLibraries(libraries);
    const mirror = frozen ? [] : buildLibraryMirror(libraries);
    const state: CachedLibraryState = {frozen, mirror, normalized, scopeMatchers: new Map()};
    cachedLibraryStates.set(libraries, state);
    return state;
}

/** 按符合条件的术语库索引键获取或编译作用域专属多模式匹配器（有界 FIFO 淘汰）。 */
export function getScopeMatcher(
    state: CachedLibraryState,
    eligibleLibraries: readonly GlossaryLibrary[],
    scopeKey: string,
): ScopeCompiledMatcher {
    let compiled = state.scopeMatchers.get(scopeKey);
    if (!compiled) {
        const entries: IndexedLibraryEntry[] = [];
        for (const library of eligibleLibraries) {
            for (const entry of library.entries) {
                entries.push({libraryId: library.id, entry});
            }
        }
        compiled = {
            entries,
            matcher: compileMultiMatcher(entries.map(item => item.entry)),
        };
        if (state.scopeMatchers.size >= SCOPE_MATCHER_CACHE_LIMIT) {
            state.scopeMatchers.delete(state.scopeMatchers.keys().next().value!);
        }
        state.scopeMatchers.set(scopeKey, compiled);
    }
    return compiled;
}
