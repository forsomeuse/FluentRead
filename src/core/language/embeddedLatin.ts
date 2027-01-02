/**
 * @file src/core/language/embeddedLatin.ts
 * 文件职责：执行非 Latin 正文（主要是中日韩）内嵌 Latin 片段的统一分类与外语反证主循环，并汇总非主文字嵌入权重。
 * 主要内容：委托同目录 embeddedLatinRules.ts 处理命名枚举（规则 4）与 CJK 小写术语（规则 6），在主扫描循环中协调短中文技术标签、引文/外语反证、社交标签/代码、单/双词全大写缩写与技术表达式链判定，导出 analyzeEmbeddedLatin 与 assessEmbeddedWords。
 * 模块边界：位于 src/core/language 内部层，仅单向依赖 scripts.ts、technicalTokens.ts、lexicon.ts、latinProseRules.ts 与 embeddedLatinRules.ts；不处理缓存管理或 franc 统计评估。
 */

import {type ScriptWord} from './scripts';
import {
    classifyEmbeddedLatinWord,
    isAcronymWord,
    isMixedCaseName,
    isNameVariantWord,
    isTechnicalAbbreviation,
} from './technicalTokens';
import {ENGLISH_FUNCTION_WORDS} from './lexicon';
import {
    ADJACENT_AFTER_GAP,
    ADJACENT_BEFORE_GAP,
    ALL_CAPS_PROSE_VETO,
    ASCII_TERM_PATTERN,
    BOUNDARY_PROSE_MARKERS,
    buildSentenceInfos,
    CHINESE_TECHNICAL_CONTEXT,
    CLAUSE_AFTER_GAP,
    CLAUSE_BEFORE_GAP,
    FOREIGN_PROSE_MARKERS,
    hasExplicitForeignContext,
    hasNearbyTechnicalAnchor,
    hasNonEnglishFunctionPhrase,
    isNameHead,
    isRunQuoted,
    LOWER_TERM_PATTERN,
    NAME_WORD_GAP,
    NATIVE_NAME_MIN_LETTERS,
    peelNonQuoteWrapper,
    PROSE_IMPERATIVE_VETO,
    SHORT_TECHNICAL_ACTION,
    SHORT_TECHNICAL_LABEL,
    SHORT_UI_NAME_AFTER,
    SHORT_UI_NAME_BEFORE,
    TECHNICAL_ATOM_CONNECTION,
    TECHNICAL_ATOM_PREFIX,
    TECHNICAL_ATOM_SUFFIX,
    TECHNICAL_CLAUSE_BOUNDARY,
    TECHNICAL_EXPRESSION_GAP,
    TECHNICAL_ROLE_AFTER,
    TECHNICAL_ROLE_BEFORE,
    writingGroup,
} from './latinProseRules';
import {tryAcceptCjkLowerTerm, tryAcceptNamedSpan, type EmbeddedRunContext} from './embeddedLatinRules';
import type {classifyChineseHan} from './chineseText';

/** 判断多词 Latin 片段是否命中外语功能词、全大写命令/状态词或外语标记反证。 */
function hasProseViolation(run: readonly ScriptWord[], first: ScriptWord, isConfirmedCjk: boolean, hasTechContext: boolean, technicalRole: boolean): boolean {
    // 步骤 1：优先检测多词非英语拉丁功能词组合。
    if (run.length >= 2 && hasNonEnglishFunctionPhrase(run, first)) return true;

    // 步骤 2：逐词检查全大写命令反证、英语功能词与外语正文标记（保留特定技术词例外）。
    for (let position = 0; position < run.length; position += 1) {
        const word = run[position]!;
        const lower = word.text.toLowerCase();
        const technical = isTechnicalAbbreviation(word.text) || classifyEmbeddedLatinWord(word.text).role === 'format';
        const nameVariant = position > 0 && isNameVariantWord(word.text) && isNameHead(first);
        if (!technical && isAcronymWord(word.text) && ALL_CAPS_PROSE_VETO.has(lower)) return true;
        if (!technical && !nameVariant && word.letters > 1 && ENGLISH_FUNCTION_WORDS.has(lower)) return true;
        const allowRetry = lower === 'retry' && word.text === 'retry' && isConfirmedCjk && (run.length >= 2 || hasTechContext);
        const allowConsoleError = lower === 'error' && word.text === 'error' && technicalRole;
        const allowOpenSource = lower === 'open' && word.text === 'open' && isConfirmedCjk
            && position + 1 < run.length && run[position + 1]!.text === 'source';
        if (FOREIGN_PROSE_MARKERS.has(lower) && !allowRetry && !allowConsoleError && !allowOpenSource) return true;
    }
    return false;
}

/**
 * 统一内嵌 Latin 分类器：在单次按句扫描中识别名称、产品变体、缩写、标签/股票代码、
 * 短中文操作/技术标签与已确认中日韩语境中的小写技术术语，同时输出外语正文反证集合。
 */
export function analyzeEmbeddedLatin(
    copy: string,
    words: readonly ScriptWord[],
    versionedNames: number,
    chineseScript: ReturnType<typeof classifyChineseHan>,
    hasKana: boolean,
    hasHangul: boolean,
): {embeddedNames: Map<ScriptWord, number>; foreignWords: Set<ScriptWord>} {
    // 步骤 1：构建按句/整块统计并优先识别短中文技术标签。
    const embeddedNames = new Map<ScriptWord, number>();
    const foreignWords = new Set<ScriptWord>();
    const {sentences, blockGroup, blockNativeLetters, totalHanCount} = buildSentenceInfos(copy, words);
    const hasChineseContext = chineseScript !== undefined;
    const isConfirmedCjk = hasChineseContext || hasKana || hasHangul;

    if (hasChineseContext && versionedNames === 0 && totalHanCount >= 2 && totalHanCount < 8
        && words.every(word => word.script === 'Han' || word.script === 'Latin')) {
        const latin = words.filter(word => word.script === 'Latin');
        if (latin.length > 0 && latin.length <= 2 && latin.every(word => isTechnicalAbbreviation(word.text))
            && latin.every((word, index) => index === 0 || /^[ \t/、+&和与與及或]+$/u.test(copy.slice(latin[index - 1]!.end, word.start)))) {
            const before = copy.slice(0, latin[0]!.start).trim();
            const after = copy.slice(latin.at(-1)!.end).trim().replace(/[。.!！?？]$/u, '').trimEnd();
            if (SHORT_TECHNICAL_ACTION.test(before) && after === ''
                || before === '' && SHORT_TECHNICAL_LABEL.test(after)) {
                for (const word of latin) embeddedNames.set(word, 0.5);
            }
        }
    }

    // 步骤 2：逐句扫描连续 Latin 片段并依次应用反证与规则 0–6。
    for (const sentence of sentences) {
        const nativeGroup = sentence.nativeGroup ?? blockGroup;
        const sentenceNativeLetters = sentence.nativeGroup === blockGroup ? sentence.nativeLetters : 0;
        for (let index = sentence.startWord; index < sentence.endWord; index += 1) {
            const first = words[index]!;
            if (first.script !== 'Latin') continue;
            const runStart = index;
            while (index + 1 < sentence.endWord && words[index + 1]!.script === 'Latin') {
                const gap = copy.slice(words[index]!.end, words[index + 1]!.start);
                const allowTechGap = sentence.techChainCredible && (
                    TECHNICAL_EXPRESSION_GAP.test(gap)
                    || (/^[ \t/、→\uFFFC]+$/u.test(gap) && TECHNICAL_ATOM_CONNECTION.test(gap))
                );
                if (!NAME_WORD_GAP.test(gap) && !allowTechGap) break;
                index += 1;
            }
            const run = words.slice(runStart, index + 1);
            const last = run.at(-1)!;
            const span = copy.slice(first.start, last.end);
            const peeled = peelNonQuoteWrapper(copy, first.start, last.end);
            const quoted = isRunQuoted(copy, first.start, last.end, peeled.start, peeled.end);
            const explicitForeign = hasExplicitForeignContext(copy, peeled.start, peeled.end);

            if (quoted || explicitForeign) {
                for (const word of run) {
                    const technical = isTechnicalAbbreviation(word.text) || classifyEmbeddedLatinWord(word.text).role === 'format';
                    if (explicitForeign || !technical) foreignWords.add(word);
                }
                if (quoted) {
                    for (const word of run) {
                        embeddedNames.delete(word);
                        if (classifyEmbeddedLatinWord(word.text).role === 'name') foreignWords.add(word);
                    }
                }
                continue;
            }

            const charBeforeFirst = first.start > 0 ? copy[first.start - 1]! : '';
            const charBeforeMarker = first.start > 1 ? copy[first.start - 2]! : '';
            if (blockNativeLetters >= NATIVE_NAME_MIN_LETTERS && run.length === 1 && !/\p{L}/u.test(charBeforeMarker)) {
                if (charBeforeFirst === '$' && /^[A-Z]{1,6}$/u.test(first.text)) { embeddedNames.set(first, 0.5); continue; }
                if (charBeforeFirst === '#' && /^[A-Za-z]{2,24}$/u.test(first.text)
                    && !FOREIGN_PROSE_MARKERS.has(first.text.toLowerCase())
                    && !BOUNDARY_PROSE_MARKERS.has(first.text.toLowerCase())) { embeddedNames.set(first, 1); continue; }
            }

            if (hasChineseContext && totalHanCount >= 3 && totalHanCount < NATIVE_NAME_MIN_LETTERS && run.length === 1
                && (isMixedCaseName(first.text) || /^[A-Z][a-z]{1,23}$/u.test(first.text))
                && !ENGLISH_FUNCTION_WORDS.has(first.text.toLowerCase())
                && !FOREIGN_PROSE_MARKERS.has(first.text.toLowerCase())
                && !BOUNDARY_PROSE_MARKERS.has(first.text.toLowerCase())) {
                const uiBefore = copy.slice(0, first.start).trim();
                const uiAfter = copy.slice(last.end).trim();
                if ((totalHanCount >= 4 || (uiBefore !== '' && uiAfter !== ''))
                    && SHORT_UI_NAME_BEFORE.test(uiBefore) && SHORT_UI_NAME_AFTER.test(uiAfter)) {
                    embeddedNames.set(first, totalHanCount === 3 ? 1 : 1.5);
                    continue;
                }
            }
            if (run.every(word => embeddedNames.has(word))) continue;

            const previous = runStart > sentence.startWord ? words[runStart - 1] : undefined;
            const next = index + 1 < sentence.endWord ? words[index + 1] : undefined;
            const beforeGap = previous ? copy.slice(previous.end, peeled.start) : '';
            const afterGap = next ? copy.slice(peeled.end, next.start) : '';
            const prevIsNative = previous !== undefined && writingGroup(previous) === nativeGroup;
            const nextIsNative = next !== undefined && writingGroup(next) === nativeGroup;
            const nativeBefore = prevIsNative && ADJACENT_BEFORE_GAP.test(beforeGap);
            const nativeAfter = nextIsNative && ADJACENT_AFTER_GAP.test(afterGap);
            const clauseBefore = prevIsNative && CLAUSE_BEFORE_GAP.test(beforeGap);
            const clauseAfter = nextIsNative && CLAUSE_AFTER_GAP.test(afterGap);
            const beforeSnippet = copy.slice(Math.max(0, peeled.start - 32), peeled.start).trimEnd();
            const afterSnippet = copy.slice(peeled.end, peeled.end + 32).trimStart();
            const hasDigitBefore = /\d[ \t]*$/u.test(beforeSnippet);
            const hasEqualsAdjacent = /=$/u.test(beforeSnippet) || /^=/u.test(afterSnippet);
            const technicalRole = hasChineseContext && totalHanCount >= NATIVE_NAME_MIN_LETTERS
                && (run.length <= 2 || span.includes('/'))
                && (TECHNICAL_ROLE_BEFORE.test(beforeSnippet.replace(/[、,，]\s*$/u, ''))
                    || TECHNICAL_ROLE_AFTER.test(afterSnippet));
            const sentenceText = copy.slice(sentence.startOffset, sentence.endOffset);
            const hasTechContext = sentence.techChainCredible || CHINESE_TECHNICAL_CONTEXT.test(sentenceText);

            if (sentenceNativeLetters === 0 && !technicalRole) {
                for (const word of run) foreignWords.add(word);
                continue;
            }
            if (run.length === 1 && isAcronymWord(first.text)) {
                const lower = first.text.toLowerCase();
                const knownTech = isTechnicalAbbreviation(first.text);
                const vetoed = !knownTech && (
                    ALL_CAPS_PROSE_VETO.has(lower) || FOREIGN_PROSE_MARKERS.has(lower) || BOUNDARY_PROSE_MARKERS.has(lower)
                    || (ENGLISH_FUNCTION_WORDS.has(lower) && lower !== 'it' && lower !== 'us' && !(lower === 'up' && afterSnippet.startsWith('主')))
                );
                const hasNativeAdj = nativeBefore || nativeAfter || (sentenceNativeLetters >= 3 && (clauseBefore || clauseAfter));
                if (vetoed || beforeGap.includes('\uFFFD') || afterGap.includes('\uFFFD')) foreignWords.add(first);
                else if (hasNativeAdj) {
                    if (classifyEmbeddedLatinWord(first.text).role === 'format') embeddedNames.set(first, 0);
                    else if (knownTech && blockNativeLetters >= 6 && (nativeBefore || nativeAfter)) embeddedNames.set(first, 1.5);
                    else if (blockNativeLetters >= NATIVE_NAME_MIN_LETTERS && sentenceNativeLetters >= 2) {
                        embeddedNames.set(first, nativeBefore && nativeAfter ? 1.5 : 2);
                    }
                }
                continue;
            }
            if (hasProseViolation(run, first, isConfirmedCjk, hasTechContext, technicalRole)) {
                for (const word of run) foreignWords.add(word);
                continue;
            }
            const allUnknownAcronyms = run.length >= 2 && run.every(word =>
                isAcronymWord(word.text) && !isTechnicalAbbreviation(word.text)
                && classifyEmbeddedLatinWord(word.text).role !== 'format');
            if (allUnknownAcronyms) {
                const anchoredAcronyms = /\p{L}$/u.test(beforeSnippet) && /^\p{L}/u.test(afterSnippet)
                    && hasNearbyTechnicalAnchor(words, sentence, runStart, index);
                if (anchoredAcronyms) for (const word of run) embeddedNames.set(word, 2 / run.length);
                else for (const word of run) foreignWords.add(word);
                continue;
            }
            if (hasChineseContext && sentence.hanCount >= 4 && sentence.hanCount < NATIVE_NAME_MIN_LETTERS
                && run.length === 1 && nativeBefore && nativeAfter && LOWER_TERM_PATTERN.test(span)
                && !BOUNDARY_PROSE_MARKERS.has(span) && !PROSE_IMPERATIVE_VETO.has(span)) {
                embeddedNames.set(first, 1.5);
                continue;
            }
            if (blockNativeLetters < NATIVE_NAME_MIN_LETTERS || (sentenceNativeLetters < 2 && !technicalRole)) continue;

            const ctx: EmbeddedRunContext = {
                copy, words, sentence, runStart, runEnd: index, run, first, last, span, peeled,
                nativeGroup, blockNativeLetters, sentenceNativeLetters, totalHanCount, hasChineseContext,
                isConfirmedCjk, previous, next, beforeGap, afterGap, prevIsNative, nextIsNative,
                nativeBefore, nativeAfter, clauseBefore, clauseAfter, beforeSnippet, afterSnippet,
                hasDigitBefore, hasEqualsAdjacent, technicalRole, hasTechContext, embeddedNames,
            };
            if (tryAcceptNamedSpan(ctx)) continue;

            if (technicalRole && run.length <= 3 && span.length <= 64
                && run.every(word => ASCII_TERM_PATTERN.test(word.text))
                && !(run.length >= 2 && !span.includes('、') && !span.includes('/')
                    && run.some(word => PROSE_IMPERATIVE_VETO.has(word.text.toLowerCase())))) {
                const hasDunhao = span.includes('、');
                for (const word of run) {
                    embeddedNames.set(word, classifyEmbeddedLatinWord(word.text).role === 'format'
                        ? 0 : hasDunhao ? 2 : 2 / run.length);
                }
                continue;
            }
            if (sentence.techChainCredible && span.length <= 128 && !hasEqualsAdjacent
                && span.split(/[/、+→&|!-]+/u).every(part => part.trim().split(/\s+/u).length <= 3)
                && run.every(word => ASCII_TERM_PATTERN.test(word.text))) {
                const localBefore = copy.slice(Math.max(sentence.startOffset, peeled.start - 64), peeled.start)
                    .split(TECHNICAL_CLAUSE_BOUNDARY).at(-1)!.trimEnd().replace(TECHNICAL_ATOM_PREFIX, '').trimEnd();
                const localAfter = copy.slice(peeled.end, Math.min(sentence.endOffset, peeled.end + 64))
                    .split(TECHNICAL_CLAUSE_BOUNDARY)[0]!.trimStart().replace(TECHNICAL_ATOM_SUFFIX, '').trimStart();
                if ((/\p{Script=Han}$/u.test(localBefore) || /^\p{Script=Han}/u.test(localAfter))
                    && (CHINESE_TECHNICAL_CONTEXT.test(localBefore + localAfter)
                        || run.some(word => isAcronymWord(word.text) || isMixedCaseName(word.text)))) {
                    const items = span.split(/[/、+→&|!-]+/u).filter(part => part.trim()).length;
                    const weight = 2 * items / run.length;
                    for (const word of run) {
                        embeddedNames.set(word, classifyEmbeddedLatinWord(word.text).role === 'format' ? 0 : weight);
                    }
                    continue;
                }
            }
            tryAcceptCjkLowerTerm(ctx);
        }
    }
    return {embeddedNames, foreignWords};
}

/** 统计主文字以外的词：其他文字多字母词视为外语正文；单字希腊字母作数学/物理符号忽略。 */
export function assessEmbeddedWords(
    words: readonly ScriptWord[],
    isMain: (word: ScriptWord) => boolean,
    versionedNames: number,
    embeddedNames: ReadonlyMap<ScriptWord, number>,
    foreignWords: ReadonlySet<ScriptWord>,
): {foreignProse: boolean; nameWeight: number} {
    // 步骤 1：以带版本名称双倍权重作为基线。
    let foreignProse = false;
    let nameWeight = versionedNames * 2;

    // 步骤 2：逐词归类非主文字词段（Latin 查外语/名称缓存，单字希腊字母跳过）。
    for (const word of words) {
        if (isMain(word)) continue;
        if (word.script === 'Latin') {
            if (foreignWords.has(word)) { foreignProse = true; continue; }
            if (embeddedNames.has(word)) { nameWeight += embeddedNames.get(word)!; continue; }
            const {role, weight} = classifyEmbeddedLatinWord(word.text);
            if (role === 'prose') foreignProse = true;
            nameWeight += weight;
            continue;
        }
        if (word.script === 'Greek' && word.letters === 1) continue;
        foreignProse = true;
    }
    return {foreignProse, nameWeight};
}
