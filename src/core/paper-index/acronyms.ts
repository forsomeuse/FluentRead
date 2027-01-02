/**
 * @file src/core/paper-index/acronyms.ts
 * 文件职责：从学术论文正文提取缩写首次定义（含正反括号全称展开）并定位已知缩写在全文的复现位置。
 * 主要内容：实现改进版 Schwartz-Hearst 英文缩写匹配算法（兼容连字符复合词、复数后缀与常见虚词跳过），支持全称在前与缩写在前的双向定义，以及按词边界扫描全文缩写出现区间。
 * 模块边界：纯字符串词法算法，无浏览器、DOM、配置或外部词典依赖，定义句长度严格受调用方参数上限控制。
 */

import type {PaperAnchor, PaperDefinitionCandidate} from './types';

export interface ExtractedAcronymDefinition {
    readonly acronym: string;
    readonly expansion: string;
    readonly definition: PaperDefinitionCandidate;
    readonly charStart: number;
    readonly charEnd: number;
}

export interface AcronymOccurrenceSpan {
    readonly acronym: string;
    readonly start: number;
    readonly end: number;
}

const CONNECTORS = new Set(['a', 'an', 'and', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'via', 'with']);
const IGNORED_ACRONYMS = new Set(['II', 'III', 'IV', 'VI', 'VII', 'VIII', 'IX', 'XI', 'XII', 'USA', 'UK', 'EU', 'PDF', 'URL', 'HTTP', 'HTTPS', 'DOI', 'ISBN', 'ISSN', 'FIG', 'TAB', 'EQ', 'SEC']);

/** 折叠多余空白并按上限截断定义句，超长时追加省略号。 */
function clampSentence(sentence: string, maxChars: number): string {
    const compact = sentence.replace(/\s+/gu, ' ').trim();
    return compact.length <= maxChars ? compact : `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** 校验候选全称展开词的首字母（或实词首字母）是否匹配目标缩写。 */
function acronymInitialsMatch(expansion: string, acronym: string): boolean {
    // 步骤 1：剥离复数尾 s 并校验至少包含两个非虚词首词。
    const coreAcronym = acronym.endsWith('s') && acronym.length >= 3 ? acronym.slice(0, -1) : acronym;
    const upper = coreAcronym.toUpperCase();
    const parts = expansion.split(/[ -]+/u).filter(Boolean);
    if (parts.length < 2 || CONNECTORS.has(parts[0].toLowerCase())) return false;

    // 步骤 2：依次尝试全词首字母与剔除介词/连词后的实词首字母匹配。
    const allInitials = parts.map(part => part[0]).join('').toUpperCase();
    if (allInitials === upper) return true;
    const contentParts = parts.filter(part => !CONNECTORS.has(part.toLowerCase()));
    if (contentParts.length >= 2 && contentParts.map(part => part[0]).join('').toUpperCase() === upper) return true;
    return false;
}

/** 从左括号前的有界上下文逆向寻找匹配目标缩写的最短全称短语。 */
function matchPrecedingExpansion(sentence: string, parenIndex: number, acronym: string): string {
    // 步骤 1：截取左括号前最多 180 字符并提取尾部连续英文短语。
    const prefix = sentence.slice(Math.max(0, parenIndex - 180), parenIndex).trimEnd();
    const phrase = /[A-Za-z][A-Za-z\d'-]*(?: +[A-Za-z][A-Za-z\d'-]*){0,11}$/u.exec(prefix)?.[0] ?? '';
    if (!phrase) return '';

    // 步骤 2：从右向左递增窗口尝试首字母匹配。
    const words = phrase.split(' ');
    for (let index = words.length - 1; index >= 0; index -= 1) {
        const candidate = words.slice(index).join(' ');
        if (acronymInitialsMatch(candidate, acronym)) return candidate;
    }
    return '';
}

/** 按英文句末标点与换行切分句子并保留原文字符偏移。 */
function splitSentences(text: string): Array<{sentence: string; offset: number}> {
    const results: Array<{sentence: string; offset: number}> = [];
    const matcher = /[^.!?\n]+(?:[.!?]+|$)/gu;
    for (const match of text.matchAll(matcher)) {
        const raw = match[0];
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const lead = raw.indexOf(trimmed);
        results.push({sentence: trimmed, offset: match.index + lead});
    }
    return results;
}

const FORWARD_ACRONYM_PATTERN = /\(([A-Z][A-Za-z\d]{1,7})\)/gu;
const REVERSE_ACRONYM_PATTERN = /\b([A-Z][A-Za-z\d]{1,7})\s*\(([A-Za-z][A-Za-z\d'-]*(?:[ -]+[A-Za-z][A-Za-z\d'-]*){1,10})\)/gu;

/** 校验至少含两个大写字母、剥离复数尾 s 并过滤罗马数字与通用缩写。 */
function normalizeAcronymCode(rawAcronym: string): string | undefined {
    if (!/[A-Z].*[A-Z]/u.test(rawAcronym)) return undefined;
    const acronym = rawAcronym.endsWith('s') && rawAcronym.length >= 3 ? rawAcronym.slice(0, -1) : rawAcronym;
    return IGNORED_ACRONYMS.has(acronym.toUpperCase()) ? undefined : acronym;
}

/** 提取段落中所有显式缩写定义（如 `Retrieval-Augmented Generation (RAG)`、`Mixture of Experts (MoE)` 及反向定义）。 */
export function extractAcronymDefinitions(
    text: string,
    anchor: PaperAnchor,
    baseOrderKey: number,
    maxSentenceChars = 480,
    translatedSentence?: string,
): ExtractedAcronymDefinition[] {
    // 步骤 1：切分段落为带偏移的句子列表。
    const results: ExtractedAcronymDefinition[] = [];
    const sentences = splitSentences(text);

    for (const {sentence, offset} of sentences) {
        const clamped = clampSentence(sentence, maxSentenceChars);
        // 步骤 2：匹配“全称 (缩写)”正向定义格式。
        for (const match of sentence.matchAll(FORWARD_ACRONYM_PATTERN)) {
            const rawAcronym = match[1];
            const acronym = normalizeAcronymCode(rawAcronym);
            if (!acronym) continue;
            const expansion = matchPrecedingExpansion(sentence, match.index, rawAcronym);
            if (!expansion) continue;
            const charStart = offset + match.index + 1;
            const charEnd = charStart + rawAcronym.length;
            results.push({
                acronym,
                expansion,
                charStart,
                charEnd,
                definition: {
                    anchor: {...anchor, charStart, charEnd},
                    sentence: clamped,
                    translatedSentence,
                    expansion,
                    confidence: 'explicit',
                    orderKey: baseOrderKey + charStart,
                },
            });
        }

        // 步骤 3：匹配“缩写 (全称)”反向定义格式。
        for (const match of sentence.matchAll(REVERSE_ACRONYM_PATTERN)) {
            const rawAcronym = match[1];
            const acronym = normalizeAcronymCode(rawAcronym);
            if (!acronym) continue;
            const candidate = match[2].trim();
            if (!acronymInitialsMatch(candidate, rawAcronym)) continue;
            const charStart = offset + match.index;
            const charEnd = charStart + rawAcronym.length;
            results.push({
                acronym,
                expansion: candidate,
                charStart,
                charEnd,
                definition: {
                    anchor: {...anchor, charStart, charEnd},
                    sentence: clamped,
                    translatedSentence,
                    expansion: candidate,
                    confidence: 'explicit',
                    orderKey: baseOrderKey + charStart,
                },
            });
        }
    }

    return results;
}

/** 按整词边界扫描文本中已索引缩写的全部出现位置（包含复数形式如 LLMs 与混合大小写如 MoE）。 */
export function findAcronymOccurrences(text: string, knownAcronyms: ReadonlySet<string>): AcronymOccurrenceSpan[] {
    // 步骤 1：空集合或空文本直接返回。
    if (!knownAcronyms.size || !text) return [];

    // 步骤 2：逐词匹配已索引缩写及复数尾 s 变体并收集偏移区间。
    const spans: AcronymOccurrenceSpan[] = [];
    for (const match of text.matchAll(/\b([A-Z][A-Za-z\d]{1,7})\b/gu)) {
        const token = match[1];
        const acronym = knownAcronyms.has(token)
            ? token
            : token.endsWith('s') && knownAcronyms.has(token.slice(0, -1))
                ? token.slice(0, -1)
                : undefined;
        if (!acronym) continue;
        spans.push({acronym, start: match.index, end: match.index + match[0].length});
    }
    return spans;
}
