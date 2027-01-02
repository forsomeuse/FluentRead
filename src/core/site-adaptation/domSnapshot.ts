/**
 * @file src/core/site-adaptation/domSnapshot.ts
 * 文件职责：为站点适配故障排查生成经过四重本地脱敏的最小可复现 DOM 骨架、安全 URL 与白名单计算样式快照。
 * 主要内容：定义结构属性与 15 项布局计算样式白名单、容量硬上限，结合 `snapshotRedaction.ts` 的 URL 与文本脱敏能力，完成开放 ShadowRoot 宿主链追踪、祖先最小子树投影及 UTF-8 字节预算截断。
 * 模块边界：纯领域算法，仅消费显式传入的 Element、URL 字符串与注入式 readComputedStyle 端口，绝不访问全局 window/document、不修改宿主 DOM、不发起网络请求。
 */

import {
    createSnapshotRedactor,
    sanitizeSnapshotPathname,
    sanitizeSnapshotUrl,
    SNAPSHOT_MAX_TEXT_CHUNK_LENGTH,
    transformSnapshotTextNode,
    type DomSnapshotRedactionSummary,
    type SanitizedUrlResult,
    type SnapshotTextMode,
} from './snapshotRedaction';

export {
    sanitizeSnapshotUrl,
    type DomSnapshotRedactionSummary,
    type SanitizedUrlResult,
    type SnapshotTextMode,
};

export const SNAPSHOT_ALLOWED_ATTRIBUTES = Object.freeze([
    'id',
    'class',
    'role',
    'dir',
    'lang',
    'translate',
    'data-testid',
    'data-slot',
    'itemprop',
    'aria-label',
    'aria-hidden',
    'contenteditable',
] as const);

export const SNAPSHOT_COMPUTED_STYLE_PROPERTIES = Object.freeze([
    'display',
    'position',
    'overflow',
    'overflow-x',
    'overflow-y',
    'white-space',
    'writing-mode',
    'direction',
    'visibility',
    'opacity',
    'line-clamp',
    '-webkit-line-clamp',
    'content-visibility',
    'font-size',
    'line-height',
] as const);

export const SNAPSHOT_DEFAULT_LIMITS = Object.freeze({
    maxAncestorDepth: 6,
    maxNodes: 120,
    maxHtmlBytes: 24 * 1024,
    maxTextChunkLength: SNAPSHOT_MAX_TEXT_CHUNK_LENGTH,
    maxAttributeLength: 256,
    maxShadowHostHops: 8,
});

export type ComputedStyleSource =
    | {getPropertyValue(property: string): string}
    | Readonly<Record<string, string | undefined>>;

export type ReadComputedStylePort = (element: Element) => ComputedStyleSource | null | undefined;

export interface RedactedDomSnapshotOptions {
    url: string;
    textMode?: SnapshotTextMode;
    customTerms?: readonly string[];
    readComputedStyle?: ReadComputedStylePort;
    maxAncestorDepth?: number;
    maxNodes?: number;
    maxHtmlBytes?: number;
}

export interface RedactedDomSnapshot {
    textMode: SnapshotTextMode;
    page: {
        sanitizedOrigin: string;
        sanitizedPathname: string;
        isInOpenShadowDom: boolean;
        shadowHostChain: string[];
    };
    redactionSummary: DomSnapshotRedactionSummary;
    minimalHtml: string;
    targetSelector: string;
    computedStyleSummary: Record<string, string>;
}

const ALLOWED_ATTRIBUTE_SET = new Set<string>(SNAPSHOT_ALLOWED_ATTRIBUTES);
const CODE_TAGS = new Set(['code', 'pre', 'kbd', 'samp']);
const SKIPPED_SUBTREE_TAGS = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed']);
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

/** 将数值参数收敛至指定闭区间，非有限数回退默认值。 */
function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** 转义 HTML 文本节点中的特殊标记字符。 */
function escapeHtmlText(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
}

/** 计算单个 Unicode 字符在 UTF-8 编码下的字节长度，避免截断循环内反复分配 Uint8Array。 */
function utf8CharByteLength(char: string): number {
    const codePoint = char.codePointAt(0)!;
    if (codePoint <= 0x7f) return 1;
    if (codePoint <= 0x7ff) return 2;
    if (codePoint <= 0xffff) return 3;
    return 4;
}

/** 向上追踪开放 ShadowRoot 宿主链（最多 maxShadowHostHops 层），输出由外到内的宿主标签名。 */
function inspectShadowHostChain(element: Element): {isInOpenShadowDom: boolean; shadowHostChain: string[]} {
    // 步骤 1：逐层上溯至当前树根节点，若为 DocumentFragment 且带 host 则记录宿主标签名。
    const chain: string[] = [];
    let current: Node | null = element;
    for (let hop = 0; hop < SNAPSHOT_DEFAULT_LIMITS.maxShadowHostHops && current; hop += 1) {
        let root: Node = current;
        while (root.parentNode) root = root.parentNode;
        const maybeHost = (root as {host?: unknown}).host;
        if (root.nodeType === 11 && maybeHost && typeof maybeHost === 'object' && 'tagName' in maybeHost) {
            const hostEl = maybeHost as Element;
            chain.push(hostEl.tagName.toLowerCase());
            current = hostEl;
        } else {
            break;
        }
    }
    // 步骤 2：反转为外层到内层顺序便于排查嵌套封装。
    chain.reverse();
    return {
        isInOpenShadowDom: chain.length > 0,
        shadowHostChain: chain,
    };
}

/** 调用注入端口读取白名单计算样式，过滤包含 url(...) 的潜在隐私泄漏值并限制单项长度。 */
function extractComputedStyleSummary(
    element: Element,
    readComputedStyle?: ReadComputedStylePort,
): Record<string, string> {
    // 步骤 1：安全调用注入读取器；宿主抛错或返回空值时降级为空摘要。
    if (!readComputedStyle) return {};
    let source: ComputedStyleSource | null | undefined;
    try {
        source = readComputedStyle(element);
    } catch {
        return {};
    }
    if (!source || typeof source !== 'object') return {};
    // 步骤 2：仅提取白名单布局样式属性并丢弃含 url(...) 的取值。
    const summary: Record<string, string> = {};
    for (const property of SNAPSHOT_COMPUTED_STYLE_PROPERTIES) {
        let rawValue = '';
        if ('getPropertyValue' in source && typeof source.getPropertyValue === 'function') {
            rawValue = source.getPropertyValue(property);
        } else {
            const record = source as Readonly<Record<string, string | undefined>>;
            rawValue = record[property] ?? '';
        }
        const value = rawValue.trim();
        if (!value || /url\s*\(/iu.test(value)) continue;
        summary[property] = value.slice(0, 96);
    }
    return summary;
}

/**
 * 对传入的目标 DOM 元素执行本地四重隐私脱敏并抽取最小可复现 DOM 骨架快照。
 * 不修改原 DOM，不读取任何浏览器全局对象，受最大祖先层数、最大节点数和最大 HTML 字节数守卫。
 */
export function createRedactedDomSnapshot(
    targetElement: Element,
    options: RedactedDomSnapshotOptions,
): RedactedDomSnapshot {
    // 步骤 1：归一化模式与安全上限，初始化脱敏器与汇总统计。
    const textMode: SnapshotTextMode = options.textMode === 'pii-masked-only' ? 'pii-masked-only' : 'structural-lorem';
    const customTerms = options.customTerms ?? [];
    const maxAncestorDepth = clampInt(options.maxAncestorDepth, SNAPSHOT_DEFAULT_LIMITS.maxAncestorDepth, 1, 12);
    const maxNodes = clampInt(options.maxNodes, SNAPSHOT_DEFAULT_LIMITS.maxNodes, 8, 200);
    const maxHtmlBytes = clampInt(options.maxHtmlBytes, SNAPSHOT_DEFAULT_LIMITS.maxHtmlBytes, 512, SNAPSHOT_DEFAULT_LIMITS.maxHtmlBytes);

    const redactionSummary: DomSnapshotRedactionSummary = {
        piiHits: 0,
        piiByCategory: {},
        droppedAttributes: 0,
        truncatedNodes: 0,
        urlSegmentsRedacted: 0,
    };
    const redact = createSnapshotRedactor(customTerms, redactionSummary);

    // 步骤 2：清洗页面 URL、探测 Shadow DOM 宿主链并读取白名单计算样式。
    const sanitizedUrl = sanitizeSnapshotUrl(options.url, customTerms);
    redactionSummary.urlSegmentsRedacted = sanitizedUrl.redactedSegments;

    const shadowInfo = inspectShadowHostChain(targetElement);
    const computedStyleSummary = extractComputedStyleSummary(targetElement, options.readComputedStyle);

    // 步骤 3：向上回溯至多 maxAncestorDepth 层语义祖先，构造包含目标节点的最小锚定子树。
    const ancestry: Element[] = [targetElement];
    let cursor = targetElement.parentElement;
    while (cursor && ancestry.length <= maxAncestorDepth) {
        ancestry.push(cursor);
        if (cursor.tagName.toLowerCase() === 'body') break;
        cursor = cursor.parentElement;
    }
    const ancestrySet = new Set<Element>(ancestry);
    const rootElement = ancestry[ancestry.length - 1]!;

    let visitedNodes = 0;

    const renderAttributes = (element: Element): string => {
        const parts: string[] = [];
        for (const attr of Array.from(element.attributes)) {
            const name = attr.name.toLowerCase();
            if (name === 'href') {
                const rawHref = attr.value.trim();
                if (rawHref.startsWith('/') && !rawHref.startsWith('//')) {
                    const sanitizedPath = sanitizeSnapshotPathname(rawHref.split(/[?#]/u)[0]!, redact);
                    parts.push(`href="${escapeHtmlText(sanitizedPath.pathname).replaceAll('"', '&quot;')}"`);
                } else {
                    redactionSummary.droppedAttributes += 1;
                }
                continue;
            }
            if (!ALLOWED_ATTRIBUTE_SET.has(name)) {
                redactionSummary.droppedAttributes += 1;
                continue;
            }
            const boundedValue = attr.value.slice(0, SNAPSHOT_DEFAULT_LIMITS.maxAttributeLength);
            const maskedValue = redact(boundedValue).text;
            parts.push(`${name}="${escapeHtmlText(maskedValue).replaceAll('"', '&quot;')}"`);
        }
        if (element === targetElement) {
            parts.push('data-fr-snapshot-target="true"');
        }
        return parts.length > 0 ? ` ${parts.join(' ')}` : '';
    };

    const serializeNode = (node: Node, insideTargetSubtree: boolean, insideCode: boolean): string => {
        if (node.nodeType === 3) {
            const raw = (node as Text).data;
            if (!raw.trim()) return '';
            return escapeHtmlText(transformSnapshotTextNode(raw, textMode, insideCode, redact));
        }
        if (node.nodeType !== 1) return '';
        const element = node as Element;
        const tag = element.tagName.toLowerCase();
        if (SKIPPED_SUBTREE_TAGS.has(tag)) {
            redactionSummary.truncatedNodes += 1;
            return '';
        }
        if (visitedNodes >= maxNodes) {
            redactionSummary.truncatedNodes += 1;
            return '';
        }
        visitedNodes += 1;

        const attrs = renderAttributes(element);
        if (VOID_TAGS.has(tag)) {
            return `<${tag}${attrs}>`;
        }

        const isTarget = element === targetElement;
        const onAncestryPath = ancestrySet.has(element);
        // 祖先旁支仅保留轻量结构占位，避免无关页面分支挤占节点预算。
        if (!insideTargetSubtree && !onAncestryPath) {
            return `<${tag}${attrs}><!-- sibling --></${tag}>`;
        }

        const nextInsideTarget = insideTargetSubtree || isTarget;
        const nextInsideCode = insideCode || CODE_TAGS.has(tag);
        const childrenHtml: string[] = [];
        for (const child of Array.from(element.childNodes)) {
            const fragment = serializeNode(child, nextInsideTarget, nextInsideCode);
            if (fragment) childrenHtml.push(fragment);
        }
        return `<${tag}${attrs}>${childrenHtml.join('')}</${tag}>`;
    };

    // 步骤 4：序列化最小子树并在超出 UTF-8 字节预算时按完整 Unicode 字符安全截断。
    let minimalHtml = serializeNode(rootElement, rootElement === targetElement, false);
    const encoder = new TextEncoder();
    if (encoder.encode(minimalHtml).byteLength > maxHtmlBytes) {
        const suffix = '<!-- truncated -->';
        const suffixBytes = encoder.encode(suffix).byteLength;
        const budget = Math.max(0, maxHtmlBytes - suffixBytes);
        let kept = '';
        let usedBytes = 0;
        for (const char of minimalHtml) {
            const charBytes = utf8CharByteLength(char);
            if (usedBytes + charBytes > budget) break;
            kept += char;
            usedBytes += charBytes;
        }
        minimalHtml = `${kept}${suffix}`;
        redactionSummary.truncatedNodes += 1;
    }

    return {
        textMode,
        page: {
            sanitizedOrigin: sanitizedUrl.sanitizedOrigin,
            sanitizedPathname: sanitizedUrl.sanitizedPathname,
            isInOpenShadowDom: shadowInfo.isInOpenShadowDom,
            shadowHostChain: shadowInfo.shadowHostChain,
        },
        redactionSummary,
        minimalHtml,
        targetSelector: '[data-fr-snapshot-target="true"]',
        computedStyleSummary,
    };
}
