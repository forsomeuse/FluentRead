/**
 * @file src/core/language/supplement.ts
 * 文件职责：为本地未知正文定义可补充语言证据的资格与采纳规则，防止平台检测掩盖混合语言、字形转换和技术原子。
 * 主要内容：仅接受最多一千零二十四字符的完整、单一统计文字长正文及其本地最佳猜测；按完整规范文本在内存复用一百二十八项资格结果，含未入选文本；排除引语但保留词内撇号，直接复用已有切词按子句边界和重叠词窗检查其他语言反证，并优先使用功能词快速领先检查减少重复统计调用；对高度互通近亲语组在无功能词领先时拦截统计分差过近或功能词无优势的猜测；平台须明确可靠、全部非零占比均属于同一个规范语言且合计为百分之百，才可补充这一猜测。
 * 模块边界：本文件是纯算法，不访问浏览器、页面语言、配置、计时器或网络；不改变原文、手动源语言和目标语言，也不把平台占比解释为识别概率。
 */

import {normalizeDetectedLanguageCode} from './codes';
import {identifyTextLanguage, normalizeLanguageEvidenceText} from './identify';
import {STATISTICAL_SCRIPT_LANGUAGES, type StatisticalScript} from './lexicon';
import {segmentScriptWords} from './scripts';
import {assessStatisticalLanguage, findFastFunctionWordLeader} from './statistical';
import {createLanguageDetectionCopy} from './technicalTokens';

const MIN_WORDS = 12;
const MIN_LETTERS = 80;
const MAX_TEXT_LENGTH = 1024;
const CANDIDATE_CACHE_LIMIT = 128;
const candidateCache = new Map<string, string | undefined>();
const WINDOW_WORDS = 8;
const WINDOW_STEP = 4;
const SCORE_EPSILON = 1e-9;
const CLOSE_SIBLING_MAX_GAP = 0.15;
const CLOSE_SIBLINGS: ReadonlyMap<string, readonly string[]> = (() => {
    const groups = [
        ['hr', 'bs', 'sr-Latn'],
        ['id', 'ms'],
        ['sr', 'mk', 'bg'],
        ['da', 'nb', 'nn'],
        ['cs', 'sk'],
        ['nl', 'af'],
        ['es', 'pt', 'gl', 'ca'],
    ];
    const map = new Map<string, readonly string[]>();
    for (const group of groups) {
        for (const lang of group) map.set(lang, group.filter(other => other !== lang));
    }
    return map;
})();
const SCRIPTS = new Set(['Latin', 'Cyrillic', 'Arabic', 'Devanagari']);
const CLAUSE_BOUNDARY = /[.!?;:。！？；：\n\u061F\u061B\u06D4\u0964\u0965]/u;
// 成对引语可能包含需要翻译的短外语；don't、don’t 等词内撇号不构成引语。
const SINGLE_QUOTED_TEXT = /(?<![\p{L}\p{M}\p{N}])(?:'[\s\S]*?'|‘[\s\S]*?’)(?![\p{L}\p{M}\p{N}])/u;

/** 返回可由独立平台证据确认的本地猜测；未入选的未知文本继续翻译。 */
export function getSupplementalLanguageCandidate(text: string): string | undefined {
    // 步骤 1：规范化文本并拒绝超限长度以免污染缓存或跳过保护。
    const value = normalizeLanguageEvidenceText(text);
    if (value.length > MAX_TEXT_LENGTH) return undefined;

    // 步骤 2：命中 LRU 缓存时刷新热度并返回既往资格结论。
    if (candidateCache.has(value)) {
        const cached = candidateCache.get(value);
        candidateCache.delete(value);
        candidateCache.set(value, cached);
        return cached;
    }

    // 步骤 3：计算新资格结论并写入有界 LRU 缓存。
    const candidate = evaluateSupplementalCandidate(value);
    candidateCache.set(value, candidate);
    if (candidateCache.size > CANDIDATE_CACHE_LIMIT) candidateCache.delete(candidateCache.keys().next().value!);
    return candidate;
}

/** 缓存缺失时检查完整原文，不截断尾部或放宽任何反证。 */
function evaluateSupplementalCandidate(value: string): string | undefined {
    // 步骤 1：过滤引语、替代符、非 unknown 状态及包含技术标识符/版本名称的文本。
    if (/["“”«»「」『』\uFFFC\uFFFD]/u.test(value) || SINGLE_QUOTED_TEXT.test(value)) return undefined;
    const local = identifyTextLanguage(value);
    if (local.status !== 'unknown' || !local.bestGuess) return undefined;
    const copy = createLanguageDetectionCopy(value);
    if (copy.identifiers || copy.versionedNames) return undefined;

    // 步骤 2：确认全文为单一统计文字且词数、字母数及规范猜测满足门槛。
    const words = segmentScriptWords(copy.text);
    const script = words[0]?.script;
    if (!script || !SCRIPTS.has(script) || words.some(word => word.script !== script)) return undefined;
    if (words.length < MIN_WORDS || words.reduce((sum, word) => sum + word.letters, 0) < MIN_LETTERS) return undefined;
    const language = normalizeDetectedLanguageCode(local.bestGuess);
    const statisticalScript = script as StatisticalScript;
    if (!STATISTICAL_SCRIPT_LANGUAGES[statisticalScript].includes(language)) return undefined;

    const conflicts = (assessment: ReturnType<typeof assessStatisticalLanguage>): boolean => {
        const evidence = assessment.language ?? assessment.functionWordLeader;
        return evidence !== undefined && evidence !== language;
    };
    const sliceConflicts = (slice: readonly string[]): boolean => {
        const fast = findFastFunctionWordLeader(statisticalScript, slice);
        if (fast.leader !== undefined) return fast.leader !== language;
        return conflicts(assessStatisticalLanguage(statisticalScript, slice));
    };

    // 步骤 3：整段正字法与近亲语组复核，拦截统计接近或无功能词优势的猜测。
    const wordTexts = words.map(word => word.text);
    const whole = assessStatisticalLanguage(statisticalScript, wordTexts);
    if (whole.reason === 'orthography' || conflicts(whole)) return undefined;
    const siblings = CLOSE_SIBLINGS.get(language);
    if (siblings && whole.functionWordLeader !== language) {
        const topScore = whole.candidates[0]!.score;
        const candidateScore = whole.functionWordScores[language]!;
        if (siblings.some(sibling => whole.functionWordScores[sibling]! + SCORE_EPSILON >= candidateScore)
            || whole.candidates.some(item => topScore - item.score <= CLOSE_SIBLING_MAX_GAP && siblings.includes(item.language))) {
            return undefined;
        }
    }

    // 步骤 4：沿已有切词偏移逐子句与重叠滑窗检查异语反证。
    let clauseStart = 0;
    for (let index = 1; index <= words.length; index += 1) {
        if (index < words.length && !CLAUSE_BOUNDARY.test(copy.text.slice(words[index - 1]!.end, words[index]!.start))) {
            continue;
        }
        if (sliceConflicts(wordTexts.slice(clauseStart, index))) return undefined;
        clauseStart = index;
    }
    for (let start = 0; start < wordTexts.length; start += WINDOW_STEP) {
        if (sliceConflicts(wordTexts.slice(start, start + WINDOW_WORDS))) return undefined;
    }
    return language;
}

/** 严格验证不可信平台返回值，只输出与本地候选一致的规范语言。 */
export function acceptSupplementalLanguage(candidate: string, result: unknown): string | undefined {
    // 步骤 1：校验平台检测结果结构及可靠性标记。
    if (!result || typeof result !== 'object') return undefined;
    const evidence = result as {isReliable?: unknown; languages?: unknown};
    if (evidence.isReliable !== true || !Array.isArray(evidence.languages) || evidence.languages.length === 0) return undefined;

    // 步骤 2：逐项确认所有非零占比均归属目标候选且总和恰好为 100。
    let total = 0;
    for (const item of evidence.languages) {
        if (!item || typeof item !== 'object') return undefined;
        const {language, percentage} = item as {language?: unknown; percentage?: unknown};
        if (typeof percentage !== 'number' || !Number.isInteger(percentage) || percentage < 0 || percentage > 100) return undefined;
        if (percentage > 0 && normalizeDetectedLanguageCode(language as string) !== candidate) return undefined;
        total += percentage;
    }
    return total === 100 ? candidate : undefined;
}
