/**
 * @file src/core/epub/cfi.ts
 * 文件职责：提供零外部依赖的 IDPF EPUB CFI 1.1 引擎公共入口，涵盖规范格式化、序关系比较以及面向章节 DOM 的生成与容错解析回退。
 * 主要内容：重新导出 cfiTypes 类型与 cfiParser 解析函数；实现单点/范围 CFI 序列化、阅读序比较、无 DOM spine 段序生成、结构化 DOM 节点反向构造以及支持 ID 断言修复和祖先降级的定位算法。
 * 模块边界：本文件属于 core 纯算法层，不导入浏览器全局对象、WXT、Vue 或任何第三方库；对 DOM 的读写均通过最小结构接口注入，便于在无 DOM 环境中实现 100% 四维单测覆盖。
 */

import {parseEpubCfi} from './cfiParser';
import {
    escapeEpubCfiAssertion,
    type EpubCfiDomNode,
    type EpubCfiLocation,
    type EpubCfiPath,
    type EpubCfiStep,
    type EpubCfiTerminus,
    type ResolvedEpubCfiDomTarget,
} from './cfiTypes';

export {
    EPUB_CFI_MAX_LENGTH,
    escapeEpubCfiAssertion,
    type EpubCfiAssertion,
    type EpubCfiDomNode,
    type EpubCfiLocation,
    type EpubCfiPath,
    type EpubCfiStep,
    type EpubCfiTerminus,
    type ResolvedEpubCfiDomTarget,
} from './cfiTypes';
export {isValidEpubCfi, parseEpubCfi} from './cfiParser';

/** 将单个路径步进序列化为 `/index` 或 `/index[id]`。 */
function formatStep(step: EpubCfiStep): string {
    return step.id !== undefined ? `/${step.index}[${escapeEpubCfiAssertion(step.id)}]` : `/${step.index}`;
}

/** 序列化终结点偏移、文本上下文断言与偏向参数。 */
function formatTerminus(terminus: EpubCfiTerminus | undefined): string {
    if (!terminus) return '';
    // 步骤 1：拼接可选字符偏移。
    let result = terminus.offset !== undefined ? `:${terminus.offset}` : '';
    // 步骤 2：存在文本断言或偏向参数时按规范转义后包裹在方括号中。
    const hasBefore = terminus.assertion?.before !== undefined;
    const hasAfter = terminus.assertion?.after !== undefined;
    const hasText = hasBefore || hasAfter;
    const hasSide = terminus.side !== undefined;
    if (hasText || hasSide) {
        const textPart = hasText
            ? `${hasBefore ? escapeEpubCfiAssertion(terminus.assertion!.before!) : ''}${hasAfter ? `,${escapeEpubCfiAssertion(terminus.assertion!.after!)}` : ''}`
            : '';
        const sidePart = hasSide ? `;s=${terminus.side}` : '';
        result += `[${textPart}${sidePart}]`;
    }
    return result;
}

/** 将结构化单点或范围路径序列化为规范 `epubcfi(...)` 字符串。 */
export function formatEpubCfi(location: {readonly start: EpubCfiPath; readonly end?: EpubCfiPath}): string {
    // 步骤 1：生成 spine 间接跳转前缀。
    const {start, end} = location;
    const spineStep = (start.spineIndex + 1) * 2;
    const spinePart = `/6/${spineStep}${start.spineIdRef !== undefined ? `[${escapeEpubCfiAssertion(start.spineIdRef)}]` : ''}!`;
    if (!end || end.spineIndex !== start.spineIndex) {
        const steps = start.steps.map(formatStep).join('');
        return `epubcfi(${spinePart}${steps}${formatTerminus(start.terminus)})`;
    }
    // 步骤 2：提取起止路径的公共前缀，输出规范范围格式。
    let common = 0;
    const maxCommon = Math.min(start.steps.length, end.steps.length);
    while (common < maxCommon
        && start.steps[common]!.index === end.steps[common]!.index
        && start.steps[common]!.id === end.steps[common]!.id) {
        common += 1;
    }
    const parentSteps = start.steps.slice(0, common).map(formatStep).join('');
    const startTail = start.steps.slice(common).map(formatStep).join('') + formatTerminus(start.terminus);
    const endTail = end.steps.slice(common).map(formatStep).join('') + formatTerminus(end.terminus);
    return `epubcfi(${spinePart}${parentSteps},${startTail},${endTail})`;
}

/** 为无 DOM 场景（如文档历史/材料恢复）生成按 spine 与段序稳定对齐的 EPUB CFI。 */
export function buildEpubCfiFromSpineSegment(
    spineIndex: number,
    segmentIndexInChapter: number,
    options?: {
        readonly spineIdRef?: string;
        readonly elementId?: string;
        readonly charOffset?: number;
    },
): string {
    // 步骤 1：归一化 spine 索引与段序号为非负整数。
    const safeSpine = Number.isInteger(spineIndex) && spineIndex >= 0 ? spineIndex : 0;
    const safeSegment = Number.isInteger(segmentIndexInChapter) && segmentIndexInChapter >= 0 ? segmentIndexInChapter : 0;
    // 步骤 2：构造 body 步进、段落元素步进与可选字符偏移。
    const steps: EpubCfiStep[] = [
        {index: 4},
        options?.elementId ? {index: (safeSegment + 1) * 2, id: options.elementId} : {index: (safeSegment + 1) * 2},
    ];
    const hasOffset = typeof options?.charOffset === 'number' && Number.isSafeInteger(options.charOffset) && options.charOffset >= 0;
    if (hasOffset) steps.push({index: 1});
    return formatEpubCfi({
        start: {
            spineIndex: safeSpine,
            ...(options?.spineIdRef ? {spineIdRef: options.spineIdRef} : {}),
            steps,
            ...(hasOffset ? {terminus: {offset: options!.charOffset!}} : {}),
        },
    });
}

/** 按 spine、步进索引、字符偏移与偏向断言顺序比较两条 CFI 路径。 */
function comparePaths(left: EpubCfiPath, right: EpubCfiPath): -1 | 0 | 1 {
    // 步骤 1：先比较 spine 顺序，再逐层比较路径步进。
    if (left.spineIndex !== right.spineIndex) return left.spineIndex < right.spineIndex ? -1 : 1;
    const minLen = Math.min(left.steps.length, right.steps.length);
    for (let i = 0; i < minLen; i += 1) {
        const a = left.steps[i]!.index;
        const b = right.steps[i]!.index;
        if (a !== b) return a < b ? -1 : 1;
    }
    if (left.steps.length !== right.steps.length) return left.steps.length < right.steps.length ? -1 : 1;
    // 步骤 2：步进完全相同时比较字符偏移与偏向（b < 无偏向 < a）。
    const leftOffset = left.terminus?.offset ?? 0;
    const rightOffset = right.terminus?.offset ?? 0;
    if (leftOffset !== rightOffset) return leftOffset < rightOffset ? -1 : 1;
    const sideRank = (side?: 'a' | 'b') => (side === 'b' ? -1 : side === 'a' ? 1 : 0);
    const leftSide = sideRank(left.terminus?.side);
    const rightSide = sideRank(right.terminus?.side);
    if (leftSide !== rightSide) return leftSide < rightSide ? -1 : 1;
    return 0;
}

/** 将字符串或已解析对象归一化为 EpubCfiLocation。 */
function asLocation(value: string | EpubCfiLocation): EpubCfiLocation | null {
    return typeof value === 'string' ? parseEpubCfi(value) : value;
}

/** 按文档阅读序比较两个 EPUB CFI；任意输入非法时返回 null。 */
export function compareEpubCfi(left: string | EpubCfiLocation, right: string | EpubCfiLocation): -1 | 0 | 1 | null {
    // 步骤 1：解析两端输入并先比较起点路径。
    const a = asLocation(left);
    const b = asLocation(right);
    if (!a || !b) return null;
    const startCmp = comparePaths(a.start, b.start);
    if (startCmp !== 0) return startCmp;
    // 步骤 2：起点相同时，单点排在范围之前，双范围继续比较终点路径。
    if (!a.end && !b.end) return 0;
    if (!a.end) return -1;
    if (!b.end) return 1;
    return comparePaths(a.end, b.end);
}

/** 收集节点下的直接子元素（忽略文本与注释节点）。 */
function elementChildrenOf(node: EpubCfiDomNode): EpubCfiDomNode[] {
    const list: EpubCfiDomNode[] = [];
    for (let i = 0; i < node.childNodes.length; i += 1) {
        const child = node.childNodes[i]!;
        if (child.nodeType === 1) list.push(child);
    }
    return list;
}

/** 依照 CFI 1.1 规范将父节点下的连续文本节点归并为逻辑文本块（奇数步 1, 3, 5...）。 */
function textChunksOf(parent: EpubCfiDomNode): Array<{readonly step: number; readonly nodes: EpubCfiDomNode[]}> {
    // 步骤 1：初始化块集合与 flush 闭包。
    const chunks: Array<{readonly step: number; readonly nodes: EpubCfiDomNode[]}> = [];
    let elementCount = 0;
    let currentNodes: EpubCfiDomNode[] = [];
    const flush = () => {
        if (currentNodes.length > 0) {
            chunks.push({step: elementCount * 2 + 1, nodes: currentNodes});
            currentNodes = [];
        }
    };
    // 步骤 2：按子节点顺序聚合同区间连续文本节点，遇到元素节点时切分并递增偶数步计数。
    for (let i = 0; i < parent.childNodes.length; i += 1) {
        const child = parent.childNodes[i]!;
        if (child.nodeType === 1) {
            flush();
            elementCount += 1;
        } else if (child.nodeType === 3) {
            currentNodes.push(child);
        }
    }
    flush();
    return chunks;
}

/** 从章节 DOM 根节点与目标节点（元素或文本节点）构造规范 EPUB CFI。 */
export function buildEpubCfiFromDomNode(
    spineIndex: number,
    rootElement: EpubCfiDomNode,
    targetNode: EpubCfiDomNode,
    charOffset?: number,
    spineIdRef?: string,
): string | null {
    // 步骤 1：校验 spine 索引并处理目标为文本节点时的逻辑文本块偏移合并。
    if (!Number.isInteger(spineIndex) || spineIndex < 0) return null;
    const steps: EpubCfiStep[] = [];
    let current: EpubCfiDomNode | null = targetNode;
    let mergedOffset = typeof charOffset === 'number' && Number.isSafeInteger(charOffset) && charOffset >= 0 ? charOffset : undefined;

    if (current.nodeType === 3) {
        const parent = current.parentNode;
        if (!parent) return null;
        const chunks = textChunksOf(parent);
        let foundStep: number | undefined;
        let prefixLength = 0;
        for (const chunk of chunks) {
            let chunkOffset = 0;
            for (const textNode of chunk.nodes) {
                if (textNode === current) {
                    foundStep = chunk.step;
                    prefixLength = chunkOffset;
                    break;
                }
                chunkOffset += (textNode.nodeValue ?? '').length;
            }
            if (foundStep !== undefined) break;
        }
        if (foundStep === undefined) return null;
        steps.push({index: foundStep});
        if (mergedOffset !== undefined) mergedOffset += prefixLength;
        current = parent;
    }

    // 步骤 2：沿父链向上回溯至 rootElement，记录每一层元素步进及可选 ID 断言。
    while (current !== rootElement) {
        const parent: EpubCfiDomNode | null = current.parentNode;
        if (!parent) return null;
        const elements = elementChildrenOf(parent);
        const elementIndex = elements.indexOf(current);
        if (elementIndex < 0) return null;
        const id = typeof current.id === 'string' && current.id.length > 0 ? current.id : undefined;
        steps.push(id ? {index: (elementIndex + 1) * 2, id} : {index: (elementIndex + 1) * 2});
        current = parent;
    }

    // 步骤 3：反转为自顶向下顺序并格式化输出。
    steps.reverse();
    if (steps.length === 0) steps.push({index: 4});

    return formatEpubCfi({
        start: {
            spineIndex,
            ...(spineIdRef ? {spineIdRef} : {}),
            steps,
            ...(mergedOffset !== undefined ? {terminus: {offset: mergedOffset}} : {}),
        },
    });
}

/** 在抽象 DOM 子树中按元素 ID 深度优先查找匹配节点。 */
function findElementById(root: EpubCfiDomNode, id: string): EpubCfiDomNode | null {
    if (root.nodeType === 1 && root.id === id) return root;
    for (let i = 0; i < root.childNodes.length; i += 1) {
        const child = root.childNodes[i]!;
        if (child.nodeType === 1) {
            const match = findElementById(child, id);
            if (match) return match;
        }
    }
    return null;
}

/** 在章节 DOM 树内解析 EPUB CFI；支持元素 ID 断言容错修复、字符偏移钳制与最近祖先降级回退。 */
export function resolveEpubCfiInDom(
    cfi: string | EpubCfiLocation,
    rootElement: EpubCfiDomNode,
): ResolvedEpubCfiDomTarget | null {
    // 步骤 1：解析输入 CFI 并从章节根节点开始逐级匹配。
    const location = asLocation(cfi);
    if (!location) return null;
    const {steps, terminus} = location.start;
    let current: EpubCfiDomNode = rootElement;
    let fallback = false;

    // 步骤 2：偶数步按序号与 ID 断言定位元素（失败时尝试 ID 修复或最近祖先回退）。
    for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i]!;
        if (step.index % 2 === 0) {
            const elements = elementChildrenOf(current);
            const targetIdx = step.index / 2 - 1;
            const candidate = elements[targetIdx];
            if (candidate && (!step.id || candidate.id === step.id)) {
                current = candidate;
                continue;
            }
            if (step.id) {
                const byId = findElementById(rootElement, step.id);
                if (byId) {
                    current = byId;
                    fallback = true;
                    continue;
                }
            }
            if (candidate) {
                current = candidate;
                fallback = true;
                continue;
            }
            // 目标元素不存在时停留在最近有效祖先节点并诚实标记降级。
            return {node: current, offset: 0, fallback: true};
        }

        // 步骤 3：奇数步定位逻辑文本块，并在跨节点合并后按偏移落位或钳制到块尾。
        const chunks = textChunksOf(current);
        const chunk = chunks.find(entry => entry.step === step.index);
        if (!chunk) {
            return {node: current, offset: 0, fallback: true};
        }
        const requestedOffset = terminus?.offset ?? 0;
        let remaining = requestedOffset;
        for (const textNode of chunk.nodes) {
            const length = (textNode.nodeValue ?? '').length;
            if (remaining <= length) {
                return {node: textNode, offset: remaining, fallback};
            }
            remaining -= length;
        }
        const lastText = chunk.nodes.at(-1)!;
        return {node: lastText, offset: (lastText.nodeValue ?? '').length, fallback: true};
    }

    return {node: current, offset: terminus?.offset ?? 0, fallback};
}
