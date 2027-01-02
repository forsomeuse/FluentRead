/**
 * @file src/core/writing-precheck/builtinBackend.ts
 * 文件职责：实现零延迟纯 TypeScript 内置写作预检后端，检测常见英语拼写错误、相邻重复词、不定冠词搭配、标点空白异常与中英混排间距。
 * 主要内容：维护高频英语拼写纠错词表与跳过区间正则（忽略行内代码、URL 与邮箱），提供统一 scanRegexIssues 扫描器消除重复游标循环，并修复连续空格检测在代理项字符（如 emoji）后的 UTF-16 偏移错位问题。
 * 模块边界：位于 src/core/writing-precheck 内部层，仅单向依赖同目录 types.ts，无浏览器 DOM、网络或 WASM 依赖。
 */

import type {WritingPrecheckBackend, WritingPrecheckIssue, WritingPrecheckOptions} from './types';

const COMMON_ENGLISH_TYPOS: Readonly<Record<string, string>> = {
    accomodate: 'accommodate',
    acheive: 'achieve',
    alot: 'a lot',
    arguement: 'argument',
    availabe: 'available',
    becuase: 'because',
    beleive: 'believe',
    calender: 'calendar',
    commitee: 'committee',
    compatable: 'compatible',
    concious: 'conscious',
    definately: 'definitely',
    diffrent: 'different',
    documnet: 'document',
    enviroment: 'environment',
    existance: 'existence',
    freind: 'friend',
    funtion: 'function',
    goverment: 'government',
    immediatly: 'immediately',
    independant: 'independent',
    knowlege: 'knowledge',
    langauge: 'language',
    maintenence: 'maintenance',
    managment: 'management',
    mesage: 'message',
    neccessary: 'necessary',
    noticable: 'noticeable',
    occured: 'occurred',
    occurence: 'occurrence',
    orginal: 'original',
    paramter: 'parameter',
    performace: 'performance',
    persistant: 'persistent',
    priviledge: 'privilege',
    proccess: 'process',
    reccomend: 'recommend',
    recieve: 'receive',
    recomend: 'recommend',
    refered: 'referred',
    relevent: 'relevant',
    respone: 'response',
    retreive: 'retrieve',
    seperate: 'separate',
    sucessful: 'successful',
    syncronize: 'synchronize',
    teh: 'the',
    thier: 'their',
    togehter: 'together',
    tommorow: 'tomorrow',
    tranlsate: 'translate',
    untill: 'until',
    usally: 'usually',
    wierd: 'weird',
    writting: 'writing',
};

const INTENTIONAL_DUPLICATES = new Set(['had', 'that']);
const SILENT_H_WORDS = /^(?:hour|honest|honor|honour|heir|herb)/iu;
const CONSONANT_SOUND_VOWEL_WORDS = /^(?:uni[a-z]+|use[a-z]*|user[a-z]*|euro[a-z]*|one|once|ubiquit[a-z]*|util[a-z]*)$/iu;
const VOWEL_START_PATTERN = /^[aeiou]/u;
const UPPERCASE_LETTER_PATTERN = /[A-Z]/u;
const SKIP_SPAN_PATTERN = /`[^`\n]+`|https?:\/\/[^\s]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const COMMON_TYPO_PATTERN = new RegExp(`\\b(?:${Object.keys(COMMON_ENGLISH_TYPOS).join('|')})\\b`, 'giu');
const DUPLICATE_WORD_PATTERN = /\b([A-Za-z]+)[ \t]+(\1)\b/giu;
const INDEFINITE_ARTICLE_PATTERN = /\b(an?)[ \t]+([A-Za-z]{2,})\b/giu;
const SPACE_BEFORE_PUNCT_PATTERN = /([A-Za-z0-9])[ \t]+([,.;:!?])/gu;
const DOUBLE_SPACE_PATTERN = /(\S)([ \t]{2,})(\S)/gu;
const REPEATED_PUNCT_PATTERN = /([,;])\1+/gu;
const HAS_CJK_PATTERN = /[\u4e00-\u9fff]/u;
const CJK_LATIN_SPACING_PATTERN = /([\u4e00-\u9fff])([A-Za-z0-9]+)/gu;
const LATIN_CJK_SPACING_PATTERN = /([A-Za-z0-9]+)([\u4e00-\u9fff])/gu;

interface SpanRange {
    readonly start: number;
    readonly end: number;
}

/** 收集行内代码、URL 与邮箱等应跳过语法/拼写检查的字符区间。 */
function collectSkippedSpans(text: string): SpanRange[] {
    const spans: SpanRange[] = [];
    SKIP_SPAN_PATTERN.lastIndex = 0;
    let match = SKIP_SPAN_PATTERN.exec(text);
    while (match !== null) {
        spans.push({start: match.index, end: match.index + match[0].length});
        match = SKIP_SPAN_PATTERN.exec(text);
    }
    return spans;
}

/** 针对升序扫描构建 O(1) 均摊跳过区间游标，等价于全量线性重叠判定。 */
function createSkippedSpanChecker(skipped: readonly SpanRange[]): (start: number, end: number) => boolean {
    let cursor = 0;
    return (start: number, end: number): boolean => {
        while (cursor < skipped.length && skipped[cursor]!.end <= start) cursor++;
        return cursor < skipped.length && skipped[cursor]!.start < end;
    };
}

/** 按原文大小写形态（全大写或首字母大写）调整替换词。 */
function matchCase(source: string, replacement: string): string {
    if (source === source.toUpperCase() && UPPERCASE_LETTER_PATTERN.test(source)) {
        return replacement.toUpperCase();
    }
    if (source[0] && source[0] === source[0].toUpperCase() && source[0] !== source[0].toLowerCase()) {
        return replacement[0]!.toUpperCase() + replacement.slice(1);
    }
    return replacement;
}

function issueId(ruleId: string, start: number, end: number, matchedText: string): string {
    return `${ruleId}:${start}:${end}:${matchedText.toLowerCase()}`;
}

/** 判断紧随不定冠词的英文单词是否需要搭配 `an`（兼容静音 h 与辅音音素元音词例外）。 */
function needsAnArticle(nextWord: string): boolean {
    const lower = nextWord.toLowerCase();
    if (SILENT_H_WORDS.test(lower)) return true;
    if (CONSONANT_SOUND_VOWEL_WORDS.test(lower)) return false;
    return VOWEL_START_PATTERN.test(lower);
}

/** 使用统一跳过区间游标执行单条正则规则扫描并收集命中的预检问题。 */
function scanRegexIssues(
    text: string,
    pattern: RegExp,
    skipped: readonly SpanRange[],
    issues: WritingPrecheckIssue[],
    toIssue: (match: RegExpExecArray, isSkipped: (start: number, end: number) => boolean) => WritingPrecheckIssue | null,
): void {
    const isSkipped = createSkippedSpanChecker(skipped);
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    while (match !== null) {
        const issue = toIssue(match, isSkipped);
        if (issue) issues.push(issue);
        match = pattern.exec(text);
    }
}

/** 创建内置纯 TypeScript 确定性预检后端（无需 WASM，耗时 <5ms）。 */
export function createBuiltinWritingPrecheckBackend(): WritingPrecheckBackend {
    return {
        id: 'builtin-ts',
        label: 'Built-in Local Precheck',
        check(text: string, options: WritingPrecheckOptions): WritingPrecheckIssue[] {
            // 步骤 1：空文本直接返回，预处理需要跳过的代码/链接/邮箱区间。
            if (!text.trim()) return [];
            const skipped = collectSkippedSpans(text);
            const issues: WritingPrecheckIssue[] = [];

            // 步骤 2：扫描高频英语拼写错误。
            scanRegexIssues(text, COMMON_TYPO_PATTERN, skipped, issues, (match, isSkipped) => {
                const word = match[0];
                const start = match.index;
                const end = start + word.length;
                if (isSkipped(start, end)) return null;
                const fixed = matchCase(word, COMMON_ENGLISH_TYPOS[word.toLowerCase()]!);
                return {
                    id: issueId('spelling-common-typo', start, end, word),
                    start,
                    end,
                    matchedText: word,
                    category: 'spelling',
                    severity: 'error',
                    ruleId: 'spelling-common-typo',
                    message: `拼写可能有误：“${word}” 建议改为 “${fixed}”`,
                    suggestions: [{replacement: fixed, label: fixed}],
                };
            });

            // 步骤 3：扫描相邻重复英文单词（放行合法重复词 had/that）。
            scanRegexIssues(text, DUPLICATE_WORD_PATTERN, skipped, issues, (match, isSkipped) => {
                const full = match[0];
                const first = match[1]!;
                const start = match.index;
                const end = start + full.length;
                if (isSkipped(start, end) || INTENTIONAL_DUPLICATES.has(first.toLowerCase())) return null;
                return {
                    id: issueId('repetition-duplicate-word', start, end, full),
                    start,
                    end,
                    matchedText: full,
                    category: 'repetition',
                    severity: 'error',
                    ruleId: 'repetition-duplicate-word',
                    message: `检测到连续重复词 “${first}”`,
                    suggestions: [{replacement: first, label: first}],
                };
            });

            // 步骤 4：扫描英语不定冠词 a / an 搭配。
            scanRegexIssues(text, INDEFINITE_ARTICLE_PATTERN, skipped, issues, (match, isSkipped) => {
                const article = match[1]!;
                const nextWord = match[2]!;
                const start = match.index;
                const end = start + match[0].length;
                if (isSkipped(start, end)) return null;
                const expectAn = needsAnArticle(nextWord);
                const actualAn = article.toLowerCase() === 'an';
                if (expectAn === actualAn) return null;
                const fixedArticle = matchCase(article, expectAn ? 'an' : 'a');
                const replacement = `${fixedArticle} ${nextWord}`;
                return {
                    id: issueId('grammar-indefinite-article', start, end, match[0]),
                    start,
                    end,
                    matchedText: match[0],
                    category: 'grammar',
                    severity: 'error',
                    ruleId: 'grammar-indefinite-article',
                    message: `不定冠词搭配建议改为 “${replacement}”`,
                    suggestions: [{replacement, label: replacement}],
                };
            });

            // 步骤 5：扫描标点前多余空格、连续空格（按前缀实际 UTF-16 长度计算偏移以兼容代理项）与重复标点。
            scanRegexIssues(text, SPACE_BEFORE_PUNCT_PATTERN, skipped, issues, (match, isSkipped) => {
                const start = match.index + match[1]!.length;
                const end = match.index + match[0].length;
                if (isSkipped(start, end)) return null;
                const punct = match[2]!;
                const matched = match[0].slice(match[1]!.length);
                return {
                    id: issueId('punctuation-space-before', start, end, matched),
                    start,
                    end,
                    matchedText: matched,
                    category: 'punctuation',
                    severity: 'error',
                    ruleId: 'punctuation-space-before',
                    message: `标点 “${punct}” 前存在多余空格`,
                    suggestions: [{replacement: punct, label: punct}],
                };
            });

            scanRegexIssues(text, DOUBLE_SPACE_PATTERN, skipped, issues, (match, isSkipped) => {
                const start = match.index + match[1]!.length;
                const end = start + match[2]!.length;
                if (isSkipped(start, end)) return null;
                return {
                    id: issueId('punctuation-double-space', start, end, match[2]!),
                    start,
                    end,
                    matchedText: match[2]!,
                    category: 'punctuation',
                    severity: 'style',
                    ruleId: 'punctuation-double-space',
                    message: '检测到连续多个空格，建议合并为单个空格',
                    suggestions: [{replacement: ' ', label: '单空格'}],
                };
            });

            scanRegexIssues(text, REPEATED_PUNCT_PATTERN, skipped, issues, (match, isSkipped) => {
                const start = match.index;
                const end = start + match[0].length;
                if (isSkipped(start, end)) return null;
                const punct = match[1]!;
                return {
                    id: issueId('punctuation-repeated', start, end, match[0]),
                    start,
                    end,
                    matchedText: match[0],
                    category: 'punctuation',
                    severity: 'error',
                    ruleId: 'punctuation-repeated',
                    message: `存在重复标点 “${match[0]}”`,
                    suggestions: [{replacement: punct, label: punct}],
                };
            });

            // 步骤 6：扫描中英混排排版间距（纯英文文本跳过双遍扫描）。
            if (options.checkCjkSpacing !== false && HAS_CJK_PATTERN.test(text)) {
                const spacingPairs: ReadonlyArray<readonly [RegExp, string]> = [
                    [CJK_LATIN_SPACING_PATTERN, '中英文之间建议留一格半角空格以提升阅读清晰度'],
                    [LATIN_CJK_SPACING_PATTERN, '英文与中文之间建议留一格半角空格以提升阅读清晰度'],
                ];
                for (const [pattern, message] of spacingPairs) {
                    scanRegexIssues(text, pattern, skipped, issues, (match, isSkipped) => {
                        const start = match.index;
                        const end = start + match[0].length;
                        if (isSkipped(start, end)) return null;
                        const replacement = `${match[1]!} ${match[2]!}`;
                        return {
                            id: issueId('spacing-cjk-latin', start, end, match[0]),
                            start,
                            end,
                            matchedText: match[0],
                            category: 'spacing',
                            severity: 'style',
                            ruleId: 'spacing-cjk-latin',
                            message,
                            suggestions: [{replacement, label: replacement}],
                        };
                    });
                }
            }

            return issues;
        },
    };
}
