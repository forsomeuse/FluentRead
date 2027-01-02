/**
 * @file src/core/paper-index/builder.ts
 * 文件职责：提供学术论文实体索引的同步构建器与按页分帧增量索引器，在单帧时间片和实体上限预算内生成不可变索引快照。
 * 主要内容：委托 registry.ts 管理实体存储与快照克隆，按两阶段执行定义抽取与出现点映射；支持优先队列调度可见页、懒合并单页 PDF 链接注释、按默认 8ms 帧预算让出主线程，并在 onProgress 回调内同步 cancel() 时立即停止调度后续帧。
 * 模块边界：位于 src/core/paper-index 编排层，仅单向依赖同目录 registry/types/citations/acronyms/symbols，严禁访问 window、document、Vue 或任何网络与存储接口。
 */

import {extractAcronymDefinitions, findAcronymOccurrences} from './acronyms';
import {extractInlineCitations, isReferencesHeading, matchLinkToBibliography, parseBibliographyBlock} from './citations';
import {
    createPaperIndexRegistry,
    DEFAULT_PAPER_INDEX_LIMITS,
    makeOrderKey,
    normalizePaperIndexLimits,
    type MutableCitation,
} from './registry';
import {createSymbolOccurrenceMatcher, extractSymbolDefinitions, normalizeSymbolKey, type SymbolOccurrenceMatcher} from './symbols';
import type {
    IncrementalPaperIndexer,
    IncrementalPaperIndexerOptions,
    PaperAnchor,
    PaperDocumentInput,
    PaperEntityIndex,
    PaperIndexLimits,
    PaperLinkInput,
    PaperPageInput,
} from './types';

export {DEFAULT_PAPER_INDEX_LIMITS, normalizePaperIndexLimits};

function defaultClock(): number {
    return globalThis.performance.now();
}

function defaultScheduleFrame(callback: () => void): ReturnType<typeof setTimeout> {
    return setTimeout(callback, 0);
}

/** 取消由默认调度器创建的异步宏任务句柄。 */
function defaultCancelFrame(handle: unknown): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
}

/** 创建按页分帧的增量学术实体索引器；默认每帧最多占用 8ms，并允许动态提升可见页优先级。 */
export function createIncrementalPaperIndexer(
    input: PaperDocumentInput,
    options: IncrementalPaperIndexerOptions = {},
): IncrementalPaperIndexer {
    // 步骤 1：初始化配额、时钟/调度器、实体仓库与分帧游标状态。
    const limits = normalizePaperIndexLimits(options.limits);
    const now = options.now ?? defaultClock;
    const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame;
    const cancelFrame = options.cancelFrame ?? defaultCancelFrame;
    const pages = input.pages;
    const registry = createPaperIndexRegistry(input.documentId, pages.length, limits);

    let inReferencesSection = false;
    let definitionCursor = 0;
    let occurrenceQueue: number[] = [];
    const scannedOccurrencePages = new Set<number>();
    const pagesByNumber = new Map<number, PaperPageInput>();
    let cancelled = false;
    let pendingFrame: unknown;
    let done = false;
    let cachedAcronymSet: Set<string> | undefined;
    let cachedSymbolMatcher: SymbolOccurrenceMatcher | undefined;

    for (const page of pages) pagesByNumber.set(page.pageNumber, page);
    for (const preset of input.citations ?? []) registry.registerCitation(preset);

    // 步骤 2：定义单页定义扫描、PDF 链接注释合并与正文出现点扫描函数。
    const scanDefinitionsForPage = (page: PaperPageInput): void => {
        const surface = page.surface ?? 'pdf-layout';
        for (let blockIndex = 0; blockIndex < page.blocks.length; blockIndex += 1) {
            const block = page.blocks[blockIndex];
            const text = block.text.trim();
            if (!text) continue;
            const orderKey = makeOrderKey(page.pageNumber, blockIndex);
            const anchor: PaperAnchor = {
                surface,
                pageNumber: page.pageNumber,
                rect: block.rect,
                segmentIndex: block.segmentIndex,
                domAnchorId: block.domAnchorId,
                orderKey,
            };

            if (block.kind === 'heading' && isReferencesHeading(text)) {
                inReferencesSection = true;
                continue;
            }
            if (block.kind === 'bibliography' || inReferencesSection) {
                for (const item of parseBibliographyBlock(text, anchor, limits.maxReferenceChars)) {
                    registry.registerCitation(item);
                }
                continue;
            }

            for (const found of extractAcronymDefinitions(text, anchor, orderKey, limits.maxSentenceChars, block.translatedText)) {
                registry.registerAcronymDefinition(found.acronym, found.expansion, found.definition);
            }
            for (const found of extractSymbolDefinitions(text, anchor, orderKey, limits.maxSentenceChars, block.translatedText)) {
                registry.registerSymbolDefinition(found.symbol, found.definition);
            }
            for (const token of block.latexTokens ?? []) {
                const normalized = normalizeSymbolKey(token);
                if (!normalized) continue;
                const existing = registry.symbolsByKey.get(normalized.canonicalKey);
                if (!existing) {
                    registry.registerSymbolDefinition(normalized, {
                        anchor,
                        sentence: text.slice(0, limits.maxSentenceChars),
                        translatedSentence: block.translatedText,
                        confidence: 'heuristic',
                        orderKey,
                    });
                } else if (normalized.displayLatex && (!existing.displayLatex || (!existing.displayLatex.includes('\\') && normalized.displayLatex.includes('\\')))) {
                    existing.displayLatex = normalized.displayLatex;
                }
            }
        }
    };

    const applyPageLinks = (pageNumber: number, links: readonly PaperLinkInput[]): void => {
        if (!links.length || !registry.citations.size) return;
        const allCitations = [...registry.citations.values()];
        for (let index = 0; index < links.length; index += 1) {
            const link = links[index];
            const matched = matchLinkToBibliography(link, allCitations);
            if (!matched) continue;
            const record = registry.citations.get(matched.id)!;
            const orderKey = makeOrderKey(pageNumber, index);
            registry.addOccurrenceHit(pageNumber, record, link.label ?? record.citeKey, {
                surface: 'pdf-layout',
                pageNumber,
                rect: link.rect,
                orderKey,
            }, orderKey);
        }
    };

    const scanOccurrencesForPage = (page: PaperPageInput): void => {
        const surface = page.surface ?? 'pdf-layout';
        const knownAcronymSet = cachedAcronymSet ??= new Set(registry.acronymsByCode.keys());
        const matchSymbols = cachedSymbolMatcher ??= createSymbolOccurrenceMatcher(registry.symbolsByKey);

        if (page.links?.length) applyPageLinks(page.pageNumber, page.links);

        for (let blockIndex = 0; blockIndex < page.blocks.length; blockIndex += 1) {
            const block = page.blocks[blockIndex];
            if (block.kind === 'bibliography') continue;
            const text = block.text;
            if (!text.trim()) continue;
            const baseOrder = makeOrderKey(page.pageNumber, blockIndex);

            if (registry.citations.size) {
                for (const cite of extractInlineCitations(text)) {
                    const matched = new Set<MutableCitation>();
                    for (const num of cite.numericKeys) {
                        const hit = registry.citationsByNum.get(num);
                        if (hit) matched.add(hit);
                    }
                    for (const key of cite.authorYearKeys) {
                        const hit = registry.citationsByAuthorYear.get(key);
                        if (hit) matched.add(hit);
                    }
                    for (const entry of matched) {
                        const orderKey = baseOrder + Math.min(999, cite.start);
                        registry.addOccurrenceHit(page.pageNumber, entry, cite.label, {
                            surface,
                            pageNumber: page.pageNumber,
                            rect: block.rect,
                            segmentIndex: block.segmentIndex,
                            domAnchorId: block.domAnchorId,
                            charStart: cite.start,
                            charEnd: cite.end,
                            orderKey,
                        }, orderKey);
                    }
                }
            }

            if (knownAcronymSet.size) {
                for (const span of findAcronymOccurrences(text, knownAcronymSet)) {
                    const entry = registry.acronymsByCode.get(span.acronym)!;
                    const orderKey = baseOrder + Math.min(999, span.start);
                    registry.addOccurrenceHit(page.pageNumber, entry, span.acronym, {
                        surface,
                        pageNumber: page.pageNumber,
                        rect: block.rect,
                        segmentIndex: block.segmentIndex,
                        domAnchorId: block.domAnchorId,
                        charStart: span.start,
                        charEnd: span.end,
                        orderKey,
                    }, orderKey);
                }
            }

            if (registry.symbolsByKey.size) {
                for (const span of matchSymbols(text)) {
                    const entry = registry.symbolsByKey.get(span.canonicalKey)!;
                    const orderKey = baseOrder + Math.min(999, span.start);
                    registry.addOccurrenceHit(page.pageNumber, entry, entry.displayText, {
                        surface,
                        pageNumber: page.pageNumber,
                        rect: block.rect,
                        segmentIndex: block.segmentIndex,
                        domAnchorId: block.domAnchorId,
                        charStart: span.start,
                        charEnd: span.end,
                        orderKey,
                    }, orderKey);
                }
            }
        }
    };

    // 步骤 3：组装分帧推进、优先级重排、链接合并与取消调度接口。
    const snapshot = (): PaperEntityIndex => registry.snapshot(scannedOccurrencePages.size);

    const initializeOccurrenceQueue = (): void => {
        if (occurrenceQueue.length || scannedOccurrencePages.size) return;
        occurrenceQueue = pages.map(page => page.pageNumber);
    };

    const step = (budgetMs = limits.frameBudgetMs): {readonly done: boolean; readonly index: PaperEntityIndex} => {
        if (done || cancelled) return {done, index: snapshot()};
        const started = now();

        while (definitionCursor < pages.length) {
            scanDefinitionsForPage(pages[definitionCursor]!);
            definitionCursor += 1;
            if (now() - started >= budgetMs) {
                const snap = snapshot();
                options.onProgress?.(snap, false);
                return {done: false, index: snap};
            }
        }

        initializeOccurrenceQueue();

        while (occurrenceQueue.length > 0) {
            const pageNumber = occurrenceQueue.shift()!;
            scanOccurrencesForPage(pagesByNumber.get(pageNumber)!);
            scannedOccurrencePages.add(pageNumber);
            if (occurrenceQueue.length > 0 && now() - started >= budgetMs) {
                const snap = snapshot();
                options.onProgress?.(snap, false);
                return {done: false, index: snap};
            }
        }

        done = true;
        const snap = snapshot();
        options.onProgress?.(snap, true);
        return {done: true, index: snap};
    };

    const prioritizePages = (pageNumbers: readonly number[]): void => {
        if (done || cancelled || !pageNumbers.length) return;
        initializeOccurrenceQueue();
        const priority = pageNumbers.filter(num => pagesByNumber.has(num) && !scannedOccurrencePages.has(num));
        if (!priority.length) return;
        const prioritySet = new Set(priority);
        occurrenceQueue = [...priority, ...occurrenceQueue.filter(num => !prioritySet.has(num))];
    };

    const mergeLinks = (pageNumber: number, links: readonly PaperLinkInput[]): PaperEntityIndex => {
        applyPageLinks(pageNumber, links);
        return snapshot();
    };

    const cancel = (): void => {
        cancelled = true;
        if (pendingFrame !== undefined) {
            cancelFrame(pendingFrame);
            pendingFrame = undefined;
        }
    };

    const run = (): Promise<PaperEntityIndex> => new Promise(resolve => {
        const tick = (): void => {
            pendingFrame = undefined;
            if (cancelled) {
                resolve(snapshot());
                return;
            }
            const result = step(limits.frameBudgetMs);
            if (result.done || cancelled) {
                resolve(result.index);
                return;
            }
            pendingFrame = scheduleFrame(tick);
        };
        tick();
    });

    return {
        prioritizePages,
        mergeLinks,
        step,
        run,
        cancel,
        snapshot,
        isDone: () => done,
    };
}

/** 同步一次性构建学术实体索引（适合单元测试与小型 ArXiv HTML 页面）。 */
export function buildPaperEntityIndex(
    input: PaperDocumentInput,
    limits?: Partial<PaperIndexLimits>,
): PaperEntityIndex {
    return createIncrementalPaperIndexer(input, {limits}).step(Number.POSITIVE_INFINITY).index;
}
