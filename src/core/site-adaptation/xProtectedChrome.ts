/**
 * @file src/core/site-adaptation/xProtectedChrome.ts
 * 文件职责：在正文与全节点范围下统一保护 X / Twitter 的作者用户名、@handle、行内 @ 提及、状态时间戳/浏览量元数据以及右侧栏非简介挂件，防止误译昵称、侧栏组件或破坏页面布局。
 * 主要内容：提供有界只读 DOM 核验函数 classifyXProtectedChromeElement 与适配器装饰器 withXProtectedChrome；兼容新版 x-web（含 <div dir="auto"> 作者名、无 .x-link 链接与「浏览」标签）与经典 DOM，在站内个人主页链接与紧凑头部/侧栏内同句柄 @handle 或头像 alt 成对出现时保护作者显示名，保护精确 @handle 链接（正文内仅保原文不切碎句子、正文外整树裁剪）、状态时间/浏览量链接及右侧栏非用户简介挂件（直播、趋势、登录引导、页脚等）；绝不覆盖正文 [dir="auto"].whitespace-pre-wrap/tweetText/UserDescription/blockquote，也不触碰外链或无配对样式。
 * 模块边界：纯 core 站点适配保护模块，不修改宿主 DOM、不读取全局配置或网络；用户禁用或同名覆盖 x-protected-chrome 时自动撤销该内置能力。
 */

import {getActiveDomReadCache, type SynchronousDomReadCache} from '../translation/dom';
import type {AdapterContext, TranslationSiteAdapter} from '../translation/types';

export type XProtectedChromeKind = 'author' | 'mention' | 'metadata' | 'sidebar';

const OWNED_SELECTOR = '[data-fr-translation-owned="true"]';
const PROSE_ANCESTOR_SELECTOR = '[dir="auto"], [data-testid="tweetText"], [data-testid="UserDescription"], blockquote';
const EXPLICIT_BODY_PROSE_SELECTOR = '[data-testid="tweetText"], [data-testid="UserDescription"], blockquote, [dir="auto"].whitespace-pre-wrap';
const SIDEBAR_CONTAINER_SELECTOR = 'aside, [data-testid="sidebarColumn"]';
const SIDEBAR_BIO_SELECTOR = '[data-testid="UserDescription"], aside section div.items-center.justify-between + div.line-clamp-4:not([role]), aside section div.items-center.justify-between + div[dir="auto"].line-clamp-3:not([role])';
const PROFILE_HREF_PATTERN = /^\/([A-Za-z0-9_]{1,32})\/?(?:[?#].*)?$/u;
const PURE_HANDLE_TEXT_PATTERN = /^@[A-Za-z0-9_]{1,32}$/u;
const STATUS_HREF_PATTERN = /^\/[A-Za-z0-9_]{1,32}\/status\/\d+(?:\/(?:analytics|likes|retweets|quotes|hidden))?\/?(?:[?#].*)?$/u;
const CONTAINER_STOP_TAGS = new Set(['article', 'section', 'li', 'main', 'aside', 'header', 'nav', 'body', 'html']);
const RESERVED_X_ROUTES = new Set([
    'home', 'explore', 'notifications', 'messages', 'chat', 'calls', 'i', 'search', 'settings', 'compose',
    'hashtag', 'tos', 'privacy', 'jobs', 'lists', 'bookmarks', 'communities', 'premium',
    'grok', 'studio', 'analytics', 'verified', 'login', 'logout', 'signup', 'intent', 'share', 'download', 'about', 'help',
]);
const STATUS_VIEW_LABEL_PATTERN = /(?:浏览(?:量|次数)?|瀏覽(?:量|次數)?|views?|件の表示|조회수|vues|aufrufe|visualizaciones|visualizações|просмотры)/iu;
const STATUS_TIMESTAMP_PATTERN = /^(?:(?:\d{1,2}:\d{2}(?:\s*[AP]M)?(?:\s*[·•]\s*)?)?(?:\d{4}[-年/.]\d{1,2}[-月/.]\d{1,2}日?|\d{1,2}月\d{1,2}日|[A-Z][a-z]{2}\s+\d{1,2}(?:,\s*\d{4})?)|\d+\s*(?:秒|分钟|分鐘|小时|小時|天|周|週|个月|個月|年|[smhdwy]|min|hr|sec)s?)$/iu;

const MAX_TEXT_NODES = 64;
const MAX_PAIR_ANCESTORS = 4;
const MAX_SCAN_NODES = 96;
const chromeKindReadCache = new WeakMap<SynchronousDomReadCache, WeakMap<Element, XProtectedChromeKind | null>>();

/** 沿有界子树跳过当前节点并步进到下一个待扫描节点。 */
function nextNodeAfter(node: Node, root: Element): Node | null {
    let current: Node = node;
    while (current !== root && !current.nextSibling) {
        current = current.parentNode!;
    }
    return current !== root ? current.nextSibling : null;
}

/** 有界读取元素原生文本，跳过扩展自有译文节点。 */
function readNativeText(root: Element, maxNodes = MAX_TEXT_NODES): string {
    // 步骤 1：从首子节点启动受节点上限约束的迭代深度优先遍历。
    let text = '';
    let node: Node | null = root.firstChild;
    let visited = 0;
    while (node && node !== root) {
        if (++visited > maxNodes) break;
        // 步骤 2：剪枝跳过扩展自有译文子树，累加原生文本后归一化空白。
        if (node.nodeType === 1 && (node as Element).matches(OWNED_SELECTOR)) {
            node = nextNodeAfter(node, root);
            continue;
        }
        if (node.nodeType === 3) text += node.textContent!;
        if (node.nodeType === 1 && node.firstChild) {
            node = node.firstChild;
            continue;
        }
        node = nextNodeAfter(node, root);
    }
    return text.replace(/\s+/gu, ' ').trim();
}

function compactLower(value: string): string {
    return value.replace(/\s+/gu, '').toLowerCase();
}

/** 从站内相对主页路径提取小写句柄名，排除保留系统路由。 */
function extractProfileHandle(href: string): string | null {
    const match = PROFILE_HREF_PATTERN.exec(href);
    if (!match) return null;
    const handle = match[1]!.toLowerCase();
    return RESERVED_X_ROUTES.has(handle) ? null : handle;
}

/** 仅检查严格祖先是否位于正文容器内，允许新版 X 作者名自身的 <div dir="auto"> 正常参与身份识别。 */
function hasProseAncestor(element: Element): boolean {
    return Boolean(element.parentElement?.closest(PROSE_ANCESTOR_SELECTOR));
}

/** 在有界容器内查找与当前主页链接同句柄的 @handle 文本或头像 alt 佐证，跳过当前链接与正文子树。 */
function containerHasPairedHandle(container: Element, anchor: Element, expectedHandle: string): boolean {
    // 步骤 1：初始化目标 `@handle` 并启动受节点上限约束的迭代遍历。
    const target = `@${expectedHandle}`;
    let node: Node | null = container.firstChild;
    let visited = 0;
    while (node && node !== container) {
        if (++visited > MAX_SCAN_NODES) return false;
        // 步骤 2：跳过自身链接、自有译文与显式正文子树，核验头像 alt、兄弟链接或叶文本句柄。
        if (node === anchor
            || (node.nodeType === 1
                && ((node as Element).matches(OWNED_SELECTOR) || (node as Element).matches(EXPLICIT_BODY_PROSE_SELECTOR)))) {
            node = nextNodeAfter(node, container);
            continue;
        }
        if (node.nodeType === 1) {
            const el = node as Element;
            if (el.localName === 'img') {
                const alt = el.getAttribute('alt');
                if (alt && compactLower(alt) === target && el.closest('.x-avatar, [data-testid^="UserAvatar-Container-"], [data-post-avatar="true"]')) {
                    return true;
                }
            } else if (el.localName === 'a') {
                const siblingHref = el.getAttribute('href')?.trim() ?? '';
                if (extractProfileHandle(siblingHref) === expectedHandle && compactLower(readNativeText(el, 16)) === target) {
                    return true;
                }
            } else if (el.childElementCount === 0 && compactLower(readNativeText(el, 8)) === target) {
                return true;
            }
            if (el.firstChild) {
                node = el.firstChild;
                continue;
            }
        }
        node = nextNodeAfter(node, container);
    }
    return false;
}

/** 检查主页链接自身子元素或至多 4 层紧凑祖先内是否存在同句柄 `@handle` 佐证。 */
function hasPairedHandleProof(anchor: Element, handle: string): boolean {
    // 步骤 1：先检查同一链接内是否并排包含显示名与 @handle 子元素。
    const target = `@${handle}`;
    // 侧栏「相关用户」中同一 <a> 内同时包含显示名与 @handle 子元素。
    if (anchor.childElementCount >= 2) {
        for (const child of Array.from(anchor.children)) {
            if (child.matches(OWNED_SELECTOR)) continue;
            if (compactLower(readNativeText(child, 16)) === target) return true;
        }
    }
    // 步骤 2：逐层上溯至容器边界，查找配对的 @handle 或头像 alt。
    let container = anchor.parentElement;
    for (let depth = 0; container && depth < MAX_PAIR_ANCESTORS; depth += 1) {
        if (CONTAINER_STOP_TAGS.has(container.localName) || container.getAttribute('role') === 'dialog') break;
        if (containerHasPairedHandle(container, anchor, handle)) return true;
        container = container.parentElement;
    }
    return false;
}

/** 核验个人主页头部等无 <a> 包裹的显示名节点：非正文块、自身短文本且相邻兄弟为纯 @handle。 */
function isUnlinkedProfileName(element: Element): boolean {
    // 步骤 1：排除非标题/容器标签、正文节点与超长或纯句柄文本。
    if (!['h1', 'h2', 'div', 'span'].includes(element.localName)) return false;
    if (element.matches(EXPLICIT_BODY_PROSE_SELECTOR)) return false;
    const text = readNativeText(element, 16);
    if (!text || text.length > 50 || PURE_HANDLE_TEXT_PATTERN.test(compactLower(text))) return false;
    // 步骤 2：在两层内检查紧邻后续兄弟节点是否为纯 `@handle`。
    let current: Element | null = element;
    for (let depth = 0; current && depth < 2; depth += 1) {
        const sibling = current.nextElementSibling;
        if (sibling && !sibling.matches(OWNED_SELECTOR) && !sibling.matches(EXPLICIT_BODY_PROSE_SELECTOR)
            && PURE_HANDLE_TEXT_PATTERN.test(compactLower(readNativeText(sibling, 16)))) {
            return true;
        }
        current = current.parentElement;
        if (current && (CONTAINER_STOP_TAGS.has(current.localName) || current.getAttribute('role') === 'dialog')) break;
    }
    return false;
}

/** 保护 X 右侧栏非用户简介的所有挂件与界面（直播、趋势、标题、关注按钮、登录卡片、页脚与底部未登录提示），仅放行已识别的用户简介及其必要祖先容器。 */
function classifyXSidebarElement(element: Element): 'sidebar' | null {
    const sidebar = element.closest(SIDEBAR_CONTAINER_SELECTOR);
    if (!sidebar || sidebar.closest('article, [data-testid="twitterArticleReadView"]')) return null;
    if (sidebar.matches('main > aside')) return 'sidebar';
    if (element.closest(SIDEBAR_BIO_SELECTOR) || element.querySelector(SIDEBAR_BIO_SELECTOR)) return null;
    return 'sidebar';
}

/** 计算单个元素在 X 页面中的受保护界面类别（author/mention/metadata/sidebar）。 */
function computeXProtectedChromeElement(element: Element): XProtectedChromeKind | null {
    // 步骤 1：跳过扩展自有译文节点，若位于链接内优先识别 @mention、作者显示名与状态元数据。
    if (element.closest(OWNED_SELECTOR)) return null;
    const anchor = element.closest('a[href]');
    if (anchor) {
        const href = anchor.getAttribute('href')!.trim();
        const anchorInsideProse = hasProseAncestor(anchor);
        const handle = extractProfileHandle(href);
        if (handle) {
            const text = readNativeText(anchor);
            if (compactLower(text) === `@${handle}`) return 'mention';
            if (!anchorInsideProse && text.length > 0 && text.length <= 64
                && !anchor.querySelector(EXPLICIT_BODY_PROSE_SELECTOR) && hasPairedHandleProof(anchor, handle)) {
                return 'author';
            }
            return classifyXSidebarElement(element);
        }
        if (!anchorInsideProse && STATUS_HREF_PATTERN.test(href)) {
            if (/\/(?:analytics|likes|retweets|quotes|hidden)\/?(?:[?#].*)?$/u.test(href)) return 'metadata';
            if (anchor.closest('.x-middot-group') || anchor.hasAttribute('data-base-ui-tooltip-trigger')) {
                const text = readNativeText(anchor, 32);
                if (text.length > 0 && text.length <= 48
                    && (STATUS_VIEW_LABEL_PATTERN.test(text) || STATUS_TIMESTAMP_PATTERN.test(text))) {
                    return 'metadata';
                }
            }
        }
        return classifyXSidebarElement(element);
    }

    // 步骤 2：无链接节点依次检查无链接主页显示名与右侧栏非简介挂件。
    if (!hasProseAncestor(element) && isUnlinkedProfileName(element)) return 'author';
    return classifyXSidebarElement(element);
}

/** 分类 X 页面上的作者名、@handle、状态元数据链接与右侧栏非简介挂件；普通正文或无配对链接返回 null。 */
export function classifyXProtectedChromeElement(element: Element): XProtectedChromeKind | null {
    // 步骤 1：无活动同步读取缓存时直接计算。
    const active = getActiveDomReadCache();
    if (!active) return computeXProtectedChromeElement(element);
    // 步骤 2：在当前批次 WeakMap 缓存中命中或回填分类结果。
    let entries = chromeKindReadCache.get(active);
    if (!entries) {
        entries = new WeakMap();
        chromeKindReadCache.set(active, entries);
    }
    const cached = entries.get(element);
    if (cached !== undefined) return cached;
    const result = computeXProtectedChromeElement(element);
    entries.set(element, result);
    return result;
}

/** 为 X 通用保护规则附加语义级作者/句柄/元数据/侧栏保护；正文内 @mention 仅保留原文而不拆碎句子。 */
export function withXProtectedChrome(adapter: TranslationSiteAdapter): TranslationSiteAdapter {
    // 步骤 1：克隆原适配器描述符并覆写 decide 以按类别执行整树裁剪或仅保原文。
    const wrapped = Object.create(Object.getPrototypeOf(adapter), Object.getOwnPropertyDescriptors(adapter)) as TranslationSiteAdapter;
    wrapped.decide = (element: Element, context: AdapterContext) => {
        if (adapter.matches(context.url)) {
            const kind = classifyXProtectedChromeElement(element);
            if (kind === 'author' || kind === 'metadata' || kind === 'sidebar') {
                return {kind: 'prune-subtree', reason: `x-protected-chrome:${kind}`};
            }
            if (kind === 'mention' && !hasProseAncestor(element)) {
                return {kind: 'prune-subtree', reason: 'x-protected-chrome:mention'};
            }
        }
        return adapter.decide(element, context);
    };
    // 步骤 2：覆写 shouldStayOriginal 确保全部受保护界面节点（含正文内 @mention）保留原文。
    wrapped.shouldStayOriginal = (element: Element, context: AdapterContext) => (
        (adapter.matches(context.url) && classifyXProtectedChromeElement(element) !== null)
        || adapter.shouldStayOriginal?.(element, context) === true
    );
    return wrapped;
}
