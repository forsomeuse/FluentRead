/**
 * @file src/core/privacy/detectTrie.ts
 * 文件职责：实现隐私保护自定义敏感词列表的 Aho-Corasick 自动机编译、WeakMap 缓存与单遍扫描匹配。
 * 主要内容：按 UTF-16 码元建立与 JS 字符串偏移一致的 Trie 与失败指针表，使用单边压缩和 ASCII/非 ASCII 首字符位掩码加速未命中路径，并在回调中输出每个命中的起止偏移。
 * 模块边界：位于 src/core/privacy 内部层，仅单向依赖同目录 policy.ts 的归一化函数，不执行正则规则、不持久化词条或访问浏览器 API。
 */

import {normalizePrivacyTerms} from './policy';

interface TrieNode {
    next: Map<number, number>;
    singleCode: number;
    singleNext: number;
    fail: number;
    longest: number;
}

export interface CompiledPrivacyTrie {
    nodes: TrieNode[];
    rootAscii: Int32Array;
    rootNonAsciiMask: Uint8Array;
}

interface CachedTrieEntry {
    frozen: boolean;
    snapshot: readonly string[];
    trie: CompiledPrivacyTrie | undefined;
}

const compiledTrieByInput = new WeakMap<readonly string[], CachedTrieEntry>();

/** 逐项比较两个字符串数组内容是否完全一致。 */
function sameStringList(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
        if (left[index] !== right[index]) return false;
    }
    return true;
}

/** 将归一化后的自定义词条编译为单边压缩的 Aho-Corasick 自动机。 */
function compileTerms(terms: readonly string[]): CompiledPrivacyTrie {
    // 步骤 1：按 UTF-16 码元插入所有词条，保持与 JS 字符串偏移一致。
    const nodes: TrieNode[] = [{next: new Map(), singleCode: -1, singleNext: 0, fail: 0, longest: 0}];
    for (const term of terms) {
        let state = 0;
        for (let index = 0; index < term.length; index++) {
            const code = term.charCodeAt(index);
            let next = nodes[state].next.get(code);
            if (next === undefined) {
                next = nodes.length;
                nodes[state].next.set(code, next);
                nodes.push({next: new Map(), singleCode: -1, singleNext: 0, fail: 0, longest: 0});
            }
            state = next;
        }
        nodes[state].longest = term.length;
    }

    // 步骤 2：BFS 构建失败指针，同时标记单出边快路径并传播最长命中长度。
    const queue = [...nodes[0].next.values()];
    for (let head = 0; head < queue.length; head++) {
        const state = queue[head];
        const stateNode = nodes[state];
        if (stateNode.next.size === 1) {
            const [singleCode, singleNext] = stateNode.next.entries().next().value!;
            stateNode.singleCode = singleCode;
            stateNode.singleNext = singleNext;
        }
        for (const [code, child] of stateNode.next) {
            let failure = stateNode.fail;
            while (failure && !nodes[failure].next.has(code)) failure = nodes[failure].fail;
            nodes[child].fail = nodes[failure].next.get(code) ?? 0;
            nodes[child].longest = Math.max(nodes[child].longest, nodes[nodes[child].fail].longest);
            queue.push(child);
        }
    }

    // 步骤 3：构建根节点 ASCII 直接跳转表与非 ASCII 首码元哈希掩码。
    const rootAscii = new Int32Array(128);
    const rootNonAsciiMask = new Uint8Array(64);
    for (const [code, child] of nodes[0].next) {
        if (code < 128) rootAscii[code] = child;
        else rootNonAsciiMask[code & 63] = 1;
    }
    return {nodes, rootAscii, rootNonAsciiMask};
}

/** 按输入数组身份与内容快照读取或编译缓存的 Aho-Corasick 自动机。 */
export function getCompiledPrivacyTrie(customTerms: readonly string[]): CompiledPrivacyTrie | undefined {
    // 步骤 1：空列表直接返回无自动机。
    if (customTerms.length === 0) return undefined;

    // 步骤 2：冻结数组或内容一致的快照直接命中 WeakMap 缓存。
    const cached = compiledTrieByInput.get(customTerms);
    if (cached && (cached.frozen || sameStringList(customTerms, cached.snapshot))) return cached.trie;

    // 步骤 3：归一化并编译自动机后写入缓存。
    const terms = normalizePrivacyTerms(customTerms);
    const trie = terms.length ? compileTerms(terms) : undefined;
    const frozen = Object.isFrozen(customTerms);
    compiledTrieByInput.set(customTerms, {frozen, snapshot: frozen ? customTerms : [...customTerms], trie});
    return trie;
}

/** 在原文上执行单遍 Aho-Corasick 扫描，并对每个自定义词命中调用回调。 */
export function matchCustomPrivacyTerms(
    trie: CompiledPrivacyTrie,
    text: string,
    onMatch: (start: number, end: number) => void,
): void {
    const {nodes, rootAscii, rootNonAsciiMask} = trie;
    const rootNext = nodes[0].next;
    let state = 0;

    // 步骤 1：逐 UTF-16 码元推进状态机并在根状态使用查表与掩码快路径。
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (state === 0) {
            if (code < 128) state = rootAscii[code];
            else if (rootNonAsciiMask[code & 63]) state = rootNext.get(code) ?? 0;
        } else {
            let cur = nodes[state];
            let next = cur.singleCode >= 0
                ? (code === cur.singleCode ? cur.singleNext : undefined)
                : cur.next.get(code);
            while (next === undefined) {
                state = cur.fail;
                if (state === 0) {
                    next = code < 128
                        ? rootAscii[code]
                        : (rootNonAsciiMask[code & 63] ? rootNext.get(code) ?? 0 : 0);
                    break;
                }
                cur = nodes[state];
                next = cur.singleCode >= 0
                    ? (code === cur.singleCode ? cur.singleNext : undefined)
                    : cur.next.get(code);
            }
            state = next;
        }

        // 步骤 2：命中词条时回传原文字符起止区间。
        const length = nodes[state].longest;
        if (length) onMatch(index + 1 - length, index + 1);
    }
}
