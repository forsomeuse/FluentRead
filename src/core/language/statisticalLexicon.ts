/**
 * @file src/core/language/statisticalLexicon.ts
 * 文件职责：承担统计语言识别的功能词倒排索引、英语缩略词/罗曼语省音展开、franc-min 输入构建与正字法一致性检验。
 * 主要内容：导出 FRANC_MIN_LANGUAGES、STATISTICAL_THRESHOLDS、expandLatinWord、canonicalFrancCode、scriptIndexFor、buildFrancInput、analyzeLexicalEvidence 与 hasExclusiveLetter，供同目录 statistical.ts 单向编排调用。
 * 模块边界：位于 src/core/language 内部层，仅依赖同目录 codes.ts 与 lexicon.ts；不直接调用 franc-min、不访问配置或浏览器 API。
 */

import {normalizeDetectedLanguageCode} from './codes';
import {
    ARABIC_FOREIGN_LETTERS,
    CYRILLIC_LETTERS,
    EXCLUSIVE_LETTERS,
    FUNCTION_WORDS,
    LATIN_EXTRA_LETTERS,
    STATISTICAL_SCRIPT_LANGUAGES,
    type StatisticalScript,
} from './lexicon';

const SCRIPT_SUBTAGS: Readonly<Record<StatisticalScript, string>> = {
    Latin: 'Latn', Cyrillic: 'Cyrl', Arabic: 'Arab', Devanagari: 'Deva',
};

export const SCORE_EPSILON = 1e-9;
const FRANC_MAX_LENGTH = 2048;
const LETTER_OR_MARK = /[\p{L}\p{M}]/u;
const LOAN_DIACRITICS = new Set('àáâäçèéêëîïñôöùúûü');

const ENGLISH_CONTRACTIONS: ReadonlyMap<string, readonly [string, string]> = (() => {
    const map = new Map<string, readonly [string, string]>([
        ["won't", ['will', 'not']], ["can't", ['can', 'not']], ["shan't", ['shall', 'not']],
        ["let's", ['let', 'us']], ["ain't", ['is', 'not']],
    ]);
    for (const [suffix, expansion, stems] of [
        ["n't", 'not', 'do does did is are was were have has had would could should must need'],
        ["'m", 'am', 'i'], ["'re", 'are', 'you we they'], ["'ve", 'have', 'i you we they would could should might'],
        ["'ll", 'will', 'i you he she it we they that there'], ["'d", 'would', 'i you he she it we they'],
        ["'s", 'is', 'it that there here what who where when how he she'],
    ] as const) for (const stem of stems.split(' ')) map.set(stem + suffix, [stem, expansion]);
    return map;
})();

const ELIDED_CLITICS: Readonly<Record<string, string>> = {
    l: 'le', d: 'de', j: 'je', n: 'ne', s: 'se', c: 'ce', m: 'me', t: 'te', qu: 'que',
    dell: 'della', all: 'alla', nell: 'nella', sull: 'sulla', dall: 'dal', un: 'una', quest: 'questa', anch: 'anche',
};

/** 展开带撇号的英语缩略词或法/意/加泰罗尼亚语省音附着词以还原功能词词干。 */
function expandLatinWord(lower: string): readonly string[] | undefined {
    const apos = lower.indexOf("'");
    if (apos < 0) return undefined;
    const expanded = ENGLISH_CONTRACTIONS.get(lower);
    if (expanded) return expanded;
    const stem = ELIDED_CLITICS[lower.slice(0, apos)];
    return stem ? [stem, lower.slice(apos + 1)] : undefined;
}

/** franc-min 6.2.0 各文字包含的统计模型（ISO 639-3）；语料测试会与依赖数据逐项核对。 */
export const FRANC_MIN_LANGUAGES: Readonly<Record<StatisticalScript, readonly string[]>> = {
    Latin: ['spa', 'eng', 'por', 'ind', 'fra', 'deu', 'jav', 'vie', 'ita', 'tur', 'pol', 'swh', 'sun', 'ron', 'hau',
        'fuv', 'bos', 'hrv', 'nld', 'srp', 'ckb', 'yor', 'uzn', 'zlm', 'ibo', 'ceb', 'tgl', 'hun', 'azj', 'ces', 'run',
        'plt', 'qug', 'mad', 'nya', 'zyb', 'kin', 'zul', 'swe', 'lin', 'som', 'hms', 'hnj', 'ilo'],
    Cyrillic: ['rus', 'ukr', 'bos', 'srp', 'uzn', 'azj', 'koi', 'bel', 'bul', 'kaz'],
    Arabic: ['arb', 'urd', 'pes', 'zlm', 'skr', 'pbu'],
    Devanagari: ['hin', 'mar', 'mai', 'bho', 'npi', 'mag'],
};

/**
 * 由 tests/fixtures/language-identification-corpus.json 校准的保守阈值。分差是 franc 归一化距离之差，
 * 仅在同一文本内比较候选，且随文本变长被压缩，因此按字母数缩放；功能词得分是逆文档频率加权的不同功能词数量。
 */
export const STATISTICAL_THRESHOLDS = Object.freeze({
    minWords: 2, minLetters: 10, gapReferenceLetters: 50, supportedMinGap: 0.1,
    neutralMinGap: 0.15, neutralMinLetters: 15, nearTieMaxGap: 0.02,
    decisiveMinHits: 3, decisiveMinScore: 1.5, decisiveLeadRatio: 2,
    supportedMinHits: 2, supportedMinScore: 1, longLetters: 60,
    longMaxOrthographyViolationRatio: 0.01, lexicalOnlyMinWords: 3,
    lexicalOnlyMinLetters: 20, foreignSentenceMinHits: 2,
});

interface InvertedEntry {
    weight: number;
    langIndices: readonly number[];
}

export interface ScriptIndex {
    languages: readonly string[];
    languageIndex: ReadonlyMap<string, number>;
    words: ReadonlyMap<string, InvertedEntry>;
    francSupported: ReadonlySet<string>;
}

const canonicalCodeCache = new Map<string, string>();
const scriptIndices = new Map<StatisticalScript, ScriptIndex>();
const latinExtraSets = new Map<string, ReadonlySet<string>>();
const cyrillicLetterSets = new Map<string, ReadonlySet<string>>();
const arabicForeignSets = new Map<string, ReadonlySet<string>>();
const exclusiveLetterSets = new Map<string, ReadonlySet<string>>();

/** 将 franc-min 输出的 ISO 639-3 代码结合书写体系标签规范化并缓存。 */
export function canonicalFrancCode(code: string, script: StatisticalScript): string {
    const key = `${script}:${code}`;
    let canonical = canonicalCodeCache.get(key);
    if (canonical === undefined) {
        canonical = normalizeDetectedLanguageCode(`${code}-${SCRIPT_SUBTAGS[script]}`);
        canonicalCodeCache.set(key, canonical);
    }
    return canonical;
}

/** 延迟构建并缓存指定书写体系的功能词倒排索引与 franc 支持集。 */
function scriptIndexFor(script: StatisticalScript): ScriptIndex {
    // 步骤 1：命中缓存时直接复用倒排索引。
    let index = scriptIndices.get(script);
    if (index) return index;

    // 步骤 2：遍历该书写体系下所有语言的功能词并累计倒排列表。
    const languages = STATISTICAL_SCRIPT_LANGUAGES[script];
    const languageIndex = new Map<string, number>();
    const postings = new Map<string, number[]>();
    const lexicons = FUNCTION_WORDS[script];
    for (let i = 0; i < languages.length; i += 1) {
        const language = languages[i]!;
        languageIndex.set(language, i);
        for (const word of lexicons[language]!) {
            let list = postings.get(word);
            if (!list) {
                list = [];
                postings.set(word, list);
            }
            list.push(i);
        }
    }

    // 步骤 3：计算逆文档频率权重并标记 franc-min 支持的规范语言集合。
    const words = new Map<string, InvertedEntry>();
    for (const [word, langIndices] of postings) {
        words.set(word, {weight: 1 / langIndices.length, langIndices});
    }
    const francSupported = new Set(FRANC_MIN_LANGUAGES[script].map(code => canonicalFrancCode(code, script)));
    index = {languages, languageIndex, words, francSupported};
    scriptIndices.set(script, index);
    return index;
}

/** 从缓存中获取或惰性创建字符集合。 */
function cachedCharSet(cache: Map<string, ReadonlySet<string>>, key: string, source: string): ReadonlySet<string> {
    let set = cache.get(key);
    if (!set) {
        set = new Set(source);
        cache.set(key, set);
    }
    return set;
}

/** 将小写词列表展开英语缩略词后拼接为受 2048 字符预算限制的 franc-min 输入串。 */
export function buildFrancInput(script: StatisticalScript, lowered: readonly string[]): string {
    const isLatin = script === 'Latin';
    let text = '';
    for (let i = 0; i < lowered.length; i += 1) {
        const raw = lowered[i]!;
        const expanded = isLatin && raw.includes("'") ? ENGLISH_CONTRACTIONS.get(raw) : undefined;
        const token = expanded ? `${expanded[0]} ${expanded[1]}` : raw;
        const piece = i === 0 ? token : ` ${token}`;
        if (text.length + piece.length > FRANC_MAX_LENGTH) {
            text += piece.slice(0, FRANC_MAX_LENGTH - text.length);
            break;
        }
        text += piece;
    }
    return text;
}

export interface LexicalEvidence {
    index: ScriptIndex; lowered: readonly string[]; letterCount: number;
    nonAsciiLetters: readonly string[]; arabicDefiniteWords: number;
    scoreArr: Float64Array; hitArr: Uint16Array; wordHitArr: Uint16Array;
    top1Idx: number; top1Score: number; top1Hits: number; top2Idx: number; top2Score: number;
    lexicalLeader?: string; leader?: string;
    strongestOther: (langIdx: number) => number;
    consistentOrthography: (language: string) => boolean;
}

/** 执行单遍词汇与正字法统计分析，输出功能词得分、领先语言及一致性校验闭包。 */
export function analyzeLexicalEvidence(script: StatisticalScript, words: readonly string[]): LexicalEvidence {
    // 步骤 1：初始化倒排索引与各语言得分/命中计数组。
    const thresholds = STATISTICAL_THRESHOLDS;
    const index = scriptIndexFor(script);
    const langCount = index.languages.length;
    const lowered: string[] = [];
    const tokens = new Set<string>();
    const nonAsciiLetters: string[] = [];
    const latinNonAsciiWords: Array<{word: string; chars: string[]}> = [];
    const scoreArr = new Float64Array(langCount);
    const hitArr = new Uint16Array(langCount);
    const wordHitArr = new Uint16Array(langCount);
    const seenLang = new Uint32Array(langCount);
    let letterCount = 0;
    let arabicDefiniteWords = 0;

    const recordToken = (token: string, stamp: number): void => {
        if (tokens.has(token)) return;
        tokens.add(token);
        if (script === 'Arabic' && token.length >= 4 && token.startsWith('ال')) arabicDefiniteWords += 1;
        const entry = index.words.get(token);
        if (!entry) return;
        for (const langIdx of entry.langIndices) {
            scoreArr[langIdx]! += entry.weight;
            hitArr[langIdx]! += 1;
            if (seenLang[langIdx] !== stamp) {
                seenLang[langIdx] = stamp;
                wordHitArr[langIdx]! += 1;
            }
        }
    };

    // 步骤 2：单遍扫描词段完成 ASCII 快速计数、非 ASCII 附加符收集与功能词倒排打分。
    for (let i = 0; i < words.length; i += 1) {
        let lower = words[i]!.toLowerCase();
        let asciiLetters = 0;
        let ascii = true;
        for (let j = 0; j < lower.length; j += 1) {
            const code = lower.charCodeAt(j);
            if (code >= 0x80) { ascii = false; break; }
            if (((code - 97) >>> 0) < 26) asciiLetters += 1;
        }
        if (ascii) {
            letterCount += asciiLetters;
        } else {
            lower = lower.replaceAll('\u0307', '').replaceAll('\u2019', "'");
            let wordNonAscii: string[] | undefined;
            for (const ch of lower) {
                if (((ch.charCodeAt(0) - 97) >>> 0) < 26) {
                    letterCount += 1;
                } else if (LETTER_OR_MARK.test(ch)) {
                    letterCount += 1;
                    nonAsciiLetters.push(ch);
                    if (script === 'Latin') {
                        wordNonAscii ??= [];
                        wordNonAscii.push(ch);
                    }
                }
            }
            if (wordNonAscii) latinNonAsciiWords.push({word: lower, chars: wordNonAscii});
        }
        lowered.push(lower);
        const stamp = i + 1;
        const expanded = script === 'Latin' ? expandLatinWord(lower) : undefined;
        if (expanded) {
            for (let p = 0; p < expanded.length; p += 1) recordToken(expanded[p]!, stamp);
        } else {
            recordToken(lower, stamp);
        }
    }

    // 步骤 3：计算未过滤原始领先得分并构建正字法一致性校验器（含英语外来词容忍）。
    let rawTop1Idx = -1;
    let rawTop1Score = 0;
    let rawTop2Score = 0;
    for (let i = 0; i < langCount; i += 1) {
        const score = scoreArr[i]!;
        if (score > rawTop1Score) {
            rawTop2Score = rawTop1Score;
            rawTop1Score = score;
            rawTop1Idx = i;
        } else if (score > rawTop2Score) {
            rawTop2Score = score;
        }
    }
    const rawStrongestOther = (langIdx: number): number => (langIdx === rawTop1Idx ? rawTop2Score : rawTop1Score);

    const long = letterCount >= thresholds.longLetters;
    const maxViolations = long ? letterCount * thresholds.longMaxOrthographyViolationRatio : 0;
    const alwaysConsistent = (script === 'Latin' && latinNonAsciiWords.length === 0) || script === 'Devanagari';
    const orthoCache = alwaysConsistent ? undefined : new Map<string, boolean>();
    const consistentOrthography = (language: string): boolean => {
        if (alwaysConsistent) return true;
        const cached = orthoCache!.get(language);
        if (cached !== undefined) return cached;
        let result = true;
        if (script === 'Latin') {
            const extra = cachedCharSet(latinExtraSets, language, LATIN_EXTRA_LETTERS[language]!);
            const langIdx = index.languageIndex.get(language)!;
            let violations = 0;
            let violatingWords = 0;
            let loanOnly = true;
            let foreignFunctionViolation = false;
            for (const {word, chars} of latinNonAsciiWords) {
                let wordViolations = 0;
                for (const ch of chars) {
                    if (extra.has(ch)) continue;
                    wordViolations += 1;
                    if (!LOAN_DIACRITICS.has(ch)) loanOnly = false;
                }
                if (wordViolations > 0) {
                    violations += wordViolations;
                    violatingWords += 1;
                    if (word.length >= 2 && index.words.has(word)) foreignFunctionViolation = true;
                }
            }
            if (violations === 0) {
                result = true;
            } else if (language === 'en') {
                if (!loanOnly || foreignFunctionViolation) {
                    result = false;
                } else {
                    const score = scoreArr[langIdx]!;
                    const rawOther = rawStrongestOther(langIdx);
                    const twoLoan = violatingWords > 1 || violations > 2;
                    const [minLetters, minHits, minScore, minRatio] = twoLoan
                        ? [thresholds.longLetters, thresholds.decisiveMinHits, thresholds.decisiveMinScore, thresholds.decisiveLeadRatio]
                        : [25, 2, 1.25, 1.5];
                    result = violatingWords <= 2
                        && violations <= 3
                        && violations <= letterCount * 0.05
                        && letterCount >= minLetters
                        && hitArr[langIdx]! >= minHits
                        && score + SCORE_EPSILON >= minScore
                        && score + SCORE_EPSILON >= rawOther * minRatio;
                }
            } else {
                result = violations <= maxViolations && !foreignFunctionViolation;
            }
        } else if (script === 'Cyrillic') {
            const alphabet = cachedCharSet(cyrillicLetterSets, language, CYRILLIC_LETTERS[language]!);
            let violations = letterCount - nonAsciiLetters.length;
            for (const ch of nonAsciiLetters) {
                if (!alphabet.has(ch)) violations += 1;
            }
            result = violations <= maxViolations;
        } else {
            const foreign = cachedCharSet(arabicForeignSets, language, ARABIC_FOREIGN_LETTERS[language]!);
            let violations = 0;
            for (const ch of nonAsciiLetters) {
                if (foreign.has(ch)) violations += 1;
            }
            result = violations <= maxViolations;
        }
        orthoCache!.set(language, result);
        return result;
    };

    // 步骤 4：筛出正字法一致的前两名候选并判定是否达到快速领先门槛。
    let top1Idx = -1;
    let top1Score = 0;
    let top2Idx = -1;
    let top2Score = 0;
    for (let i = 0; i < langCount; i += 1) {
        const score = scoreArr[i]!;
        if (score === 0 || !consistentOrthography(index.languages[i]!)) continue;
        if (score > top1Score) {
            top2Idx = top1Idx;
            top2Score = top1Score;
            top1Score = score;
            top1Idx = i;
        } else if (score > top2Score) {
            top2Idx = i;
            top2Score = score;
        }
    }
    const top1Hits = top1Idx >= 0 ? hitArr[top1Idx]! : 0;
    const lexicalLeader = top1Idx >= 0 ? index.languages[top1Idx]! : undefined;
    const strongestOther = (langIdx: number): number => (langIdx === top1Idx ? top2Score : top1Score);

    const leader = lexicalLeader
        && top1Hits >= thresholds.foreignSentenceMinHits
        && top1Score + SCORE_EPSILON >= 0.75
        && top1Score > top2Score + SCORE_EPSILON
        ? lexicalLeader
        : undefined;

    return {
        index, lowered, letterCount, nonAsciiLetters, arabicDefiniteWords,
        scoreArr, hitArr, wordHitArr, top1Idx, top1Score, top1Hits, top2Idx, top2Score,
        lexicalLeader, leader, strongestOther, consistentOrthography,
    };
}

/** 检查非 ASCII 字母序列是否包含指定语言的高区分度专属正字法字母。 */
export function hasExclusiveLetter(language: string, nonAsciiLetters: readonly string[]): boolean {
    const source = EXCLUSIVE_LETTERS[language];
    if (!source) return false;
    const set = cachedCharSet(exclusiveLetterSets, language, source);
    for (const letter of nonAsciiLetters) {
        if (set.has(letter)) return true;
    }
    return false;
}
