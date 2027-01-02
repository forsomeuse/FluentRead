/**
 * @file src/core/paper-index/registry.ts
 * 文件职责：管理学术论文增量索引器的可变实体仓库、预算上限归一化、热区去重登记与不可变快照生成。
 * 主要内容：导出 DEFAULT_PAPER_INDEX_LIMITS、normalizePaperIndexLimits、makeOrderKey 以及 createPaperIndexRegistry，将数据结构维护与快照克隆从 builder.ts 的分帧调度逻辑中解耦。
 * 模块边界：位于 src/core/paper-index 内部层，仅单向依赖同目录 types.ts，无 DOM、定时器、网络或存储副作用。
 */

import type {
    PaperAcronymDefinition,
    PaperAnchor,
    PaperAnchorHit,
    PaperCitationEntry,
    PaperDefinitionCandidate,
    PaperEntityIndex,
    PaperIndexLimits,
    PaperSymbolDefinition,
} from './types';

export const DEFAULT_PAPER_INDEX_LIMITS: PaperIndexLimits = Object.freeze({
    maxSymbols: 500,
    maxAcronyms: 300,
    maxCitations: 600,
    maxOccurrences: 8_000,
    maxSentenceChars: 480,
    maxReferenceChars: 1_200,
    frameBudgetMs: 8,
});

function positiveInt(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/** 归一化论文索引构建配额，非法或缺失字段回退至默认值。 */
export function normalizePaperIndexLimits(limits?: Partial<PaperIndexLimits>): PaperIndexLimits {
    if (!limits) return DEFAULT_PAPER_INDEX_LIMITS;
    return {
        maxSymbols: positiveInt(limits.maxSymbols, DEFAULT_PAPER_INDEX_LIMITS.maxSymbols),
        maxAcronyms: positiveInt(limits.maxAcronyms, DEFAULT_PAPER_INDEX_LIMITS.maxAcronyms),
        maxCitations: positiveInt(limits.maxCitations, DEFAULT_PAPER_INDEX_LIMITS.maxCitations),
        maxOccurrences: positiveInt(limits.maxOccurrences, DEFAULT_PAPER_INDEX_LIMITS.maxOccurrences),
        maxSentenceChars: positiveInt(limits.maxSentenceChars, DEFAULT_PAPER_INDEX_LIMITS.maxSentenceChars),
        maxReferenceChars: positiveInt(limits.maxReferenceChars, DEFAULT_PAPER_INDEX_LIMITS.maxReferenceChars),
        frameBudgetMs: typeof limits.frameBudgetMs === 'number' && Number.isFinite(limits.frameBudgetMs) && limits.frameBudgetMs > 0
            ? limits.frameBudgetMs
            : DEFAULT_PAPER_INDEX_LIMITS.frameBudgetMs,
    };
}

export interface MutableSymbol {
    readonly id: string;
    readonly kind: 'symbol';
    readonly canonicalKey: string;
    displayLatex?: string;
    readonly displayText: string;
    readonly baseSymbol: string;
    readonly parts: readonly string[];
    readonly definitions: PaperDefinitionCandidate[];
    readonly occurrences: PaperAnchor[];
}

export interface MutableAcronym {
    readonly id: string;
    readonly kind: 'acronym';
    readonly acronym: string;
    readonly expansion: string;
    readonly definitions: PaperDefinitionCandidate[];
    readonly occurrences: PaperAnchor[];
}

export interface MutableCitation {
    readonly id: string;
    readonly kind: 'citation';
    readonly citeKey: string;
    readonly numericKeys: readonly number[];
    readonly authorYearKeys: readonly string[];
    readonly rawReference: string;
    readonly title?: string;
    readonly authors?: string;
    readonly year?: string;
    readonly targetAnchor?: PaperAnchor;
    readonly occurrences: PaperAnchor[];
}

/** 依据页码、块索引与字符偏移计算单调排序键。 */
export function makeOrderKey(pageNumber: number, blockIndex: number, charOffset = 0): number {
    return pageNumber * 1_000_000 + blockIndex * 1_000 + Math.min(999, Math.max(0, charOffset));
}

/** 创建承载符号、缩写、参考文献与页面热区集合的增量索引仓库。 */
export function createPaperIndexRegistry(documentId: string, totalPages: number, limits: PaperIndexLimits) {
    const symbols = new Map<string, MutableSymbol>();
    const symbolsByKey = new Map<string, MutableSymbol>();
    const acronyms = new Map<string, MutableAcronym>();
    const acronymsByCode = new Map<string, MutableAcronym>();
    const citations = new Map<string, MutableCitation>();
    const citationsByNum = new Map<number, MutableCitation>();
    const citationsByAuthorYear = new Map<string, MutableCitation>();
    const occurrencesByPage = new Map<number, PaperAnchorHit[]>();
    const seenHitKeys = new Set<string>();
    let occurrenceCount = 0;
    let truncated = false;

    /** 登记一条文献引用并在数量上限内建立编号与作者年份索引。 */
    const registerCitation = (entry: Omit<PaperCitationEntry, 'occurrences'>): void => {
        if (citations.has(entry.id)) return;
        if (citations.size >= limits.maxCitations) {
            truncated = true;
            return;
        }
        const record: MutableCitation = {...entry, occurrences: []};
        citations.set(record.id, record);
        for (const num of record.numericKeys) {
            if (!citationsByNum.has(num)) citationsByNum.set(num, record);
        }
        for (const key of record.authorYearKeys) {
            if (!citationsByAuthorYear.has(key)) citationsByAuthorYear.set(key, record);
        }
    };

    /** 登记一条数学符号定义并在已存在时补充缺失的 LaTeX 展示源码。 */
    const registerSymbolDefinition = (
        symbol: {canonicalKey: string; displayText: string; displayLatex?: string; baseSymbol: string; parts: readonly string[]},
        definition: PaperDefinitionCandidate,
    ): void => {
        let existing = symbolsByKey.get(symbol.canonicalKey);
        if (!existing) {
            if (symbols.size >= limits.maxSymbols) {
                truncated = true;
                return;
            }
            existing = {
                id: `sym:${symbol.canonicalKey}`,
                kind: 'symbol',
                canonicalKey: symbol.canonicalKey,
                displayLatex: symbol.displayLatex,
                displayText: symbol.displayText,
                baseSymbol: symbol.baseSymbol,
                parts: symbol.parts,
                definitions: [],
                occurrences: [],
            };
            symbols.set(existing.id, existing);
            symbolsByKey.set(symbol.canonicalKey, existing);
        } else if (!existing.displayLatex && symbol.displayLatex) {
            existing.displayLatex = symbol.displayLatex;
        }
        existing.definitions.push(definition);
    };

    /** 登记一条缩写定义并按预算限制新条目数量。 */
    const registerAcronymDefinition = (acronym: string, expansion: string, definition: PaperDefinitionCandidate): void => {
        let existing = acronymsByCode.get(acronym);
        if (!existing) {
            if (acronyms.size >= limits.maxAcronyms) {
                truncated = true;
                return;
            }
            existing = {
                id: `acr:${acronym}`,
                kind: 'acronym',
                acronym,
                expansion,
                definitions: [],
                occurrences: [],
            };
            acronyms.set(existing.id, existing);
            acronymsByCode.set(acronym, existing);
        }
        existing.definitions.push(definition);
    };

    /** 去重登记一条实体在指定页的热区命中记录，超限时诚实标记 truncated。 */
    const addOccurrenceHit = (
        pageNumber: number,
        entity: MutableSymbol | MutableAcronym | MutableCitation,
        label: string,
        anchor: PaperAnchor,
        orderKey: number,
    ): void => {
        // 步骤 1：检查全局热区命中上限。
        if (occurrenceCount >= limits.maxOccurrences) {
            truncated = true;
            return;
        }

        // 步骤 2：基于归一坐标或文本锚点生成去重键，跳过重复命中。
        const rectKey = anchor.rect
            ? `${Math.round(anchor.rect.x * 1000)},${Math.round(anchor.rect.y * 1000)},${Math.round(anchor.rect.width * 1000)},${Math.round(anchor.rect.height * 1000)}`
            : `${anchor.segmentIndex ?? ''}:${anchor.domAnchorId ?? ''}:${anchor.charStart}`;
        const dedupeKey = `${pageNumber}|${entity.id}|${rectKey}`;
        if (seenHitKeys.has(dedupeKey)) return;
        seenHitKeys.add(dedupeKey);

        // 步骤 3：同时写入实体出现列表与按页热区桶。
        entity.occurrences.push(anchor);
        let bucket = occurrencesByPage.get(pageNumber);
        if (!bucket) {
            bucket = [];
            occurrencesByPage.set(pageNumber, bucket);
        }
        bucket.push({entityId: entity.id, kind: entity.kind, label, anchor, orderKey});
        occurrenceCount += 1;
    };

    /** 克隆当前索引状态为不可变对外快照（定义按阅读顺序排序）。 */
    const snapshot = (pagesIndexed: number): PaperEntityIndex => {
        // 步骤 1：拷贝并排序符号与缩写定义集合。
        const frozenSymbols = new Map<string, PaperSymbolDefinition>();
        for (const [id, item] of symbols) {
            frozenSymbols.set(id, {
                ...item,
                definitions: [...item.definitions].sort((a, b) => a.orderKey - b.orderKey),
                occurrences: [...item.occurrences],
            });
        }
        const frozenAcronyms = new Map<string, PaperAcronymDefinition>();
        for (const [id, item] of acronyms) {
            frozenAcronyms.set(id, {
                ...item,
                definitions: [...item.definitions].sort((a, b) => a.orderKey - b.orderKey),
                occurrences: [...item.occurrences],
            });
        }

        // 步骤 2：拷贝参考文献与按页热区命中表。
        const frozenCitations = new Map<string, PaperCitationEntry>();
        for (const [id, item] of citations) {
            frozenCitations.set(id, {
                ...item,
                occurrences: [...item.occurrences],
            });
        }
        const frozenPages = new Map<number, readonly PaperAnchorHit[]>();
        for (const [pageNumber, hits] of occurrencesByPage) {
            frozenPages.set(pageNumber, [...hits]);
        }

        // 步骤 3：组装带统计计数与截断标记的索引快照。
        return {
            version: 1,
            documentId,
            symbols: frozenSymbols,
            acronyms: frozenAcronyms,
            citations: frozenCitations,
            occurrencesByPage: frozenPages,
            truncated,
            stats: {
                symbolCount: frozenSymbols.size,
                acronymCount: frozenAcronyms.size,
                citationCount: frozenCitations.size,
                occurrenceCount,
                pagesIndexed,
                totalPages,
            },
        };
    };

    return {
        symbolsByKey,
        acronymsByCode,
        citations,
        citationsByNum,
        citationsByAuthorYear,
        registerCitation,
        registerSymbolDefinition,
        registerAcronymDefinition,
        addOccurrenceHit,
        snapshot,
    };
}
