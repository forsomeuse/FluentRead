/**
 * @file src/core/writing-precheck/engine.ts
 * 文件职责：提供支持可插拔后端与自动回退的本地写作预检引擎编排、问题过滤排序、文本修复应用与 AI 润色提示格式化工具。
 * 主要内容：组合 types.ts 契约与 builtinBackend.ts 内置纯 TS 后端，实现 createWritingPrecheckEngine、applyPrecheckFix、extractSentenceContext 与 formatPrecheckHints，并重导出全部公开符号保持向后兼容。
 * 模块边界：位于 src/core/writing-precheck 编排层，仅单向依赖同目录 types.ts 与 builtinBackend.ts，零浏览器 DOM、网络、存储或 Vue 依赖。
 */

import {createBuiltinWritingPrecheckBackend} from './builtinBackend';
import {
    WRITING_PRECHECK_HINT_MAX_LENGTH,
    WRITING_PRECHECK_MAX_HINTS,
    WRITING_PRECHECK_MAX_LENGTH,
    type WritingPrecheckBackend,
    type WritingPrecheckCategory,
    type WritingPrecheckEngine,
    type WritingPrecheckEngineOptions,
    type WritingPrecheckIssue,
    type WritingPrecheckOptions,
    type WritingPrecheckResult,
    type WritingPrecheckSeverity,
    type WritingPrecheckSuggestion,
} from './types';

export {
    WRITING_PRECHECK_MAX_LENGTH,
    WRITING_PRECHECK_MAX_HINTS,
    WRITING_PRECHECK_HINT_MAX_LENGTH,
    createBuiltinWritingPrecheckBackend,
    type WritingPrecheckCategory,
    type WritingPrecheckSeverity,
    type WritingPrecheckSuggestion,
    type WritingPrecheckIssue,
    type WritingPrecheckOptions,
    type WritingPrecheckResult,
    type WritingPrecheckBackend,
    type WritingPrecheckEngineOptions,
    type WritingPrecheckEngine,
};

const SENTENCE_BREAK_PATTERN = /[.!?\n。！？]/u;
const SENTENCE_END_PUNCT_PATTERN = /[.!?。！？]/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/gu;

/** 过滤忽略词/忽略 ID/禁用规则并按位置排序与去重预检问题列表。 */
function filterAndSortIssues(
    rawIssues: readonly WritingPrecheckIssue[],
    options: WritingPrecheckOptions,
): WritingPrecheckIssue[] {
    // 步骤 1：构建忽略词、忽略问题 ID 与禁用规则集合。
    const ignoredWords = new Set((options.ignoredWords ?? []).map(word => word.trim().toLowerCase()).filter(Boolean));
    const ignoredIds = new Set(options.ignoredIssueIds ?? []);
    const disabledRules = new Set(options.disabledRules ?? []);

    // 步骤 2：过滤无效区间与被忽略的条目。
    const filtered = rawIssues.filter(issue => {
        if (ignoredIds.has(issue.id)) return false;
        if (disabledRules.has(issue.ruleId)) return false;
        if (ignoredWords.has(issue.matchedText.trim().toLowerCase())) return false;
        return issue.end > issue.start && issue.start >= 0;
    });

    // 步骤 3：按起始位置、结束位置与规则 ID 稳定排序并去重。
    filtered.sort((left, right) => left.start - right.start || left.end - right.end || left.ruleId.localeCompare(right.ruleId));

    const deduped: WritingPrecheckIssue[] = [];
    const seen = new Set<string>();
    for (const issue of filtered) {
        if (seen.has(issue.id)) continue;
        seen.add(issue.id);
        deduped.push(issue);
    }
    return deduped;
}

/** 创建支持可插拔后端与自动兜底回退的本地写作预检引擎。 */
export function createWritingPrecheckEngine(options: WritingPrecheckEngineOptions = {}): WritingPrecheckEngine {
    const fallback = options.fallbackBackend ?? createBuiltinWritingPrecheckBackend();
    let primary: WritingPrecheckBackend | null = options.backend ?? null;
    const now = options.now ?? (() => Date.now());

    return {
        getBackendId: () => primary?.id ?? fallback.id,
        setBackend(backend: WritingPrecheckBackend | null) {
            primary = backend;
        },
        async check(text: string, checkOptions: WritingPrecheckOptions = {}): Promise<WritingPrecheckResult> {
            // 步骤 1：按最大长度预算截断输入文本并选择主/兜底后端。
            const startedAt = now();
            const maxLength = checkOptions.maxLength ?? WRITING_PRECHECK_MAX_LENGTH;
            const truncated = text.length > maxLength;
            const boundedText = truncated ? text.slice(0, maxLength) : text;
            const activeBackend = primary ?? fallback;
            let rawIssues: readonly WritingPrecheckIssue[];
            let backendId = activeBackend.id;

            // 步骤 2：调用活跃后端并在主后端异常时自动回退至兜底后端。
            try {
                rawIssues = await activeBackend.check(boundedText, checkOptions);
            } catch {
                if (activeBackend === fallback) {
                    return {issues: [], backendId: fallback.id, elapsedMs: Math.max(0, now() - startedAt), truncated};
                }
                backendId = fallback.id;
                rawIssues = await fallback.check(boundedText, checkOptions);
            }

            // 步骤 3：过滤排序去重后返回预检结果与耗时统计。
            const issues = filterAndSortIssues(rawIssues, checkOptions);
            return {
                issues,
                backendId,
                elapsedMs: Math.max(0, now() - startedAt),
                truncated,
            };
        },
    };
}

/** 将某条预检建议以纯字符串偏移方式应用到文本中，避免直接篡改无关位置。 */
export function applyPrecheckFix(text: string, issue: Pick<WritingPrecheckIssue, 'start' | 'end'>, replacement: string): string {
    const safeStart = Math.max(0, Math.min(issue.start, text.length));
    const safeEnd = Math.max(safeStart, Math.min(issue.end, text.length));
    return `${text.slice(0, safeStart)}${replacement}${text.slice(safeEnd)}`;
}

/** 提取包含当前问题片段的完整句子，供一键升级「AI 深度润色整句」使用。 */
export function extractSentenceContext(text: string, start: number, end: number): string {
    // 步骤 1：空文本早退并钳制输入偏移范围。
    if (!text) return '';
    const clampedStart = Math.max(0, Math.min(start, text.length));
    const clampedEnd = Math.max(clampedStart, Math.min(end, text.length));

    // 步骤 2：分别向左和向右扩展至最近的句子边界标点。
    let left = clampedStart;
    while (left > 0 && !SENTENCE_BREAK_PATTERN.test(text[left - 1]!)) {
        left--;
    }
    let right = clampedEnd;
    while (right < text.length && !SENTENCE_BREAK_PATTERN.test(text[right]!)) {
        right++;
    }
    if (right < text.length && SENTENCE_END_PUNCT_PATTERN.test(text[right]!)) {
        right++;
    }
    return text.slice(left, right).trim();
}

/** 将本地预检结果压缩为有界字符串摘要数组，供 WritingRequest.precheckHints 安全透传给 AI 润色。 */
export function formatPrecheckHints(
    issues: readonly WritingPrecheckIssue[],
    limit = WRITING_PRECHECK_MAX_HINTS,
): string[] {
    const boundedLimit = Math.max(0, Math.min(limit, WRITING_PRECHECK_MAX_HINTS));
    const hints: string[] = [];
    for (const issue of issues) {
        if (hints.length >= boundedLimit) break;
        const primary = issue.suggestions[0]?.replacement;
        const raw = primary
            ? `[${issue.category}] "${issue.matchedText}" -> "${primary}" (${issue.message})`
            : `[${issue.category}] "${issue.matchedText}" (${issue.message})`;
        const sanitized = raw.replace(CONTROL_CHAR_PATTERN, ' ').trim().slice(0, WRITING_PRECHECK_HINT_MAX_LENGTH);
        if (sanitized) hints.push(sanitized);
    }
    return hints;
}
