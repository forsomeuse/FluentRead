/**
 * @file src/core/site-adaptation/facebookPublicPostDialogLabel.ts
 * 文件职责：保护 Facebook 公开帖子原生 modal dialog 的 IDREF 标签，避免重复翻译 UI 作者副本。
 * 主要内容：核对唯一 main article、公开 message 与 article 外 heading 的归属，并逐 token
 * 校验 aria-labelledby 指向的唯一原生 ID；只允许纯文字与普通 span，不借姓名、样式或副本推断；
 * 为同一 Facebook 适配的 metadata 模块共享只读节点工具及精确 URL/四边界装饰工厂。
 * 模块边界：仅装饰内置站点 adapter 的四个 metadata 边界，不写 DOM、不联网、不扩展 JSON 字段，
 * 用户同 ID 规则替换或停用时由既有 composition 撤销能力，不改变正文候选或通用硬保护。
 */
import {getActiveDomReadCache, type SynchronousDomReadCache} from '../translation/dom';
import type {AdapterContext, TranslationSiteAdapter} from '../translation/types';

const dialogSelector = '[role="dialog"][aria-modal="true"]';
const articleSelector = '[role="article"]';
const headingSelector = 'h2[dir="auto"]';
const messageSelector = '[data-ad-preview="message"][data-ad-comet-preview="message"]';
const ownedSelector = '[data-fr-translation-owned="true"]';
export const facebookControlSemanticAttributes = ['role', 'tabindex', 'contenteditable', 'href', 'aria-label', 'aria-labelledby'];
const interactiveAttributes = facebookControlSemanticAttributes.slice(0, 4);
const observedAttributes = ['id', 'dir', 'role', 'aria-modal', 'aria-labelledby', 'aria-posinset',
    'data-ad-preview', 'data-ad-comet-preview', 'data-fr-translation-owned', ...interactiveAttributes];

const contextReadCache = new WeakMap<SynchronousDomReadCache, WeakMap<Element, FacebookPublicPostContext | null>>();
const dialogLabelReadCache = new WeakMap<SynchronousDomReadCache, WeakMap<Element, boolean>>();

/** 在当前同步 DOM 读取缓存周期内按元素缓存判定结果，无缓存时直接执行。 */
function readSyncCache<T>(
    store: WeakMap<SynchronousDomReadCache, WeakMap<Element, T>>,
    element: Element,
    compute: () => T,
): T {
    // 步骤 1：未启用同步读取缓存时直接计算并返回。
    const active = getActiveDomReadCache();
    if (!active) return compute();
    // 步骤 2：在二级 WeakMap 中命中缓存或回填新值。
    let entries = store.get(active);
    if (!entries) {
        entries = new WeakMap();
        store.set(active, entries);
    }
    const cached = entries.get(element);
    if (cached !== undefined) return cached;
    const value = compute();
    entries.set(element, value);
    return value;
}

function isOwned(element: Element): boolean {
    return element.closest(ownedSelector) !== null;
}

function nativeElements(root: Element, selector: string): Element[] {
    return [...root.querySelectorAll(selector)].filter(element => !isOwned(element));
}

/** 递归提取剔除自有译文子树后的原生文本内容。 */
function nativeText(node: Node, checkAncestors = true): string {
    // 步骤 1：文本节点直接返回原文，非元素节点返回空串。
    if (node.nodeType === 3) return node.textContent!;
    if (node.nodeType !== 1) return '';
    // 步骤 2：跳过自有译文节点并递归拼接原生子节点文本。
    const element = node as Element;
    if (checkAncestors ? isOwned(element) : element.getAttribute('data-fr-translation-owned') === 'true') return '';
    let result = '';
    for (let child = element.firstChild; child; child = child.nextSibling) {
        result += nativeText(child, false);
    }
    return result;
}

function isOwnedSelf(element: Element): boolean {
    return element.getAttribute('data-fr-translation-owned') === 'true';
}

/** 深度遍历时跳过当前子树后寻找根节点范围内的下一个兄弟或祖先后续元素。 */
function nextElementAfter(node: Element, root: Element): Element | null {
    let current: Element | null = node;
    while (current && current !== root && !current.nextElementSibling) current = current.parentElement;
    return current && current !== root ? current.nextElementSibling : null;
}

/** 有界遍历原生后代元素，遇到自有译文子树直接跳过，避免 querySelectorAll('*') 与逐节点 closest。 */
export function facebookEveryNativeElement(
    root: Element,
    predicate: (element: Element) => boolean,
    includeRoot = true,
    maxNodes = 256,
): boolean {
    // 步骤 1：按需先验证根节点本身是否满足谓词。
    if (includeRoot && !predicate(root)) return false;
    // 步骤 2：在节点预算内迭代先序遍历，遇到自有译文标记直接整棵剪枝跳过。
    let node: Element | null = root.firstElementChild;
    let visited = 0;
    while (node) {
        if (++visited > maxNodes) return false;
        if (isOwnedSelf(node)) {
            node = nextElementAfter(node, root);
            continue;
        }
        if (!predicate(node)) return false;
        node = node.firstElementChild ?? nextElementAfter(node, root);
    }
    return true;
}

/** 按 ID 检索全页原生匹配元素，快速排除 dialog 外同 ID 冲突以防伪造引用。 */
function findNativeElementsById(doc: Document, dialog: Element, token: string): Element[] {
    // 步骤 1：优先通过 getElementById 做快路径判定。
    const direct = doc.getElementById(token);
    if (!direct) return [];
    if (!isOwned(direct) && direct.closest(dialogSelector) !== dialog) return [direct];
    // 步骤 2：扫描整份文档收集所有同名原生 ID 元素用于唯一性校验。
    const selector = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? `#${CSS.escape(token)}`
        : `[id="${token.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"]`;
    const matches: Element[] = [];
    // 保留 getElementById 提前返回快路径，但查重仍须覆盖整份文档，避免漏掉 dialog 外后续同 ID 元素。
    for (const candidate of doc.querySelectorAll(selector)) {
        if (candidate.id === token && !isOwned(candidate)) matches.push(candidate);
    }
    return matches;
}

export function facebookNativeChildren(element: Element): Element[] {
    return [...element.children].filter(child => !isOwned(child));
}

export function facebookNativeTextValue(element: Element): string {
    return nativeText(element).replace(/\s+/gu, ' ').trim();
}

/** 仅当元素具有唯一匹配指定标签名的原生子元素时返回该子节点。 */
export function facebookOnlyNativeChild(element: Element, tag: string): Element | null {
    const nodes = facebookNativeChildren(element);
    return nodes.length === 1 && nodes[0]!.localName === tag ? nodes[0]! : null;
}

export {isOwned as isFacebookOwned, nativeElements as facebookNativeElements, readSyncCache as readFacebookSyncCache};

/** heading/span 的普通包装可变化，但不能因文字相同而吞掉链接、控件、换行或引用结构。 */
function isPlainLabel(heading: Element): boolean {
    return facebookEveryNativeElement(
        heading,
        element => (element === heading || element.localName === 'span')
            && !interactiveAttributes.some(attribute => element.hasAttribute(attribute)),
    ) && nativeText(heading).trim().length > 0;
}

export interface FacebookPublicPostContext {
    dialog: Element;
    article: Element;
    message: Element;
    heading: Element;
}

/** 严格校验并提取当前 Facebook 公开帖 modal dialog 的原生上下文四元组。 */
function computeFacebookPublicPostContext(heading: Element): FacebookPublicPostContext | null {
    // 步骤 1：定位唯一原生 modal dialog，以及其下唯一主帖 article、message 与 article 外 heading。
    if (!heading.matches(headingSelector) || isOwned(heading) || heading.closest(articleSelector)) return null;
    const dialog = heading.closest(dialogSelector);
    if (!dialog) return null;
    const dialogs = [...dialog.ownerDocument.querySelectorAll(dialogSelector)].filter(candidate => !isOwned(candidate));
    if (dialogs.length !== 1 || dialogs[0] !== dialog) return null;
    const belongsToDialog = (candidate: Element) => candidate.closest(dialogSelector) === dialog;
    const articles = nativeElements(dialog, '[role="article"][aria-posinset="1"]').filter(belongsToDialog);
    const messages = nativeElements(dialog, messageSelector).filter(belongsToDialog);
    if (articles.length !== 1 || messages.length !== 1
        || messages[0]!.closest(articleSelector) !== articles[0]) return null;
    const headings = nativeElements(dialog, headingSelector).filter(candidate =>
        belongsToDialog(candidate) && !candidate.closest(articleSelector));
    if (headings.length !== 1 || headings[0] !== heading) return null;
    // 步骤 2：逐项核验 aria-labelledby IDREF 在全页原生 DOM 中的唯一性及纯文本标签结构。
    const tokens = (dialog.getAttribute('aria-labelledby') || '').trim().split(/\s+/u).filter(Boolean);
    if (tokens.length === 0 || new Set(tokens).size !== tokens.length) return null;
    const targets: Element[] = [];
    for (const token of tokens) {
        const matches = findNativeElementsById(dialog.ownerDocument, dialog, token);
        if (matches.length !== 1 || !belongsToDialog(matches[0]!)) return null;
        targets.push(matches[0]!);
    }
    const labelTargets = targets.filter(target => target === heading
        || (target.localName === 'span' && heading.contains(target)));
    return labelTargets.length === 1 && isPlainLabel(heading)
        ? {dialog, article: articles[0]!, message: messages[0]!, heading} : null;
}

/** 返回已核实的当前原生关系，供同一帖子内的窄 metadata 组件复用，而非借保护状态推断。 */
export function getFacebookPublicPostContext(heading: Element): FacebookPublicPostContext | null {
    return readSyncCache(contextReadCache, heading, () => computeFacebookPublicPostContext(heading));
}

/** 判断元素是否位于经核实的 Facebook 公开帖 modal dialog 原生标题标签内。 */
export function isFacebookPublicPostDialogLabel(element: Element): boolean {
    return readSyncCache(dialogLabelReadCache, element, () => {
        const heading = element.closest(headingSelector);
        return Boolean(heading && !isOwned(element) && getFacebookPublicPostContext(heading));
    });
}

/** 只服务这些内置 Facebook 语义边界，不给自定义 JSON 增加新的通用判定能力。 */
export function withFacebookPublicPostProtection(
    adapter: TranslationSiteAdapter,
    predicate: (element: Element) => boolean,
    reason: string,
    extraAttributes: readonly string[] = [],
): TranslationSiteAdapter {
    // 步骤 1：绑定 URL 范围与同步缓存谓词，克隆原适配器并合并观察属性集合。
    const predicateCache = new WeakMap<SynchronousDomReadCache, WeakMap<Element, boolean>>();
    const matches = (element: Element, context: AdapterContext) => adapter.matches(context.url)
        && context.url.hostname === 'www.facebook.com' && /^\/[^/]+\/posts\/[^/]+(?:\/[^/]+)*\/?$/u.test(context.url.pathname)
        && readSyncCache(predicateCache, element, () => predicate(element));
    const wrapped = Object.create(Object.getPrototypeOf(adapter), Object.getOwnPropertyDescriptors(adapter)) as TranslationSiteAdapter;
    Object.defineProperty(wrapped, 'observedAttributes', {enumerable: true, get() {
        const attributes = adapter.observedAttributes;
        return attributes === null ? null : [...new Set([...(attributes ?? []), ...observedAttributes,
            ...facebookControlSemanticAttributes, ...extraAttributes])];
    }});
    // 步骤 2：包装四个站点适配器边界回调并返回装饰后的新实例。
    wrapped.decide = (element, context) => matches(element, context)
        ? {kind: 'prune-subtree', reason} : adapter.decide(element, context);
    wrapped.shouldStayOriginal = (element, context) => matches(element, context)
        || adapter.shouldStayOriginal?.(element, context) === true;
    wrapped.shouldOmitFromTranslation = (element, context) => matches(element, context)
        || adapter.shouldOmitFromTranslation?.(element, context) === true;
    wrapped.shouldIgnoreMutation = (element, context) => matches(element, context)
        || adapter.shouldIgnoreMutation?.(element, context) === true;
    return wrapped;
}

export function withFacebookPublicPostDialogLabelProtection(adapter: TranslationSiteAdapter): TranslationSiteAdapter {
    return withFacebookPublicPostProtection(adapter, isFacebookPublicPostDialogLabel, 'facebook-public-post:dialog-label');
}
