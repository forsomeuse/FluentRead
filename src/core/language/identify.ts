/**
 * @file src/core/language/identify.ts
 * 文件职责：对一段待翻译文本给出与目标语言无关的语言识别结论，是全文、悬浮、标题、划词和共享翻译客户端同目标跳过判断的统一纯文本证据来源。
 * 主要内容：编排 latinProseRules.ts 与 embeddedLatin.ts，完成纯非 Latin/纯 Latin 快路径、CJK 简繁与日韩反证、统计文字逐句异语反证（修复单候选时 second!.score 越界风险）及有界 LRU 缓存；重导出 normalizeLanguageEvidenceText 与 hasStandaloneLatinProse 保持兼容出口。
 * 模块边界：位于 src/core/language 编排层，不比较目标语言、不读取配置或页面 lang、不修改原文与 DOM；配置语言匹配与各功能入口语义由 detect.ts 负责。
 */

import {classifyChineseHan, hasSimplifiedChineseEvidence, hasTraditionalChineseEvidence} from './chineseText';
import {SCRIPT_UNIQUE_LANGUAGES, hasScriptUniqueVeto, segmentScriptWords, type ScriptWord, type WritingScript} from './scripts';
import {assessStatisticalLanguage, findFastFunctionWordLeader} from './statistical';
import {classifyEmbeddedLatinWord, createLanguageDetectionCopy, isAcronymWord, isMixedCaseName} from './technicalTokens';
import {ENGLISH_FUNCTION_WORDS, type StatisticalScript} from './lexicon';
import {
    ABBREVIATIONS_BEFORE_DOT,
    CJK_SCRIPTS,
    hasStandaloneLatinProse,
    normalizeLanguageEvidenceText,
    SENTENCE_BOUNDARY_GAP,
    SHORT_FOREIGN_GREETINGS,
    writingGroup,
} from './latinProseRules';
import {analyzeEmbeddedLatin, assessEmbeddedWords} from './embeddedLatin';

export {hasStandaloneLatinProse, normalizeLanguageEvidenceText};

export type LanguageIdentificationStatus = 'empty' | 'identified' | 'unknown' | 'mixed';

export interface LanguageIdentification {
    status: LanguageIdentificationStatus;
    /** 可信归属的规范语言代码；简繁字形相同的中文同时属于 zh-Hans 与 zh-Hant。 */
    languages: readonly string[];
    /** 不可信时的最佳猜测，仅供选择朗读音色或模型语言等非跳过用途。 */
    bestGuess?: string;
    method?: 'script' | 'chinese' | 'japanese' | 'korean' | 'statistical' | 'lexical-only';
}

const STATISTICAL_SCRIPTS = new Set<WritingScript>(['Latin', 'Cyrillic', 'Arabic', 'Devanagari']);
const IDENTIFICATION_CACHE_LIMIT = 512;
const CACHEABLE_TEXT_LENGTH = 4096;
const MIXED_SENTENCE_MIN_WORDS = 3;
const MIXED_SENTENCE_MIN_LETTERS = 12;
/** 现代韩文汉字通常是 1–6 字名词，连续 8 个及以上汉字按中文句子处理。 */
const KOREAN_MAX_HANJA_RUN = 8;

const EMPTY: LanguageIdentification = Object.freeze({status: 'empty', languages: Object.freeze([])});
const UNKNOWN: LanguageIdentification = Object.freeze({status: 'unknown', languages: Object.freeze([])});
const MIXED: LanguageIdentification = Object.freeze({status: 'mixed', languages: Object.freeze([])});
const EMPTY_NAME_MAP: ReadonlyMap<ScriptWord, number> = new Map();
const EMPTY_FOREIGN_SET: ReadonlySet<ScriptWord> = new Set();

const identificationCache = new Map<string, LanguageIdentification>();
let lastCacheKey: string | undefined;
let lastCacheValue: LanguageIdentification | undefined;

/** 清空语言识别结果缓存与最近一次精确命中槽位。 */
export function clearLanguageIdentificationCache(): void {
    identificationCache.clear();
    lastCacheKey = undefined;
    lastCacheValue = undefined;
}

function identified(languages: readonly string[], method: NonNullable<LanguageIdentification['method']>): LanguageIdentification {
    return Object.freeze({status: 'identified', languages: Object.freeze([...languages]), bestGuess: languages[0], method});
}

function unknown(bestGuess?: string): LanguageIdentification {
    return bestGuess ? Object.freeze({status: 'unknown', languages: Object.freeze([]), bestGuess}) : UNKNOWN;
}

/** 提取统计文字词段：Latin 保留全大写英语功能词，并在存在正文词时过滤独立 #标签 / $代码。 */
function statisticalWords(copy: string, words: readonly ScriptWord[], script: StatisticalScript): string[] {
    // 步骤 1：非 Latin 文字直接收集对应脚本词段。
    if (script !== 'Latin') {
        const result: string[] = [];
        for (const word of words) {
            if (word.script === script) result.push(word.text);
        }
        return result;
    }

    // 步骤 2：Latin 文字过滤内部大写名称、非功能词全大写缩写与正文外社交标签/股票代码。
    const prose: string[] = [];
    const fallback: string[] = [];
    for (const word of words) {
        if (word.script !== 'Latin') continue;
        if (isMixedCaseName(word.text)) continue;
        const before = word.start > 0 ? copy[word.start - 1]! : '';
        const isSocialTag = (before === '#' || (before === '$' && /^[A-Z]{1,6}$/u.test(word.text)))
            && (word.start <= 1 || !/\p{L}/u.test(copy[word.start - 2]!));
        if (isSocialTag) {
            fallback.push(word.text);
            continue;
        }
        if (isAcronymWord(word.text) && !ENGLISH_FUNCTION_WORDS.has(word.text.toLowerCase())) continue;
        prose.push(word.text);
    }
    return prose.length > 0 ? prose : fallback;
}

/** 筛选单个句子或子句切片中参与统计评估的同文字词段并累计字母数。 */
function filterStatisticalSegment(segment: readonly ScriptWord[], script: StatisticalScript): {filtered: string[]; letters: number} {
    let letters = 0;
    const filtered: string[] = [];
    for (const word of segment) {
        if (word.script !== script) continue;
        if (script === 'Latin') {
            if (isMixedCaseName(word.text)) continue;
            if (isAcronymWord(word.text) && !ENGLISH_FUNCTION_WORDS.has(word.text.toLowerCase())) continue;
        }
        filtered.push(word.text);
        letters += word.letters;
    }
    return {filtered, letters};
}

/**
 * 已可信识别整段后逐句（以及单句引号/逗号双语子句）检查是否夹带外语：
 * 直接复用已有切词偏移，优先用快速功能词领先检查省去重复 franc-min 调用。
 */
function containsForeignSentence(
    copy: string,
    words: readonly ScriptWord[],
    script: StatisticalScript,
    language: string,
): boolean {
    // 步骤 1：按句末标点分组既有切词数组（排除常见缩写点号）。
    const sentences: ScriptWord[][] = [];
    let current: ScriptWord[] = [];
    for (let index = 0; index < words.length; index += 1) {
        const word = words[index]!;
        if (current.length > 0) {
            const previous = words[index - 1]!;
            const gap = copy.slice(previous.end, word.start);
            const isAbbrevDot = gap.trim() === '.' && ABBREVIATIONS_BEFORE_DOT.has(previous.text.toLowerCase());
            if (!isAbbrevDot && SENTENCE_BOUNDARY_GAP.test(gap)) {
                sentences.push(current);
                current = [];
            }
        }
        current.push(word);
    }
    sentences.push(current);

    // 步骤 2：单句场景检查引号内引文与逗号分隔子句是否夹带外语。
    if (sentences.length < 2) {
        if (/["“]/u.test(copy)) {
            for (const match of copy.matchAll(/"([^"\n]{8,240})"|“([^”\n]{8,240})”/gu)) {
                const body = match[1] ?? match[2]!;
                const {filtered, letters} = filterStatisticalSegment(segmentScriptWords(body), script);
                if (filtered.length < 4 || letters < 14) continue;
                const fast = findFastFunctionWordLeader(script, filtered);
                if (fast.leader !== undefined && fast.leader !== language && (fast.score >= 1 || fast.hits >= 3)) return true;
            }
        }
        if (!copy.includes(',')) return false;
        const clauses: ScriptWord[][] = [];
        let clause: ScriptWord[] = [];
        for (let index = 0; index < words.length; index += 1) {
            const word = words[index]!;
            if (clause.length > 0 && copy.slice(words[index - 1]!.end, word.start).includes(',')) {
                clauses.push(clause);
                clause = [];
            }
            clause.push(word);
        }
        clauses.push(clause);
        if (clauses.length < 2) return false;
        for (const segment of clauses) {
            const {filtered, letters} = filterStatisticalSegment(segment, script);
            if (filtered.length < 4 || letters < 14) continue;
            const fast = findFastFunctionWordLeader(script, filtered);
            if (fast.leader !== undefined && fast.leader !== language
                && (fast.score >= 1.5 || assessStatisticalLanguage(script, filtered).language === fast.leader)) return true;
        }
        return false;
    }

    // 步骤 3：多句场景逐句执行快速功能词领先检查、短问候检测与统计复核。
    for (const sentenceWords of sentences) {
        const {filtered, letters} = filterStatisticalSegment(sentenceWords, script);
        if (filtered.length < 2 || letters < 6) continue;
        const fast = findFastFunctionWordLeader(script, filtered);
        if (fast.leader === language) continue;
        if (fast.leader !== undefined
            && (fast.score >= 1.5 || (letters < MIXED_SENTENCE_MIN_LETTERS && fast.score >= 1))) {
            return true;
        }
        if (script === 'Latin' && language === 'en'
            && filtered.some(word => SHORT_FOREIGN_GREETINGS.has(word.toLowerCase()))) return true;
        if (filtered.length < MIXED_SENTENCE_MIN_WORDS || letters < MIXED_SENTENCE_MIN_LETTERS) continue;
        const assessment = assessStatisticalLanguage(script, filtered);
        if (assessment.language !== undefined && assessment.language !== language) return true;
        const top = assessment.candidates[0];
        const secondScore = assessment.candidates[1]?.score ?? 0;
        if (assessment.functionWordLeader !== undefined && assessment.functionWordLeader !== language) {
            const strongParagraphMatch = top?.language === language
                && (top.score - secondScore) >= 0.15;
            if (!strongParagraphMatch) return true;
        }
        if (top && top.language !== language) {
            const topFw = assessment.functionWordScores[top.language] ?? 0;
            const langFw = assessment.functionWordScores[language]!;
            if (langFw === 0 && topFw >= 1 && (top.score - secondScore) >= 0.08) return true;
        }
    }
    return false;
}

/** 针对中日韩主导文本执行嵌入反证、假名/谚文中文互斥检查及简繁归属判断。 */
function identifyCjk(
    copy: string,
    words: readonly ScriptWord[],
    versionedNames: number,
    embeddedNames: ReadonlyMap<ScriptWord, number>,
    foreignWords: ReadonlySet<ScriptWord>,
    counts: {Han: number; Kana: number; Hangul: number},
    chineseScript: ReturnType<typeof classifyChineseHan>,
): LanguageIdentification {
    // 步骤 1：校验嵌入外语正文与内嵌名称权重占比上限。
    const native = counts.Han + counts.Kana + counts.Hangul;
    const embedded = assessEmbeddedWords(words, word => CJK_SCRIPTS.has(word.script), versionedNames, embeddedNames, foreignWords);
    if (embedded.foreignProse || (counts.Kana > 0 && counts.Hangul > 0)) return MIXED;
    if (embedded.nameWeight * 2 > native) return UNKNOWN;

    // 步骤 2：假名文本检查简繁/中文句法反证后判定为日文。
    if (counts.Kana > 0) {
        let han = '';
        for (const word of words) {
            if (word.script === 'Han') han += word.text;
        }
        return hasSimplifiedChineseEvidence(han) || hasTraditionalChineseEvidence(han)
            || copy.split(/[^\p{Script=Han}\p{P}\p{Z}\p{N}\s]+/u)
                .some(passage => /\p{Script=Han}.*\p{Script=Han}/u.test(passage) && classifyChineseHan(passage) !== undefined)
            ? MIXED
            : identified(['ja'], 'japanese');
    }

    // 步骤 3：谚文文本检查简体字、汉字占比与长汉字段反证后判定为韩文。
    if (counts.Hangul > 0) {
        let han = '';
        let longestHanRun = 0;
        for (const word of words) {
            if (word.script === 'Han') {
                han += word.text;
                if (word.letters > longestHanRun) longestHanRun = word.letters;
            }
        }
        return hasSimplifiedChineseEvidence(han) || counts.Han > counts.Hangul || longestHanRun >= KOREAN_MAX_HANJA_RUN
            ? MIXED
            : identified(['ko'], 'korean');
    }

    // 步骤 4：纯汉字文本返回共享中文、明确简繁或未知中文猜测。
    if (chineseScript === 'shared') return identified(['zh-Hans', 'zh-Hant'], 'chinese');
    return chineseScript ? identified([`zh-${chineseScript}`], 'chinese') : unknown('zh');
}

/** 快速检测字符串是否包含任意 Unicode 字母（高频 ASCII/CJK/假名/谚文走数值快路径）。 */
function hasAnyLetter(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if ((code >= 0x41 && code <= 0x5A) || (code >= 0x61 && code <= 0x7A)
            || (code >= 0x4E00 && code <= 0x9FFF)
            || (code >= 0x3041 && code <= 0x3096)
            || (code >= 0x30A1 && code <= 0x30FA)
            || (code >= 0xAC00 && code <= 0xD7A3)) {
            return true;
        }
        if (code >= 0x80) return /\p{L}/u.test(value);
    }
    return false;
}

/** 执行无缓存的完整语言识别流水线（遮蔽→切词→内嵌 Latin 分类→主文字选举→专用判定）。 */
function identifyUncached(value: string): LanguageIdentification {
    // 步骤 1：空文本早退，生成技术标识符遮蔽副本并按书写体系切词。
    if (!hasAnyLetter(value)) return EMPTY;
    const detectionCopy = createLanguageDetectionCopy(value);
    const words = segmentScriptWords(detectionCopy.text);
    if (words.length === 0) return UNKNOWN;

    // 步骤 2：统计书写体系分布并在混合 Latin/非 Latin 文本上运行统一内嵌 Latin 分类器。
    const cjkCounts = {Han: 0, Kana: 0, Hangul: 0};
    let hasLatin = false;
    let hasNonLatin = false;
    for (const word of words) {
        if (word.script === 'Latin') hasLatin = true;
        else {
            hasNonLatin = true;
            if (word.script === 'Han' || word.script === 'Kana' || word.script === 'Hangul') {
                cjkCounts[word.script] += word.letters;
            }
        }
    }
    const chineseScript = cjkCounts.Han > 0 && cjkCounts.Kana === 0 && cjkCounts.Hangul === 0
        ? classifyChineseHan(detectionCopy.text)
        : undefined;
    let embeddedNames: ReadonlyMap<ScriptWord, number> = EMPTY_NAME_MAP;
    let foreignWords: ReadonlySet<ScriptWord> = EMPTY_FOREIGN_SET;
    if (hasLatin && hasNonLatin) {
        const analysis = analyzeEmbeddedLatin(
            detectionCopy.text, words, detectionCopy.versionedNames,
            chineseScript, cjkCounts.Kana > 0, cjkCounts.Hangul > 0,
        );
        embeddedNames = analysis.embeddedNames;
        foreignWords = analysis.foreignWords;
    }

    // 步骤 3：按非名称字母权重选出主导书写体系。
    const weights = new Map<string, number>();
    for (const word of words) {
        const group = writingGroup(word);
        const contributes = word.script !== 'Latin'
            || (!hasNonLatin && (classifyEmbeddedLatinWord(word.text).role === 'prose'
                || (isAcronymWord(word.text) && ENGLISH_FUNCTION_WORDS.has(word.text.toLowerCase()))))
            || foreignWords.has(word)
            || (hasNonLatin && !embeddedNames.has(word) && classifyEmbeddedLatinWord(word.text).role === 'prose');
        if (contributes) weights.set(group, (weights.get(group) ?? 0) + word.letters);
    }
    const ranked = [...weights].sort((left, right) => right[1] - left[1]);
    if (ranked.length === 0 || (ranked[1] && ranked[1][1] === ranked[0]![1])) return UNKNOWN;
    const main = ranked[0]![0];
    if (main === 'CJK') {
        return identifyCjk(detectionCopy.text, words, detectionCopy.versionedNames, embeddedNames, foreignWords, cjkCounts, chineseScript);
    }

    // 步骤 4：校验嵌入外语正文后分派单一文字语言或统计语言识别（含逐句异语反证）。
    const script = main as WritingScript;
    if (hasNonLatin) {
        const embedded = assessEmbeddedWords(words, word => word.script === script, script === 'Latin' ? 0 : detectionCopy.versionedNames, embeddedNames, foreignWords);
        if (embedded.foreignProse) return MIXED;
        if (script !== 'Latin' && embedded.nameWeight * 2 > weights.get(script)!) return UNKNOWN;
    }
    const scriptLanguage = SCRIPT_UNIQUE_LANGUAGES[script];
    if (scriptLanguage) {
        if (weights.get(script)! < 2 || hasScriptUniqueVeto(script, detectionCopy.text)) return UNKNOWN;
        return identified([scriptLanguage], 'script');
    }
    if (!STATISTICAL_SCRIPTS.has(script)) return UNKNOWN;
    const statisticalScript = script as StatisticalScript;
    const assessment = assessStatisticalLanguage(statisticalScript, statisticalWords(detectionCopy.text, words, statisticalScript));
    if (!assessment.language) return unknown(assessment.bestGuess);
    if (containsForeignSentence(detectionCopy.text, words, statisticalScript, assessment.language)) return MIXED;
    return identified([assessment.language], assessment.reason === 'lexical-only' ? 'lexical-only' : 'statistical');
}

/** 识别文本语言；只以文本为缓存键，目标语言、排除语言或源语言变化都会重新比较而不会复用旧结论。 */
export function identifyTextLanguage(text: string): LanguageIdentification {
    // 步骤 1：优先命中最近一次精确槽位或原始文本 LRU 缓存。
    if (text === lastCacheKey) return lastCacheValue!;
    const directHit = identificationCache.get(text);
    if (directHit) {
        identificationCache.delete(text);
        identificationCache.set(text, directHit);
        lastCacheKey = text;
        lastCacheValue = directHit;
        return directHit;
    }

    // 步骤 2：规范空白后拒绝超长键入缓存，再次检查规范化缓存键。
    const value = normalizeLanguageEvidenceText(text);
    if (value.length > CACHEABLE_TEXT_LENGTH) return identifyUncached(value);
    const cached = value === text ? undefined : identificationCache.get(value);
    if (cached) {
        identificationCache.delete(value);
        identificationCache.set(value, cached);
        lastCacheKey = value;
        lastCacheValue = cached;
        return cached;
    }

    // 步骤 3：执行识别并写入有界 LRU 缓存。
    const result = identifyUncached(value);
    identificationCache.set(value, result);
    if (identificationCache.size > IDENTIFICATION_CACHE_LIMIT) {
        identificationCache.delete(identificationCache.keys().next().value!);
    }
    lastCacheKey = value;
    lastCacheValue = result;
    return result;
}
