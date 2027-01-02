/**
 * @file src/core/language/statistical.ts
 * 文件职责：对 Latin、Cyrillic、Arabic 与 Devanagari 等多语言共用文字执行统计识别，并只在多项独立证据一致时给出可信语言。
 * 主要内容：委托同目录 statisticalLexicon.ts 执行倒排功能词与正字法分析，组合 franc-min 候选排序与功能词得分完成五级可信度判定，支持近亲缺失模型语言的功能词救援与免 franc-min 快速查询，并修复近亲平局救援循环中 candidates 越界风险。
 * 模块边界：本文件属于 core 纯算法，仅单向依赖 franc-min 与同目录 statisticalLexicon.ts、lexicon.ts；不处理技术标识符遮蔽、混合文字判断或目标语言比较。
 */

import {francAll} from 'franc-min';
import {type StatisticalScript} from './lexicon';
import {
    analyzeLexicalEvidence,
    buildFrancInput,
    canonicalFrancCode,
    FRANC_MIN_LANGUAGES,
    hasExclusiveLetter,
    SCORE_EPSILON,
    STATISTICAL_THRESHOLDS,
} from './statisticalLexicon';

export {FRANC_MIN_LANGUAGES, STATISTICAL_THRESHOLDS};

export interface StatisticalCandidate {
    language: string;
    score: number;
}

export interface StatisticalAssessment {
    /** 多项证据一致时的规范语言代码；undefined 表示应保留翻译机会。 */
    language?: string;
    /** 仅供需要“最佳猜测”的调用方使用，不代表可信。 */
    bestGuess?: string;
    /** 功能词证据最强且领先的语言，供整段内逐句判断是否夹带其他语言。 */
    functionWordLeader?: string;
    candidates: readonly StatisticalCandidate[];
    letters: number;
    words: number;
    functionWordScores: Readonly<Record<string, number>>;
    reason: 'too-short' | 'unsupported' | 'orthography' | 'function-words' | 'decisive' | 'supported' | 'neutral' | 'near-tie' | 'lexical-only';
}

export interface FastFunctionWordLeader {
    leader?: string;
    score: number;
    hits: number;
    otherScore: number;
}

/** 仅按功能词与正字法快速求领先语言，供逐句或滑窗异语反证免调用 franc-min 使用。 */
export function findFastFunctionWordLeader(script: StatisticalScript, words: readonly string[]): FastFunctionWordLeader {
    const {leader, top1Score, top1Hits, top2Score} = analyzeLexicalEvidence(script, words);
    return {leader, score: top1Score, hits: top1Hits, otherScore: top2Score};
}

/**
 * 评估同一文字词段的语言，按证据强度依次尝试：
 * 1. franc 首位且功能词决定性领先（至少 3 个不同功能词、得分翻倍领先）；
 * 2. franc 首位、功能词严格领先且分差达标，或无竞品功能词时凭高分差单专属功能词/专属正字法达标；
 * 3. franc 首位、功能词不矛盾（与其他语言持平）但分差更大，适用于俄/保/乌等共享功能词的短句；
 * 4. franc 前两位几乎持平（或首位属目录外/正字法失效时前三位在 0.08 内）由决定性功能词语言打破平局；
 * 5. franc-min 没有统计模型的目录语言接受决定性功能词证据，或针对近亲共享词语言的高命中长文本证据。
 */
export function assessStatisticalLanguage(script: StatisticalScript, words: readonly string[]): StatisticalAssessment {
    // 步骤 1：执行词汇与正字法分析并检查最小词数/字母数门槛。
    const thresholds = STATISTICAL_THRESHOLDS;
    const {
        index, lowered, letterCount, nonAsciiLetters, arabicDefiniteWords,
        scoreArr, hitArr, wordHitArr, top1Idx, top1Score, top1Hits, top2Idx, top2Score,
        lexicalLeader, leader, strongestOther, consistentOrthography,
    } = analyzeLexicalEvidence(script, words);

    const scores: Record<string, number> = {};
    for (let i = 0; i < index.languages.length; i += 1) {
        scores[index.languages[i]!] = scoreArr[i]!;
    }
    if (words.length < thresholds.minWords || letterCount < thresholds.minLetters) {
        return {
            candidates: [],
            bestGuess: leader,
            functionWordLeader: leader,
            letters: letterCount,
            words: words.length,
            functionWordScores: scores,
            reason: 'too-short',
        };
    }

    // 步骤 2：运行 franc-min 并归一化去重候选列表。
    const candidates: StatisticalCandidate[] = [];
    const seen = new Set<string>();
    for (const [code, score] of francAll(buildFrancInput(script, lowered), {minLength: 0})) {
        const language = code === 'und' ? '' : canonicalFrancCode(code, script);
        if (!language || seen.has(language)) continue;
        seen.add(language);
        candidates.push({language, score});
    }

    const isDecisiveIdx = (langIdx: number): boolean => hitArr[langIdx]! >= thresholds.decisiveMinHits
        && scoreArr[langIdx]! + SCORE_EPSILON >= thresholds.decisiveMinScore
        && scoreArr[langIdx]! + SCORE_EPSILON >= strongestOther(langIdx) * thresholds.decisiveLeadRatio;

    const base = {
        candidates,
        bestGuess: candidates[0]?.language,
        functionWordLeader: leader,
        letters: letterCount,
        words: words.length,
        functionWordScores: scores,
    };

    // 步骤 3：首位候选通过正字法校验时，依次判定决定性、受支持与中性三档结论。
    const gapScale = Math.min(1, thresholds.gapReferenceLetters / letterCount);
    const top = candidates[0];
    const topIdx = top ? index.languageIndex.get(top.language) : undefined;
    const topConsistent = topIdx !== undefined && consistentOrthography(top!.language);

    if (top && topConsistent) {
        // 跳过正字法失效的目录竞品，但仍保留目录外 franc 模型作为分差竞品。
        let runnerScore = 0;
        for (let i = 1; i < candidates.length; i += 1) {
            const candidate = candidates[i]!;
            if (index.languageIndex.has(candidate.language) && !consistentOrthography(candidate.language)) continue;
            runnerScore = candidate.score;
            break;
        }
        const gap = top.score - runnerScore;
        const score = scoreArr[topIdx]!;
        const topWordHits = wordHitArr[topIdx]!;
        const other = strongestOther(topIdx);
        if (isDecisiveIdx(topIdx)) return {...base, language: top.language, reason: 'decisive'};
        if (score > other + SCORE_EPSILON && score + SCORE_EPSILON >= thresholds.supportedMinScore
            && topWordHits >= thresholds.supportedMinHits && gap >= thresholds.supportedMinGap * gapScale) {
            return {...base, language: top.language, reason: 'supported'};
        }
        if (other === 0 && words.length >= 3 && letterCount >= 15
            && ((gap >= 0.12 * gapScale
                    && ((top.language === 'ar' && arabicDefiniteWords >= 2)
                        || hasExclusiveLetter(top.language, nonAsciiLetters)))
                || (score + SCORE_EPSILON >= 1 && gap >= 0.2 * gapScale))) {
            return {...base, language: top.language, reason: 'supported'};
        }
        if (score + SCORE_EPSILON >= other && topWordHits >= thresholds.supportedMinHits
            && letterCount >= thresholds.neutralMinLetters && gap >= thresholds.neutralMinGap * gapScale) {
            return {...base, language: top.language, reason: 'neutral'};
        }
    }

    // 步骤 4：前两位接近平局或首位失效时，尝试由决定性功能词领先语言救援（防 candidates 越界）。
    if (top && lexicalLeader && isDecisiveIdx(top1Idx)) {
        const maxRank = topConsistent ? 1 : 2;
        const maxGap = topConsistent ? thresholds.nearTieMaxGap : 0.08;
        for (let i = 1; i <= maxRank && i < candidates.length; i += 1) {
            const candidate = candidates[i]!;
            if (candidate.language === lexicalLeader && top.score - candidate.score <= maxGap) {
                return {...base, language: lexicalLeader, reason: 'near-tie'};
            }
        }
    }

    // 步骤 5：franc-min 缺失模型的目录语言回退到决定性/长文本功能词证据判定。
    if (lexicalLeader && !index.francSupported.has(lexicalLeader)
        && ((words.length >= thresholds.lexicalOnlyMinWords && letterCount >= thresholds.lexicalOnlyMinLetters && isDecisiveIdx(top1Idx))
            || (words.length >= 10 && letterCount >= 60 && top1Hits >= 6
                && top1Score + SCORE_EPSILON >= 2.5
                && top1Score + SCORE_EPSILON >= top2Score * 1.5
                && (top2Idx < 0 || !index.francSupported.has(index.languages[top2Idx]!))))) {
        return {...base, language: lexicalLeader, reason: 'lexical-only'};
    }
    if (topIdx === undefined) return {...base, reason: 'unsupported'};
    return {...base, reason: topConsistent ? 'function-words' : 'orthography'};
}
