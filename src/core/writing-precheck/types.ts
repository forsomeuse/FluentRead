/**
 * @file src/core/writing-precheck/types.ts
 * 文件职责：定义本地写作预检引擎共享的类型契约与长度/提示上限常量，作为 writing-precheck 子模块的零依赖底座。
 * 主要内容：导出 WritingPrecheckCategory、WritingPrecheckSeverity、WritingPrecheckSuggestion、WritingPrecheckIssue、WritingPrecheckOptions、WritingPrecheckResult、WritingPrecheckBackend、WritingPrecheckEngineOptions 与 WritingPrecheckEngine，以及默认最大检查与提示长度常量。
 * 模块边界：位于 src/core/writing-precheck 叶子层，零运行时导入，不依赖浏览器 DOM、网络、存储或上层业务模块。
 */

export type WritingPrecheckCategory =
    | 'spelling'
    | 'grammar'
    | 'repetition'
    | 'punctuation'
    | 'spacing';

export type WritingPrecheckSeverity = 'error' | 'style';

export interface WritingPrecheckSuggestion {
    readonly replacement: string;
    readonly label: string;
}

export interface WritingPrecheckIssue {
    readonly id: string;
    readonly start: number;
    readonly end: number;
    readonly matchedText: string;
    readonly category: WritingPrecheckCategory;
    readonly severity: WritingPrecheckSeverity;
    readonly ruleId: string;
    readonly message: string;
    readonly suggestions: readonly WritingPrecheckSuggestion[];
}

export interface WritingPrecheckOptions {
    readonly maxLength?: number;
    readonly ignoredWords?: readonly string[];
    readonly ignoredIssueIds?: readonly string[];
    readonly disabledRules?: readonly string[];
    readonly checkCjkSpacing?: boolean;
}

export interface WritingPrecheckResult {
    readonly issues: readonly WritingPrecheckIssue[];
    readonly backendId: string;
    readonly elapsedMs: number;
    readonly truncated: boolean;
}

export interface WritingPrecheckBackend {
    readonly id: string;
    readonly label: string;
    check(text: string, options: WritingPrecheckOptions): Promise<readonly WritingPrecheckIssue[]> | readonly WritingPrecheckIssue[];
}

export interface WritingPrecheckEngineOptions {
    readonly backend?: WritingPrecheckBackend;
    readonly fallbackBackend?: WritingPrecheckBackend;
    readonly now?: () => number;
}

export interface WritingPrecheckEngine {
    readonly getBackendId: () => string;
    setBackend(backend: WritingPrecheckBackend | null): void;
    check(text: string, options?: WritingPrecheckOptions): Promise<WritingPrecheckResult>;
}

export const WRITING_PRECHECK_MAX_LENGTH = 12_000;
export const WRITING_PRECHECK_MAX_HINTS = 10;
export const WRITING_PRECHECK_HINT_MAX_LENGTH = 120;
