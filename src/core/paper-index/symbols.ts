/**
 * @file src/core/paper-index/symbols.ts
 * 文件职责：实现学术论文数学符号归一化、复合上下标拆解、首次定义启发式抽取与全文符号出现点匹配。
 * 主要内容：复用同目录 symbolTables.ts 的映射与排版工具，解析如 W_Q^(l) 与 θ_t 的基底符号及子成分；通过英中文显式定义句模板与赋值/集合归属启发式提取符号释义，并输出有界定义句与符号出现区间。
 * 模块边界：位于 src/core/paper-index 领域层，仅单向依赖同目录 symbolTables.ts 与 types.ts，无 DOM、MathML 渲染器或外部数学库依赖。
 */

import {formatPaperSymbolDisplay, stripMathFormatting} from './symbolTables';
import type {PaperAnchor, PaperDefinitionCandidate, PaperDefinitionConfidence, PaperSymbolDefinition} from './types';

export {formatPaperSymbolDisplay};

export interface NormalizedPaperSymbol {
    readonly canonicalKey: string;
    readonly displayText: string;
    readonly displayLatex?: string;
    readonly baseSymbol: string;
    readonly parts: readonly string[];
}

export interface ExtractedSymbolDefinition {
    readonly symbol: NormalizedPaperSymbol;
    readonly definition: PaperDefinitionCandidate;
    readonly charStart: number;
    readonly charEnd: number;
}

export interface SymbolOccurrenceSpan {
    readonly canonicalKey: string;
    readonly start: number;
    readonly end: number;
}

const SYMBOL_TOKEN_SOURCE = '(?:\\\\(?:alpha|beta|gamma|delta|varepsilon|epsilon|zeta|eta|vartheta|theta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|varphi|phi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Phi|Psi|Omega)|\\\\(?:mathcal|mathbb|mathbf|boldsymbol|mathrm)\\{[A-Za-z]\\}|[α-ωΑ-Ω]|[A-Za-z])(?:(?:_\\{(?:\\\\(?:text|mathrm)\\{[A-Za-z0-9,+-]{1,12}\\}|[A-Za-z0-9,+-]{1,12})\\}|_[A-Za-z0-9]{1,6})|(?:\\^\\{(?:\\\\(?:text|mathrm)\\{[A-Za-z0-9()+,*-]{1,12}\\}|[A-Za-z0-9()+,*-]{1,12})\\}|\\^[A-Za-z0-9*′\']{1,4})){0,2}';
const EXPLICIT_SYMBOL_DEFINITION_PATTERNS: readonly RegExp[] = [
    new RegExp(`\\b(?:[Ww]here|[Hh]ere)\\s+\\$?(${SYMBOL_TOKEN_SOURCE})\\$?\\s+(?:denotes|represents|is|stands\\s+for|refers\\s+to|means|indicates|parameterizes|controls)\\s+([^.!?;\\n]{4,240})`, 'gu'),
    new RegExp(`\\b(?:[Ll]et|[Ss]uppose|[Aa]ssume)\\s+\\$?(${SYMBOL_TOKEN_SOURCE})\\$?\\s+(?:be|denote|represent)\\s+([^.!?;\\n]{4,240})`, 'gu'),
    new RegExp(`\\b[Ww]e\\s+(?:define|denote|set|write)\\s+\\$?(${SYMBOL_TOKEN_SOURCE})\\$?\\s+(?:as|to\\s+be)\\s+([^.!?;\\n]{4,240})`, 'gu'),
    new RegExp(`(?:其中|这里|令|设)\\s*\\$?(${SYMBOL_TOKEN_SOURCE})\\$?\\s*(?:表示|代表|定义为|为|指代|指)\\s*([^。！？；\\n]{3,180})`, 'gu'),
];
const HEURISTIC_SYMBOL_DEFINITION_PATTERNS: readonly RegExp[] = [
    new RegExp(`(?:^|[\\s,(])\\$?(${SYMBOL_TOKEN_SOURCE})\\$?\\s*(?:∈|\\\\in|:=|≔)\\s*([^.!?;。；\\n]{2,160})`, 'gu'),
];
const STOP_SINGLE_LETTERS = new Set(['a', 'A', 'I']);
const ASCII_WORD_TOKEN_PATTERN = /^[A-Za-z0-9_]+$/u;

/** 折叠多余空白并按字符上限截断定义句，超长时追加省略号。 */
function clampSentence(sentence: string, maxChars: number): string {
    const compact = sentence.replace(/\s+/gu, ' ').trim();
    return compact.length <= maxChars ? compact : `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** 将 LaTeX 或 Unicode 数学符号归一化为唯一键、可读展示文本、原子基底与子符号列表。 */
export function normalizeSymbolKey(raw: string): NormalizedPaperSymbol | null {
    // 步骤 1：剥离外层美元符号并校验非空与总长度预算。
    const trimmed = raw.replace(/^\$+|\$+$/gu, '').trim();
    if (!trimmed || trimmed.length > 48) return null;
    const normalized = stripMathFormatting(trimmed);
    if (!normalized) return null;

    // 步骤 2：拆解基底与上下标（如 W_Q^{(l)} -> base "W", parts ["W", "Q", "l"]）。
    const strippedBraces = normalized.replace(/[{}()]/gu, '');
    const segments = strippedBraces.split(/[_^]/u).filter(Boolean);
    if (!segments.length) return null;
    const baseSymbol = segments[0];
    if (baseSymbol.length > 3 || (baseSymbol.length === 1 && STOP_SINGLE_LETTERS.has(baseSymbol) && segments.length === 1)) {
        return null;
    }
    if (!/^[A-Za-zα-ωΑ-Ω]$/u.test(baseSymbol)) return null;

    // 步骤 3：收集去重子成分并组装规范化符号描述对象。
    const parts: string[] = [];
    for (const seg of segments) {
        for (const piece of seg.split(/[,+-]/u).filter(Boolean)) {
            if (!parts.includes(piece)) parts.push(piece);
        }
    }
    const canonicalKey = normalized.replace(/[{}]/gu, '');
    const displayLatex = trimmed.includes('\\') || /[_^]/u.test(trimmed) ? trimmed : undefined;
    return {
        canonicalKey,
        displayText: canonicalKey,
        displayLatex,
        baseSymbol,
        parts,
    };
}

/** 按中英文句末标点与换行切分句子并记录其在段落中的精确字符偏移。 */
function splitSentences(text: string): Array<{sentence: string; offset: number}> {
    const results: Array<{sentence: string; offset: number}> = [];
    const matcher = /[^.!?。！？\n]+(?:[.!?。！？]+|$)/gu;
    for (const match of text.matchAll(matcher)) {
        const raw = match[0];
        const trimmed = raw.trim();
        if (!trimmed) continue;
        results.push({sentence: trimmed, offset: match.index + raw.indexOf(trimmed)});
    }
    return results;
}

/** 在单个句子内执行一组符号定义正则模板并将去重候选追加至输出列表。 */
function collectPatternDefinitions(
    sentence: string,
    offset: number,
    patterns: readonly RegExp[],
    confidence: PaperDefinitionConfidence,
    anchor: PaperAnchor,
    baseOrderKey: number,
    clampedSentence: string,
    translatedSentence: string | undefined,
    seenInSentence: Set<string>,
    output: ExtractedSymbolDefinition[],
): void {
    // 步骤 1：逐模板扫描当前句子中的符号定义匹配。
    for (const pattern of patterns) {
        pattern.lastIndex = 0;
        for (const match of sentence.matchAll(pattern)) {
            // 步骤 2：归一化符号并过滤句内重复与单小写字母启发式误报。
            const rawToken = match[1];
            const expansion = match[2].trim();
            const normalized = normalizeSymbolKey(rawToken);
            if (!normalized || seenInSentence.has(normalized.canonicalKey)) continue;
            if (confidence === 'heuristic' && /^[a-z]$/u.test(normalized.canonicalKey)) continue;
            seenInSentence.add(normalized.canonicalKey);

            // 步骤 3：计算原文偏移并写入候选定义记录。
            const tokenOffset = match[0].indexOf(rawToken);
            const charStart = offset + match.index + tokenOffset;
            const charEnd = charStart + rawToken.length;
            output.push({
                symbol: normalized,
                charStart,
                charEnd,
                definition: {
                    anchor: {...anchor, charStart, charEnd},
                    sentence: clampedSentence,
                    translatedSentence,
                    expansion,
                    confidence,
                    orderKey: baseOrderKey + charStart,
                },
            });
        }
    }
}

/** 启发式抽取段落中的数学符号首次定义（优先显式定义句，其次集合/赋值定义）。 */
export function extractSymbolDefinitions(
    text: string,
    anchor: PaperAnchor,
    baseOrderKey: number,
    maxSentenceChars = 480,
    translatedSentence?: string,
): ExtractedSymbolDefinition[] {
    const output: ExtractedSymbolDefinition[] = [];
    for (const {sentence, offset} of splitSentences(text)) {
        const clamped = clampSentence(sentence, maxSentenceChars);
        const seen = new Set<string>();
        collectPatternDefinitions(sentence, offset, EXPLICIT_SYMBOL_DEFINITION_PATTERNS, 'explicit', anchor, baseOrderKey, clamped, translatedSentence, seen, output);
        collectPatternDefinitions(sentence, offset, HEURISTIC_SYMBOL_DEFINITION_PATTERNS, 'heuristic', anchor, baseOrderKey, clamped, translatedSentence, seen, output);
    }
    return output;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export type SymbolOccurrenceMatcher = (text: string) => SymbolOccurrenceSpan[];

/**
 * 预编译已索引符号集合的单遍出现点匹配器，避免按段落重复排序与编译正则。
 * 按符号键长度优先分配归属，并在同一匹配起点优先匹配更长记号（如 `\theta_t` 优先于 `\theta`）。
 */
export function createSymbolOccurrenceMatcher(
    knownSymbols: ReadonlyMap<string, Pick<PaperSymbolDefinition, 'canonicalKey' | 'displayLatex'>>,
): SymbolOccurrenceMatcher {
    // 步骤 1：按规范键长度降序登记符号规范键与 LaTeX 原始写法。
    const ordered = [...knownSymbols.values()].sort((a, b) => b.canonicalKey.length - a.canonicalKey.length);
    const tokenToCanonical = new Map<string, string>();
    const tokens: Array<{token: string; order: number}> = [];

    let order = 0;
    const registerToken = (token: string, canonicalKey: string): void => {
        if (!token || tokenToCanonical.has(token)) return;
        tokenToCanonical.set(token, canonicalKey);
        tokens.push({token, order: order++});
    };
    for (const entry of ordered) {
        registerToken(entry.canonicalKey, entry.canonicalKey);
        if (entry.displayLatex) registerToken(entry.displayLatex, entry.canonicalKey);
    }
    if (!tokens.length) return () => [];

    // 步骤 2：按 token 长度降序编译单一联合正则（纯 ASCII 词附带整词边界断言）。
    tokens.sort((left, right) => right.token.length - left.token.length || left.order - right.order);
    const pattern = new RegExp(
        tokens.map(({token}) => {
            const escaped = escapeRegExp(token);
            return ASCII_WORD_TOKEN_PATTERN.test(token)
                ? `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`
                : escaped;
        }).join('|'),
        'gu',
    );

    // 步骤 3：返回复用预编译正则的文本出现区间扫描函数。
    return (text: string): SymbolOccurrenceSpan[] => {
        if (!text) return [];
        const spans: SymbolOccurrenceSpan[] = [];
        pattern.lastIndex = 0;
        let match = pattern.exec(text);
        while (match !== null) {
            const matched = match[0];
            spans.push({
                canonicalKey: tokenToCanonical.get(matched)!,
                start: match.index,
                end: match.index + matched.length,
            });
            match = pattern.exec(text);
        }
        return spans;
    };
}

/** 在给定文本中定位已索引符号的出现区间，用于页内热区与出现计数。 */
export function findSymbolOccurrences(
    text: string,
    knownSymbols: ReadonlyMap<string, PaperSymbolDefinition>,
): SymbolOccurrenceSpan[] {
    if (!knownSymbols.size || !text) return [];
    return createSymbolOccurrenceMatcher(knownSymbols)(text);
}
