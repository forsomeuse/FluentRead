/**
 * @file src/core/language/embeddedLatinRules.ts
 * 文件职责：实现内嵌 Latin 片段中的命名片段接纳（规则 4）与已确认中日韩正文小写术语接纳（规则 6），以及共享上下文类型定义。
 * 主要内容：导出 EmbeddedRunContext、tryAcceptNamedSpan 与 tryAcceptCjkLowerTerm，将高分支密度的命名枚举与 CJK 小写术语判定从 embeddedLatin.ts 主扫描循环中拆出。
 * 模块边界：位于 src/core/language 内部层，仅单向依赖 scripts.ts、technicalTokens.ts、lexicon.ts 与 latinProseRules.ts；不处理整句切分、缓存或统计评估。
 */

import {type ScriptWord} from './scripts';
import {
    classifyEmbeddedLatinWord,
    isAcronymWord,
    isMixedCaseName,
    isNameVariantWord,
    isTechnicalAbbreviation,
} from './technicalTokens';
import {isLatinFunctionWord} from './lexicon';
import {
    ALL_CAPS_PROSE_VETO,
    BOUNDARY_PROSE_MARKERS,
    CHINESE_GLOSS_AFTER,
    CHINESE_TERM_INTRODUCTION,
    GLOSS_NAME_PATTERN,
    isNameHead,
    LOWER_TERM_PATTERN,
    NAME_WORD_GAP,
    NATIVE_NAME_MIN_LETTERS,
    PROSE_IMPERATIVE_VETO,
    SINGLE_LETTER_CODE_HEAD_VETO,
    SINGLE_UPPER_CODE_PATTERN,
    splitRunEntries,
    TITLE_WORD_PATTERN,
    type SentenceInfo,
} from './latinProseRules';

export interface EmbeddedRunContext {
    copy: string; words: readonly ScriptWord[]; sentence: SentenceInfo;
    runStart: number; runEnd: number; run: readonly ScriptWord[];
    first: ScriptWord; last: ScriptWord; span: string;
    peeled: {start: number; end: number; wrapped: boolean};
    nativeGroup: string | undefined; blockNativeLetters: number; sentenceNativeLetters: number;
    totalHanCount: number; hasChineseContext: boolean; isConfirmedCjk: boolean;
    previous: ScriptWord | undefined; next: ScriptWord | undefined;
    beforeGap: string; afterGap: string; prevIsNative: boolean; nextIsNative: boolean;
    nativeBefore: boolean; nativeAfter: boolean; clauseBefore: boolean; clauseAfter: boolean;
    beforeSnippet: string; afterSnippet: string; hasDigitBefore: boolean; hasEqualsAdjacent: boolean;
    technicalRole: boolean; hasTechContext: boolean; embeddedNames: Map<ScriptWord, number>;
}

/** 规则 4：判定并接纳命名片段（TitleCase/MixedCase/Acronym/连字符/所有格/顿号及斜杠枚举）。 */
export function tryAcceptNamedSpan(ctx: EmbeddedRunContext): boolean {
    const {
        copy, run, first, span, peeled, nativeGroup, previous, beforeGap,
        nativeBefore, nativeAfter, clauseBefore, clauseAfter, beforeSnippet,
        afterSnippet, hasChineseContext, technicalRole, sentenceNativeLetters, embeddedNames,
    } = ctx;

    // 步骤 1：长度与分隔符校验，优先处理中文命名/使用语境中的术语互注。
    if (span.length > 64 || !NAME_WORD_GAP.test(span.replace(/[\p{L}\p{M}'’]+/gu, ' '))) return false;
    const hasDunhao = span.includes('、');
    const hasSlash = span.includes('/');
    const entries = (hasDunhao || hasSlash) ? splitRunEntries(copy, run, /[、/]/u) : [run];
    const introducedChineseTerm = hasChineseContext && nativeBefore
        && (technicalRole || CHINESE_TERM_INTRODUCTION.test(beforeSnippet));
    const hasChineseGloss = introducedChineseTerm && (CHINESE_GLOSS_AFTER.test(afterSnippet)
        || (peeled.wrapped && /^[（(]$/u.test(copy[peeled.start]!)));
    if (hasChineseGloss && GLOSS_NAME_PATTERN.test(span)
        && run.every(word => !PROSE_IMPERATIVE_VETO.has(word.text.toLowerCase())
            && !BOUNDARY_PROSE_MARKERS.has(word.text.toLowerCase()))) {
        for (const word of run) embeddedNames.set(word, 2 / run.length);
        return true;
    }

    // 步骤 2：校验各枚举条目形状及非 CJK 文字多词结构要求。
    if (entries.some(entry => entry.length > 3)) return false;
    const hasNamedAlternative = introducedChineseTerm && nativeAfter && hasSlash
        && entries.some(entry => entry.length === 1 && isNameHead(entry[0]!));
    if (nativeGroup !== 'CJK' && entries.some(entry => {
        if (entry.length <= 1) return false;
        const entrySpan = copy.slice(entry[0]!.start, entry.at(-1)!.end);
        return !entry.some(word => isMixedCaseName(word.text) || isAcronymWord(word.text))
            && !entrySpan.includes('-');
    })) return false;

    const everyNamedShape = entries.every(entry => entry.every((word, position) => {
        if (classifyEmbeddedLatinWord(word.text).role !== 'prose') return true;
        if (TITLE_WORD_PATTERN.test(word.text)) return true;
        if (position > 0 && isNameVariantWord(word.text) && isNameHead(entry[0]!)) return true;
        if (hasNamedAlternative && entry.length === 2 && position === 1 && isNameHead(entry[0]!)
            && LOWER_TERM_PATTERN.test(word.text) && !PROSE_IMPERATIVE_VETO.has(word.text)) return true;
        if (position > 0 && LOWER_TERM_PATTERN.test(word.text)
            && copy.slice(entry[position - 1]!.end, word.start) === '-'
            && isNameHead(entry[0]!)) return true;
        return false;
    }));
    if (!everyNamedShape) return false;

    // 步骤 3：单词普通 TitleCase 单独处理点号/括号粘连反证与邻接条件。
    if (run.length === 1 && TITLE_WORD_PATTERN.test(first.text)) {
        if (BOUNDARY_PROSE_MARKERS.has(first.text.toLowerCase()) && !technicalRole) return false;
        const gluedLatin = /^\.[A-Za-z]|^\([a-z]/u.test(copy.slice(first.end, first.end + 2))
            || /[A-Za-z]\.$/u.test(copy.slice(Math.max(0, first.start - 2), first.start));
        if (gluedLatin) return false;
        if (nativeBefore || nativeAfter || (sentenceNativeLetters >= 3 && (clauseBefore || clauseAfter))) {
            embeddedNames.set(first, nativeBefore && nativeAfter ? 1.5 : 2);
            return true;
        }
        return false;
    }

    // 步骤 4：多词命名片段需通过祈使词反证、枚举边界与双侧母语保护后按权登记。
    const hasVariantTail = entries.some(entry => entry.length >= 2
        && entry.some((word, position) => position > 0 && isNameVariantWord(word.text) && isNameHead(entry[0]!)));
    const structured = hasVariantTail || span.includes('-')
        || run.some(word => isMixedCaseName(word.text) || isAcronymWord(word.text));
    if (!structured && entries.some(entry => entry.length >= 2
        && entry.some(word => PROSE_IMPERATIVE_VETO.has(word.text.toLowerCase())))) return false;
    if (!nativeBefore && !nativeAfter && !technicalRole) return false;
    if (hasDunhao && run.length > 3 && !structured && entries.every(entry => entry.length > 1)) return false;
    if (!nativeBefore && !structured && !technicalRole && previous !== undefined
        && !/^[ \t]*[:：、/][ \t]*$/u.test(beforeGap)) return false;
    if (!nativeAfter && run.length > 1 && !structured && !technicalRole) return false;

    const weight = nativeBefore && nativeAfter ? 1.5 : 2;
    for (const word of run) {
        embeddedNames.set(word, classifyEmbeddedLatinWord(word.text).role === 'format'
            ? 0 : hasDunhao ? weight : weight / run.length);
    }
    return true;
}

/** 规则 6：在已确认中日韩正文中接纳 1–2 词小写内嵌术语及单大写字母代号尾词。 */
export function tryAcceptCjkLowerTerm(ctx: EmbeddedRunContext): void {
    const {
        copy, sentence, run, first, span, peeled, previous, next, beforeGap, afterGap,
        prevIsNative, nextIsNative, nativeBefore, nativeAfter, clauseBefore, clauseAfter,
        hasDigitBefore, hasEqualsAdjacent, hasTechContext, embeddedNames,
    } = ctx;

    // 步骤 1：仅在句内汉字/母语充足且无数字/等号邻接时启动小写术语判断。
    if (ctx.nativeGroup !== 'CJK' || !ctx.isConfirmedCjk || sentence.nativeLetters < NATIVE_NAME_MIN_LETTERS
        || hasDigitBefore || hasEqualsAdjacent) return;

    // 步骤 2：处理单词小写术语（双侧母语、包装、子句边界或句首/句尾）。
    if (run.length === 1 && LOWER_TERM_PATTERN.test(first.text)
        && !BOUNDARY_PROSE_MARKERS.has(first.text)) {
        const cjkClauseAfter = clauseAfter
            || (next !== undefined && /^[ \t]*[，、；：/]/u.test(afterGap))
            || (nextIsNative && /^(?:[ \t]*[（【)）\]】]|[ \t]+[(\[])/u.test(afterGap));
        const cjkClauseBefore = clauseBefore
            || (previous !== undefined && /[，、；：][ \t]*$/u.test(beforeGap))
            || (prevIsNative && /[)）\]】][ \t]*$/u.test(beforeGap));
        const sentenceStartTerm = previous === undefined && (nativeAfter || clauseAfter);
        const sentenceEndTerm = next === undefined && nativeBefore;
        const nonProseClauseAdj = !PROSE_IMPERATIVE_VETO.has(first.text)
            && ((nativeBefore && cjkClauseAfter) || (cjkClauseBefore && nativeAfter));
        if ((nativeBefore && nativeAfter) || (peeled.wrapped && (nativeBefore || nativeAfter))
            || nonProseClauseAdj) {
            embeddedNames.set(first, 1.5);
            return;
        }
        if (sentenceStartTerm || sentenceEndTerm) {
            embeddedNames.set(first, 2);
        }
        return;
    }

    // 步骤 3：处理双词小写术语或“小写词 + 单大写字母代号”组合。
    if (run.length === 2 && !span.includes('、')
        && run.every(word => !BOUNDARY_PROSE_MARKERS.has(word.text.toLowerCase())
            && !PROSE_IMPERATIVE_VETO.has(word.text.toLowerCase()))) {
        const midGap = copy.slice(run[0]!.end, run[1]!.start);
        const isSpaceOrHyphen = /^[ \t-]+$/u.test(midGap);
        const isTechSlash = /^[ \t]*\/[ \t]*$/u.test(midGap) && hasTechContext;
        const anchoredHead = (isTechnicalAbbreviation(run[0]!.text)
            || isMixedCaseName(run[0]!.text) || isAcronymWord(run[0]!.text))
            && LOWER_TERM_PATTERN.test(run[1]!.text);
        const strongCjkEmbeddedPair = (nativeBefore && nativeAfter)
            || (clauseBefore && nativeAfter)
            || (nativeBefore && clauseAfter);
        const lowerHead = LOWER_TERM_PATTERN.test(run[0]!.text);
        const trailingSlashToNative = nativeBefore && nextIsNative && /^[ \t]*\/[ \t]*$/u.test(afterGap);
        const lowercasePair = lowerHead && (
            ((hasTechContext || midGap.includes('-') || strongCjkEmbeddedPair)
                && LOWER_TERM_PATTERN.test(run[1]!.text))
            || ((strongCjkEmbeddedPair || trailingSlashToNative) && isSpaceOrHyphen
                && SINGLE_UPPER_CODE_PATTERN.test(run[1]!.text)
                && !ALL_CAPS_PROSE_VETO.has(run[0]!.text)
                && !SINGLE_LETTER_CODE_HEAD_VETO.has(run[0]!.text)
                && !isLatinFunctionWord(run[0]!.text))
        );
        if ((isSpaceOrHyphen || isTechSlash) && (anchoredHead || lowercasePair)
            && ((nativeBefore && nativeAfter)
                || (nativeBefore && (clauseAfter || trailingSlashToNative || next === undefined))
                || ((clauseBefore || previous === undefined) && nativeAfter))) {
            for (const word of run) embeddedNames.set(word, 1);
        }
    }
}
