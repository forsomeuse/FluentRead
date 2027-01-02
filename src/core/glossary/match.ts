/**
 * @file src/core/glossary/match.ts
 * 文件职责：提供术语匹配引擎的统一入口，组合范围判定、多模式自动机、规范化缓存与单条正则回退路径，输出不重叠命中与译名冲突。
 * 主要内容：重新导出作用域判定接口与类型；实现有界 LRU 单条正则扫描、二分最长不重叠区间筛选 findGlossaryMatches，以及面向翻译请求的 resolveGlossaryEntries 与 resolveGlossary。
 * 模块边界：属于纯匹配算法门面，不读取配置、不构建提示词、不进行翻译后的字符串替换；供本地预览与请求术语保护共用。
 */

import {isAsciiText} from '@/src/shared/text/ascii';
import {
    codePointAtIndex,
    codePointBefore,
    collectMultiMatches,
    escapeRegExpSource,
    getCachedEntryMatcher,
    hasValidTermBoundaries,
    isTrailingTermSymbol,
    isWordCharacter,
    prepareSearchText,
    type PreparedSearchText,
} from './matchAutomaton';
import {getCachedLibraryState, getScopeMatcher} from './matchLibraryCache';
import {getScopeReasonPrepared, prepareScopeContext, type GlossaryContext} from './matchScope';
import {type GlossaryLibrary} from './model';

export {getGlossaryScopeReason, glossarySourcesOverlap, type GlossaryContext} from './matchScope';

export interface GlossaryTerm { source: string; target: string }
export interface GlossaryConflict {
    source: string;
    keptTarget: string;
    ignoredTarget: string;
    libraryId: string;
    entryId: string;
}

interface CompiledTermPattern {
    readonly source: string;
    readonly caseSensitive: boolean;
    readonly pattern: RegExp;
    readonly asciiOnly: boolean;
    readonly lower: string;
    readonly firstIsWord: boolean;
    readonly lastIsWord: boolean;
    readonly lastIsSymbol: boolean;
}

type GlossaryRange = {start: number; end: number};

const COMPILED_PATTERN_CACHE_LIMIT = 512;
const MULTI_MATCHER_THRESHOLD = 8;
const compiledPatternCache = new Map<string, CompiledTermPattern>();

/** 获取或编译单术语正则表达式及边界元数据（维护有界 LRU 缓存）。 */
function getCompiledTermPattern(source: string, caseSensitive: boolean): CompiledTermPattern {
    // 步骤 1：查缓存并在命中时续期 LRU 顺序。
    const key = `${caseSensitive ? '1' : '0'}\0${source}`;
    const cached = compiledPatternCache.get(key);
    if (cached) {
        compiledPatternCache.delete(key);
        compiledPatternCache.set(key, cached);
        return cached;
    }
    // 步骤 2：编译正则并预计算首尾字符的词边界/尾部符号标志。
    const needle = escapeRegExpSource(source);
    const asciiOnly = isAsciiText(source);
    const firstIsWord = isWordCharacter(codePointAtIndex(source, 0));
    const lastChar = codePointBefore(source, source.length);
    const compiled: CompiledTermPattern = {
        source,
        caseSensitive,
        pattern: new RegExp(needle, caseSensitive ? 'gu' : 'giu'),
        asciiOnly,
        lower: asciiOnly && !caseSensitive ? source.toLowerCase() : '',
        firstIsWord,
        lastIsWord: isWordCharacter(lastChar),
        lastIsSymbol: firstIsWord && isTrailingTermSymbol(lastChar),
    };
    // 步骤 3：超出缓存上限时淘汰最久未用项。
    if (compiledPatternCache.size >= COMPILED_PATTERN_CACHE_LIMIT) {
        compiledPatternCache.delete(compiledPatternCache.keys().next().value!);
    }
    compiledPatternCache.set(key, compiled);
    return compiled;
}

/** 快速子串预筛，判断预处理文本是否有可能命中指定编译术语。 */
function mayContainTerm(prepared: PreparedSearchText, compiled: CompiledTermPattern): boolean {
    if (compiled.caseSensitive) return prepared.text.includes(compiled.source);
    if (compiled.asciiOnly && !prepared.hasAsciiFoldUnicode) {
        prepared.lower ??= prepared.text.toLowerCase();
        return prepared.lower.includes(compiled.lower);
    }
    return true;
}

/** 回调可从已占用范围之后继续，避免一次无效命中消耗后续可用的重叠命中。 */
function scanGlossaryRanges(
    prepared: PreparedSearchText,
    source: string,
    caseSensitive: boolean,
    accept: (range: GlossaryRange) => number | void,
): void {
    // 步骤 1：空词条或预筛未命中时立即返回。
    if (!source) return;
    const compiled = getCompiledTermPattern(source, caseSensitive);
    if (!mayContainTerm(prepared, compiled)) return;
    // 步骤 2：逐次执行正则并验证词边界，按回调返回偏移决定下次扫描起点。
    const {text} = prepared;
    const {pattern, firstIsWord, lastIsWord, lastIsSymbol} = compiled;
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) {
        const start = match.index;
        const end = start + match[0].length;
        if (hasValidTermBoundaries(text, start, end, firstIsWord, lastIsWord, lastIsSymbol)) {
            pattern.lastIndex = accept({start, end}) ?? end;
        } else pattern.lastIndex = start + codePointAtIndex(text, start).length;
    }
}

/** 二分查找首个结束位置大于 `start` 的已占用区间下标。 */
function findOccupiedInsertIndex(occupied: readonly GlossaryRange[], start: number): number {
    let low = 0;
    let high = occupied.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (occupied[mid]!.end <= start) low = mid + 1;
        else high = mid;
    }
    return low;
}

/** 按调用方给定的优先级顺序（通常长词优先）筛选互不重叠的命中区间并按起点升序返回。 */
function selectLongestNonOverlappingMatches<T extends {source: string}>(
    hits: ReadonlyMap<number, readonly number[]>,
    orderedIds: readonly number[],
    getEntry: (id: number) => T,
): Array<{start: number; end: number; entry: T}> {
    const occupied: GlossaryRange[] = [];
    const matches: {start: number; end: number; entry: T}[] = [];
    for (const id of orderedIds) {
        const ranges = hits.get(id)!;
        const entry = getEntry(id);
        for (let i = 0; i < ranges.length; i += 2) {
            const start = ranges[i]!;
            const end = ranges[i + 1]!;
            const index = findOccupiedInsertIndex(occupied, start);
            if (index < occupied.length && occupied[index]!.start < end) continue;
            occupied.splice(index, 0, {start, end});
            matches.push({start, end, entry});
        }
    }
    return matches.length > 1 ? matches.sort((a, b) => a.start - b.start) : matches;
}

/** 先占用长短语，预览和实际保护共用完全相同的不重叠范围。 */
export function findGlossaryMatches<T extends {source: string; target: string; caseSensitive: boolean}>(text: string, entries: readonly T[]) {
    if (!entries.length) return [];
    // 步骤 1：预处理正文；词条数量达到阈值时切换多模式自动机单遍扫描。
    const prepared = prepareSearchText(text);
    if (entries.length >= MULTI_MATCHER_THRESHOLD) {
        const matcher = getCachedEntryMatcher(entries);
        const hits = collectMultiMatches(prepared, matcher);
        if (!hits.size) return [];
        const matchedIds = [...hits.keys()].sort((a, b) => entries[b]!.source.length - entries[a]!.source.length || a - b);
        return selectLongestNonOverlappingMatches(hits, matchedIds, id => entries[id]!);
    }
    // 步骤 2：少量词条直接按长度降序走单条正则扫描并跳过已占用重叠区间。
    const ordered = entries.length > 1 ? [...entries].sort((a, b) => b.source.length - a.source.length) : entries;
    const occupied: GlossaryRange[] = [];
    const matches: {start: number; end: number; entry: T}[] = [];
    for (const entry of ordered) {
        scanGlossaryRanges(prepared, entry.source, entry.caseSensitive, range => {
            const index = findOccupiedInsertIndex(occupied, range.start);
            if (index < occupied.length && occupied[index]!.start < range.end) {
                return occupied[index]!.end;
            }
            occupied.splice(index, 0, range);
            matches.push({...range, entry});
        });
    }
    return matches.length > 1 ? matches.sort((a, b) => a.start - b.start) : matches;
}

/** 解析当前上下文中真正命中且经冲突仲裁与长词不重叠筛选后的术语条目列表。 */
export function resolveGlossaryEntries(libraries: readonly GlossaryLibrary[], context: GlossaryContext): {
    terms: {source: string; target: string; caseSensitive: boolean}[]; conflicts: GlossaryConflict[];
} {
    // 步骤 1：归一化请求正文与作用域上下文，筛选符合条件的术语库。
    // 配置词条可以清洗；请求正文只比较规范写法，不能删除中间字符后制造虚假的术语命中。
    const preparedTexts = (Array.isArray(context.text) ? context.text : [context.text])
        .map(text => prepareSearchText(typeof text === 'string' ? (isAsciiText(text) ? text : text.normalize('NFC')) : ''));
    const scope = prepareScopeContext(context);
    const libraryState = getCachedLibraryState(libraries);
    const eligibleLibraries: GlossaryLibrary[] = [];
    const eligibleIndices: number[] = [];
    for (let i = 0; i < libraryState.normalized.length; i += 1) {
        const library = libraryState.normalized[i]!;
        if (getScopeReasonPrepared(library, scope, true) === 'eligible') {
            eligibleLibraries.push(library);
            eligibleIndices.push(i);
        }
    }
    if (!eligibleLibraries.length) return {terms: [], conflicts: []};

    // 步骤 2：获取作用域自动机并对全部请求文本执行单遍多模式匹配。
    const scopeKey = eligibleIndices.join(',');
    const scopeMatcher = getScopeMatcher(libraryState, eligibleLibraries, scopeKey);
    const perTextHits = preparedTexts.map(prepared => collectMultiMatches(prepared, scopeMatcher.matcher));

    const matchedIdsSet = new Set<number>();
    for (const hits of perTextHits) {
        for (const id of hits.keys()) matchedIdsSet.add(id);
    }
    if (!matchedIdsSet.size) return {terms: [], conflicts: []};

    // 步骤 3：按词库与条目声明顺序去重并记录固定译名冲突。
    const matchedIds = [...matchedIdsSet].sort((a, b) => a - b);
    const chosen: Array<{id: number; term: GlossaryTerm; caseSensitive: boolean}> = [];
    const exactSources = new Map<string, number>();
    const foldedSources = new Map<string, number>();
    const insensitiveSources = new Map<string, number>();
    const conflicts: GlossaryConflict[] = [];

    for (const id of matchedIds) {
        const {libraryId, entry} = scopeMatcher.entries[id]!;
        const term = {source: entry.source, target: entry.target};
        const folded = entry.source.toLowerCase();
        const previousIndex = entry.caseSensitive
            ? exactSources.get(entry.source) ?? insensitiveSources.get(folded)
            : foldedSources.get(folded);
        const previous = previousIndex === undefined ? undefined : chosen[previousIndex];
        if (previous) {
            if (previous.term.target !== term.target) {
                conflicts.push({
                    source: entry.source,
                    keptTarget: previous.term.target || previous.term.source,
                    ignoredTarget: term.target || term.source,
                    libraryId,
                    entryId: entry.id,
                });
            }
        } else {
            const index = chosen.length;
            chosen.push({id, term, caseSensitive: entry.caseSensitive});
            exactSources.set(entry.source, index);
            if (!foldedSources.has(folded)) foldedSources.set(folded, index);
            if (!entry.caseSensitive) insensitiveSources.set(folded, index);
        }
    }

    // 步骤 4：逐段按长词优先执行不重叠筛选，仅保留实际生效的术语并按长度降序返回。
    const candidatesById = new Map<number, {source: string; target: string; caseSensitive: boolean}>();
    const candidates: Array<{source: string; target: string; caseSensitive: boolean}> = [];
    for (const item of chosen) {
        const candidate = {...item.term, caseSensitive: item.caseSensitive};
        candidatesById.set(item.id, candidate);
        candidates.push(candidate);
    }

    const usedCandidates = new Set<{source: string; target: string; caseSensitive: boolean}>();
    for (let t = 0; t < preparedTexts.length; t += 1) {
        const hits = perTextHits[t]!;
        if (!hits.size) continue;
        const survivingIds: number[] = [];
        for (const item of chosen) {
            if (hits.has(item.id)) survivingIds.push(item.id);
        }
        if (!survivingIds.length) continue;
        survivingIds.sort((a, b) => candidatesById.get(b)!.source.length - candidatesById.get(a)!.source.length || a - b);
        const selected = selectLongestNonOverlappingMatches(
            hits,
            survivingIds,
            id => candidatesById.get(id)!,
        );
        for (const match of selected) usedCandidates.add(match.entry);
    }

    return {
        terms: candidates.filter(term => usedCandidates.has(term)).sort((a, b) => b.source.length - a.source.length),
        conflicts,
    };
}

/** 解析当前上下文生效的术语对（空目标自动回退为保留原文）及冲突列表。 */
export function resolveGlossary(libraries: readonly GlossaryLibrary[], context: GlossaryContext): {
    terms: GlossaryTerm[]; conflicts: GlossaryConflict[];
} {
    const result = resolveGlossaryEntries(libraries, context);
    return {terms: result.terms.map(({source, target}) => ({source, target: target || source})), conflicts: result.conflicts};
}
