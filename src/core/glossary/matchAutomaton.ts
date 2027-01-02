/**
 * @file src/core/glossary/matchAutomaton.ts
 * 文件职责：实现术语多模式单遍 Aho-Corasick 自动机、Unicode 词边界判定与非 ASCII 折叠召回复核机制。
 * 主要内容：提供 ASCII/CJK 码点词边界检查、代理对前后字符读取、正则转义、搜索文本预处理、大小写敏感/简单折叠/全折叠三路自动机构建与单遍扫描、粘性正则复核以及条目数组级 WeakMap 缓存。
 * 模块边界：仅依赖 shared/text/ascii 纯工具，不处理术语库范围筛选、配置镜像缓存或最长不重叠结果挑选。
 */

import {isAsciiText} from '@/src/shared/text/ascii';
import {
    codePointAtIndex,
    codePointBefore,
    escapeRegExpSource,
    hasValidTermBoundaries,
    isTrailingTermSymbol,
    isWordCharacter,
} from './matchBoundaries';

export {
    codePointAtIndex,
    codePointBefore,
    escapeRegExpSource,
    hasValidTermBoundaries,
    isTrailingTermSymbol,
    isWordCharacter,
};

export interface PreparedSearchText {
    readonly text: string;
    readonly hasAsciiFoldUnicode: boolean;
    lower?: string;
}

interface AcOutput {
    readonly id: number;
    readonly length: number;
    readonly firstIsWord: boolean;
    readonly lastIsWord: boolean;
    readonly lastIsSymbol: boolean;
}

interface AcNode {
    readonly next: Map<number, number>;
    singleCode: number;
    singleNext: number;
    fail: number;
    link: number;
    readonly outputs: AcOutput[];
}

export interface AcAutomaton {
    readonly nodes: readonly AcNode[];
    readonly rootAscii: Int32Array;
    readonly rootNonAsciiMask: Uint8Array;
}

export interface TermBoundary {
    readonly firstIsWord: boolean;
    readonly lastIsWord: boolean;
    readonly lastIsSymbol: boolean;
}

/** 折叠自动机仅在首次需要时构建；null 表示没有对应词条。 */
interface LazyFoldedIndex {
    readonly ids: readonly number[];
    automaton?: AcAutomaton | null;
}

export interface CompiledMultiMatcher {
    readonly sensitiveNodes: AcAutomaton | null;
    readonly insensitiveNodes: AcAutomaton | null;
    readonly sources: readonly string[];
    readonly caseSensitives: readonly boolean[];
    readonly boundaries: readonly (TermBoundary | null)[];
    /** 全部不区分大小写词条；简单小写折叠不能覆盖正文（ſ、K、İ 等）时整套改走折叠自动机。 */
    readonly foldedAll: LazyFoldedIndex;
    /** 非 ASCII/CJK 的不区分大小写词条；简单折叠可覆盖正文时仅这部分需要折叠自动机。 */
    readonly foldedFallback: LazyFoldedIndex;
    readonly stickyPatterns: (RegExp | undefined)[];
}

// ASCII 与 CJK 字符的简单小写折叠与 UTF-16 偏移严格一一对应（排除 ſ/K 折叠由 hasAsciiFoldUnicode 守卫）。
const SIMPLE_FOLD_SAFE_PATTERN = /^[\x00-\x7f\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]+$/u;
const FOLD_KEY_CACHE_LIMIT = 4096;
const foldKeyCache = new Map<string, string>();
const cachedEntryMatchers = new WeakMap<readonly {source: string; caseSensitive: boolean}[], {
    readonly frozen: boolean;
    readonly sources: readonly string[];
    readonly caseSensitives: readonly boolean[];
    readonly matcher: CompiledMultiMatcher;
}>();

/** 预处理搜索正文，记录是否存在会在 `/iu` 下折叠到 ASCII 的特殊码点（ſ、K）。 */
export function prepareSearchText(text: string): PreparedSearchText {
    return {text, hasAsciiFoldUnicode: text.includes('\u017f') || text.includes('\u212a')};
}

/** 构建带 ASCII 根直达表、非 ASCII 位掩码与单边压缩的 Aho-Corasick 自动机。 */
function buildAcAutomaton(patterns: readonly {id: number; pattern: string; firstIsWord: boolean; lastIsWord: boolean; lastIsSymbol: boolean}[]): AcAutomaton {
    // 步骤 1：将全部模式串插入 Trie 并在终止节点挂接输出元信息。
    const nodes: AcNode[] = [{next: new Map(), singleCode: -1, singleNext: 0, fail: 0, link: 0, outputs: []}];
    for (const item of patterns) {
        let state = 0;
        const {pattern} = item;
        for (let i = 0; i < pattern.length; i += 1) {
            const code = pattern.charCodeAt(i);
            let next = nodes[state]!.next.get(code);
            if (next === undefined) {
                next = nodes.length;
                nodes[state]!.next.set(code, next);
                nodes.push({next: new Map(), singleCode: -1, singleNext: 0, fail: 0, link: 0, outputs: []});
            }
            state = next;
        }
        nodes[state]!.outputs.push({
            id: item.id,
            length: pattern.length,
            firstIsWord: item.firstIsWord,
            lastIsWord: item.lastIsWord,
            lastIsSymbol: item.lastIsSymbol,
        });
    }
    // 步骤 2：初始化根节点 ASCII 直达数组与非 ASCII 首码哈希掩码，压入首层队列。
    const queue: number[] = [];
    const rootAscii = new Int32Array(128);
    const rootNonAsciiMask = new Uint8Array(64);
    for (const [code, child] of nodes[0]!.next) {
        queue.push(child);
        if (code < 128) rootAscii[code] = child;
        else rootNonAsciiMask[code & 63] = 1;
    }
    // 步骤 3：BFS 计算 failure 指针、输出链表（dictionary link）与单边快速跳转字段。
    for (let head = 0; head < queue.length; head += 1) {
        const state = queue[head]!;
        const stateNode = nodes[state]!;
        if (stateNode.next.size === 1) {
            const [singleCode, singleNext] = stateNode.next.entries().next().value!;
            stateNode.singleCode = singleCode;
            stateNode.singleNext = singleNext;
        }
        for (const [code, child] of stateNode.next) {
            queue.push(child);
            let fallback = stateNode.fail;
            while (fallback !== 0 && !nodes[fallback]!.next.has(code)) fallback = nodes[fallback]!.fail;
            const failState = nodes[fallback]!.next.get(code) ?? 0;
            const childNode = nodes[child]!;
            childNode.fail = failState;
            childNode.link = nodes[failState]!.outputs.length ? failState : nodes[failState]!.link;
        }
    }
    return {nodes, rootAscii, rootNonAsciiMask};
}

/** 将术语条目集合编译为敏感/简单折叠/惰性全折叠三路多模式匹配器。 */
export function compileMultiMatcher(entries: readonly {source: string; caseSensitive: boolean}[]): CompiledMultiMatcher {
    // 步骤 1：按大小写敏感与简单小写折叠安全性对词条分类并预计算词边界。
    const sensitivePatterns: Array<{id: number; pattern: string} & TermBoundary> = [];
    const insensitivePatterns: Array<{id: number; pattern: string} & TermBoundary> = [];
    const insensitiveIds: number[] = [];
    const regexFallbackIds: number[] = [];
    const sources: string[] = [];
    const caseSensitives: boolean[] = [];
    const boundaries: Array<TermBoundary | null> = [];

    for (let id = 0; id < entries.length; id += 1) {
        const {source, caseSensitive} = entries[id]!;
        sources.push(source);
        caseSensitives.push(caseSensitive);
        if (!source) {
            boundaries.push(null);
            continue;
        }
        const firstIsWord = isWordCharacter(codePointAtIndex(source, 0));
        const lastChar = codePointBefore(source, source.length);
        const boundary = {
            firstIsWord,
            lastIsWord: isWordCharacter(lastChar),
            lastIsSymbol: firstIsWord && isTrailingTermSymbol(lastChar),
        };
        boundaries.push(boundary);
        if (caseSensitive) {
            sensitivePatterns.push({id, pattern: source, ...boundary});
        } else if (SIMPLE_FOLD_SAFE_PATTERN.test(source)) {
            insensitivePatterns.push({id, pattern: source.toLowerCase(), ...boundary});
            insensitiveIds.push(id);
        } else {
            regexFallbackIds.push(id);
        }
    }
    // 步骤 2：构建主自动机并延迟准备折叠索引。
    return {
        sensitiveNodes: sensitivePatterns.length ? buildAcAutomaton(sensitivePatterns) : null,
        insensitiveNodes: insensitivePatterns.length ? buildAcAutomaton(insensitivePatterns) : null,
        sources,
        caseSensitives,
        boundaries,
        foldedAll: {ids: [...insensitiveIds, ...regexFallbackIds]},
        foldedFallback: {ids: regexFallbackIds},
        stickyPatterns: [],
    };
}

function isSingleCodePointText(text: string): boolean {
    return text.length === 1 || (text.length === 2 && text.codePointAt(0)! > 0xffff);
}

/**
 * 逐码点折叠键：先尝试单码点大写再转小写，使 ſ→s、K→k、ς→σ、ẞ→ß 与 /iu 的简单折叠落在同一键上。
 * 键只用于召回候选（可能略多于正则），UTF-16 长度必须与原字符一致，保证折叠正文与原文偏移一一对应。
 */
function foldCodePointKey(character: string): string {
    // 步骤 1：优先复用有界单码点折叠缓存。
    const cached = foldKeyCache.get(character);
    if (cached !== undefined) return cached;
    // 步骤 2：执行单码点大写→小写归一化，仅当 UTF-16 长度不变时采纳折叠键。
    const upper = character.toUpperCase();
    const base = isSingleCodePointText(upper) ? upper : character;
    const lower = base.toLowerCase();
    const candidate = isSingleCodePointText(lower) ? lower : base;
    const key = candidate.length === character.length ? candidate : character;
    if (foldKeyCache.size >= FOLD_KEY_CACHE_LIMIT) foldKeyCache.clear();
    foldKeyCache.set(character, key);
    return key;
}

/** 将文本转换为保持 UTF-16 长度一致的折叠搜索串。 */
function foldSearchText(text: string): string {
    if (isAsciiText(text)) return text.toLowerCase();
    let folded = '';
    for (const character of text) folded += foldCodePointKey(character);
    return folded;
}

/** 惰性构建折叠自动机（无对应词条时缓存为 null）。 */
function getFoldedAutomaton(matcher: CompiledMultiMatcher, index: LazyFoldedIndex): AcAutomaton | null {
    if (index.automaton === undefined) {
        index.automaton = index.ids.length
            ? buildAcAutomaton(index.ids.map(id => ({
                id,
                pattern: foldSearchText(matcher.sources[id]!),
                ...matcher.boundaries[id]!,
            })))
            : null;
    }
    return index.automaton;
}

/** 折叠键召回的候选必须通过粘性正则（/iuy）在起点精确复核，结果与逐词条 /iu 扫描一致。 */
function confirmFoldedCandidate(matcher: CompiledMultiMatcher, id: number, text: string, start: number): boolean {
    const sticky = matcher.stickyPatterns[id] ??= new RegExp(escapeRegExpSource(matcher.sources[id]!), 'iuy');
    sticky.lastIndex = start;
    return sticky.test(text);
}

/** 使用折叠自动机召回候选并通过粘性正则复核后回调记录命中。 */
function scanFoldedTerms(
    prepared: PreparedSearchText,
    matcher: CompiledMultiMatcher,
    index: LazyFoldedIndex,
    record: (id: number, start: number, end: number) => void,
): void {
    const automaton = getFoldedAutomaton(matcher, index);
    if (!automaton) return;
    const {text} = prepared;
    runAcScan(automaton, text, foldSearchText(text), (id, start, end) => {
        if (confirmFoldedCandidate(matcher, id, text, start)) record(id, start, end);
    });
}

/** 在扫描串上运行 Aho-Corasick 自动机，并在原文上复核词边界后上报全部命中区间。 */
function runAcScan(
    automaton: AcAutomaton,
    originalText: string,
    scanText: string,
    record: (id: number, start: number, end: number) => void,
): void {
    // 步骤 1：解构自动机转移表并从根状态开始单遍扫描。
    const {nodes, rootAscii, rootNonAsciiMask} = automaton;
    const rootNext = nodes[0]!.next;
    let state = 0;
    const length = scanText.length;
    for (let i = 0; i < length; i += 1) {
        const code = scanText.charCodeAt(i);
        // 步骤 2：依据根直达表、单边快速跳转或 failure 链推进当前状态。
        if (state === 0) {
            if (code < 128) state = rootAscii[code]!;
            else if (rootNonAsciiMask[code & 63]) state = rootNext.get(code) ?? 0;
        } else {
            let cur = nodes[state]!;
            let next = cur.singleCode >= 0
                ? (code === cur.singleCode ? cur.singleNext : undefined)
                : cur.next.get(code);
            while (next === undefined) {
                state = cur.fail;
                if (state === 0) {
                    next = code < 128
                        ? rootAscii[code]!
                        : (rootNonAsciiMask[code & 63] ? rootNext.get(code) ?? 0 : 0);
                    break;
                }
                cur = nodes[state]!;
                next = cur.singleCode >= 0
                    ? (code === cur.singleCode ? cur.singleNext : undefined)
                    : cur.next.get(code);
            }
            state = next;
        }
        // 步骤 3：沿输出链表遍历当前位置结束的全部候选词条并核验原文边界。
        const node = nodes[state]!;
        let outState = node.outputs.length ? state : node.link;
        while (outState !== 0) {
            const outputs = nodes[outState]!.outputs;
            for (let k = 0; k < outputs.length; k += 1) {
                const output = outputs[k]!;
                const start = i + 1 - output.length;
                const end = i + 1;
                if (hasValidTermBoundaries(originalText, start, end, output.firstIsWord, output.lastIsWord, output.lastIsSymbol)) {
                    record(output.id, start, end);
                }
            }
            outState = nodes[outState]!.link;
        }
    }
}

/** 联合运行大小写敏感、简单折叠与惰性全折叠自动机，收集全部命中区间列表。 */
export function collectMultiMatches(
    prepared: PreparedSearchText,
    matcher: CompiledMultiMatcher,
): Map<number, number[]> {
    // 步骤 1：准备扁平 `[start, end, ...]` 命中收集器并执行大小写敏感扫描。
    const hits = new Map<number, number[]>();
    const record = (id: number, start: number, end: number) => {
        const list = hits.get(id);
        if (list) list.push(start, end);
        else hits.set(id, [start, end]);
    };
    if (matcher.sensitiveNodes) {
        runAcScan(matcher.sensitiveNodes, prepared.text, prepared.text, record);
    }
    // 步骤 2：判断是否可安全使用简单小写折叠自动机覆盖正文。
    let simpleFoldCoversText = false;
    if (matcher.insensitiveNodes) {
        prepared.lower ??= prepared.text.toLowerCase();
        simpleFoldCoversText = !prepared.hasAsciiFoldUnicode && prepared.lower.length === prepared.text.length;
        if (simpleFoldCoversText) runAcScan(matcher.insensitiveNodes, prepared.text, prepared.lower, record);
    }
    // 步骤 3：简单小写折叠不能覆盖正文时，全部不区分大小写词条改走折叠自动机；否则仅扫描回退集。
    const needsFullFold = matcher.insensitiveNodes !== null && !simpleFoldCoversText;
    scanFoldedTerms(prepared, matcher, needsFullFold ? matcher.foldedAll : matcher.foldedFallback, record);
    return hits;
}

/** 基于 WeakMap 缓存条目数组的编译匹配器；可变数组通过逐项对比 source/caseSensitive 保证即时失效。 */
export function getCachedEntryMatcher(entries: readonly {source: string; caseSensitive: boolean}[]): CompiledMultiMatcher {
    // 步骤 1：命中缓存且为冻结快照或标量字段完全一致时直接复用。
    const cached = cachedEntryMatchers.get(entries);
    if (cached) {
        if (cached.frozen) return cached.matcher;
        if (cached.sources.length === entries.length) {
            let same = true;
            for (let i = 0; i < entries.length; i += 1) {
                if (entries[i]!.source !== cached.sources[i] || entries[i]!.caseSensitive !== cached.caseSensitives[i]) {
                    same = false;
                    break;
                }
            }
            if (same) return cached.matcher;
        }
    }
    // 步骤 2：重新编译并按深度冻结状态写入 WeakMap 缓存。
    const frozen = Object.isFrozen(entries) && entries.every(entry => Object.isFrozen(entry));
    const matcher = compileMultiMatcher(entries);
    cachedEntryMatchers.set(entries, {
        frozen,
        sources: matcher.sources,
        caseSensitives: matcher.caseSensitives,
        matcher,
    });
    return matcher;
}
