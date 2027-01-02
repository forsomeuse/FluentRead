/**
 * @file src/core/epub/cfiTypes.ts
 * 文件职责：集中声明 IDPF EPUB CFI 1.1 纯算法引擎共享的结构化路径类型、DOM 最小结构接口、长度上限与断言转义函数。
 * 主要内容：导出 EPUB_CFI_MAX_LENGTH、EpubCfiStep、EpubCfiAssertion、EpubCfiTerminus、EpubCfiPath、EpubCfiLocation、EpubCfiDomNode、ResolvedEpubCfiDomTarget 以及断言字符转义工具 escapeEpubCfiAssertion。
 * 模块边界：仅包含纯类型、常量与零依赖转义函数，不访问 DOM 全局对象、浏览器 API 或任何解析状态。
 */

export const EPUB_CFI_MAX_LENGTH = 1024;

export interface EpubCfiStep {
    readonly index: number;
    readonly id?: string;
}

export interface EpubCfiAssertion {
    readonly before?: string;
    readonly after?: string;
}

export interface EpubCfiTerminus {
    readonly offset?: number;
    readonly side?: 'a' | 'b';
    readonly assertion?: EpubCfiAssertion;
}

export interface EpubCfiPath {
    readonly spineIndex: number;
    readonly spineIdRef?: string;
    readonly steps: readonly EpubCfiStep[];
    readonly terminus?: EpubCfiTerminus;
}

export interface EpubCfiLocation {
    readonly raw: string;
    readonly start: EpubCfiPath;
    readonly end?: EpubCfiPath;
}

/** 面向纯算法与真实 DOM 共用的最小节点接口（nodeType: 1=Element, 3=Text）。 */
export interface EpubCfiDomNode {
    readonly nodeType: number;
    readonly id?: string;
    readonly parentNode: EpubCfiDomNode | null;
    readonly childNodes: ArrayLike<EpubCfiDomNode>;
    readonly nodeValue?: string | null;
}

export interface ResolvedEpubCfiDomTarget {
    readonly node: EpubCfiDomNode;
    readonly offset: number;
    readonly fallback: boolean;
}

const SPECIAL_ASSERTION_CHARS = /([\^[\](),;=])/gu;

/** 按 IDPF EPUB CFI 1.1 规则转义断言内的保留字符。 */
export function escapeEpubCfiAssertion(value: string): string {
    return value.replace(SPECIAL_ASSERTION_CHARS, '^$1');
}
