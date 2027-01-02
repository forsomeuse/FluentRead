/**
 * @file src/core/site-adaptation/facebookPublicPostReplySummary.ts
 * 文件职责：保护已核实 Facebook 中文公开帖中的原生“作者回复了 / 计数”摘要控件。
 * 主要内容：复验 post dialog 的 IDREF 与唯一 article/message，限定评论 article 的兄弟卡片、
 * 原生四槽 avatar/作者/隐藏分隔符/计数结构，并与当前主作者链接的完整动态文本严格比较。
 * 模块边界：仅纯只读 DOM 与内置 adapter 装饰，不点击、不读取图像 URL、不匹配固定姓名；
 * 未知 locale、额外阅读文字或关系变化均保留通用路径，用户覆盖/停用撤销本能力。
 */
import {
    getFacebookPublicPostContext, withFacebookPublicPostProtection,
    isFacebookOwned as isOwned, facebookNativeElements as nativeElements,
    facebookNativeChildren as children, facebookNativeTextValue as text,
    facebookOnlyNativeChild as onlyChild, facebookControlSemanticAttributes as blockedAttributes,
    facebookEveryNativeElement as everyNativeElement,
    readFacebookSyncCache,
} from './facebookPublicPostDialogLabel';
import type {SynchronousDomReadCache} from '../translation/dom';
import type {TranslationSiteAdapter} from '../translation/types';

const bodySelector = '[data-ad-preview="message"], span[dir="auto"][lang]';
const replyCardReadCache = new WeakMap<SynchronousDomReadCache, WeakMap<Element, boolean>>();
const replySummaryReadCache = new WeakMap<SynchronousDomReadCache, WeakMap<Element, boolean>>();

/** 校验无交互语义且不含非空直接文本节点的原生包装容器。 */
function wrapper(element: Element, tag = 'div'): boolean {
    return element.localName === tag && !blockedAttributes.some(attribute => element.hasAttribute(attribute))
        && ![...element.childNodes].some(node => node.nodeType === 3 && node.textContent!.trim().length > 0);
}

/** 校验只含普通 span 文本节点（分隔符允许 aria-hidden）的回复摘要文字槽位。 */
function textSlot(element: Element, separator = false): boolean {
    return everyNativeElement(element, node =>
        (node === element || node.localName === 'span')
        && !blockedAttributes.some(attribute => node.hasAttribute(attribute))
        && (separator || !node.hasAttribute('aria-hidden')));
}

/** 校验回复摘要左侧纯装饰性 SVG 头像槽位（唯一 mask 与 image，无可读文本）。 */
function avatarSlot(element: Element): boolean {
    // 步骤 1：核验外层双层纯 div 包装与隐藏 SVG 角色语义。
    const container = onlyChild(element, 'div');
    if (!container || !wrapper(element) || !wrapper(container)) return false;
    const svg = onlyChild(container, 'svg');
    if (!svg || svg.getAttribute('aria-hidden') !== 'true' || svg.getAttribute('role') !== 'none') return false;
    if (text(svg) !== '') return false;
    // 步骤 2：确认 SVG 内仅含允许的矢量标签且恰好各有一个 mask 与 image。
    let maskCount = 0;
    let imageCount = 0;
    const valid = everyNativeElement(svg, node => {
        const tag = node.localName;
        if (tag === 'mask') maskCount += 1;
        else if (tag === 'image') imageCount += 1;
        else if (tag !== 'circle' && tag !== 'g') return false;
        return true;
    }, false);
    return valid && maskCount === 1 && imageCount === 1;
}

/** 判定回复按钮是否位于评论 article 兄弟分支内的原生回复卡片外壳中。 */
function computeFacebookPublicPostReplyCard(button: Element): boolean {
    // 步骤 1：逐层回溯 leaf/branch/replies/card 四层纯包装 div。
    const leaf = button.parentElement!;
    const branch = leaf.parentElement!;
    const replies = branch.parentElement;
    const card = replies?.parentElement;
    if (!replies || !card) return false;
    if (![leaf, branch, replies, card].every(node => wrapper(node))) return false;
    // 步骤 2：确认卡片首子项为带正文 span 的评论 article，次子项仅包裹当前按钮分支。
    const cardParts = children(card), leafParts = children(leaf);
    if (cardParts.length !== 2 || cardParts[1] !== replies
        || !cardParts[0]!.matches('[role="article"][aria-label][tabindex="-1"]')
        || nativeElements(cardParts[0]!, 'span[dir="auto"][lang]').length !== 1
        || onlyChild(replies, 'div') !== branch || onlyChild(branch, 'div') !== leaf
        || leafParts.length !== 2 || leafParts[1] !== button || !wrapper(leafParts[0]!)
        || children(leafParts[0]!).length !== 0) return false;
    return true;
}

/** 调用方先核对主帖上下文；原生回复控件是评论 article 外的同卡片第二子树。 */
export function hasFacebookPublicPostReplyCard(button: Element): boolean {
    return readFacebookSyncCache(replyCardReadCache, button, () => computeFacebookPublicPostReplyCard(button));
}

/** 校验元素是否位于已核实的 Facebook “作者回复了 · N条回复”摘要按钮内。 */
function computeFacebookPublicPostReplySummary(element: Element): boolean {
    // 步骤 1：验证按钮外壳、主帖上下文及评论卡片兄弟归属关系。
    const button = element.closest('div[role="button"][tabindex="0"]');
    if (!button || isOwned(element) || button.closest(bodySelector) || nativeElements(button, bodySelector).length > 0
        || ['contenteditable', 'href', 'aria-label', 'aria-labelledby'].some(attribute => button.hasAttribute(attribute))) return false;
    const dialog = button.closest('[role="dialog"][aria-modal="true"]');
    if (!dialog) return false;
    const heading = nativeElements(dialog, 'h2[dir="auto"]').find(node => !node.closest('[role="article"]'));
    const context = heading && getFacebookPublicPostContext(heading);
    if (!context || button.closest('[role="article"]') !== context.article || !hasFacebookPublicPostReplyCard(button)) return false;

    // 步骤 2：校验四槽（头像 / 作者 / 隐藏分隔点 / 回复计数）内部原生结构与文案格式。
    if ([...button.childNodes].some(node => node.nodeType === 3 && node.textContent!.trim().length > 0)) return false;
    const outer = onlyChild(button, 'span');
    const inner = outer && onlyChild(outer, 'span');
    const row = inner && onlyChild(inner, 'div');
    if (!outer || !inner || !row || !wrapper(outer, 'span') || !wrapper(inner, 'span')
        || inner.getAttribute('dir') !== 'auto' || !wrapper(row)) return false;
    const slots = children(row);
    if (slots.length !== 4 || slots.some(slot => slot.localName !== 'div')) return false;
    const [avatar, author, separator, count] = slots as [Element, Element, Element, Element];
    if (!avatarSlot(avatar) || !textSlot(author) || !textSlot(separator, true) || !textSlot(count)) return false;
    const hidden = nativeElements(separator, '[aria-hidden]');
    if (hidden.length !== 1 || hidden[0]!.localName !== 'span' || hidden[0]!.getAttribute('aria-hidden') !== 'true'
        || text(hidden[0]!) !== '·' || text(separator) !== '·' || !/^\d+条回复$/u.test(text(count))) return false;

    // 步骤 3：与主帖唯一作者链接的完整动态姓名严格比对。
    const profiles = nativeElements(context.article, '[data-ad-rendering-role="profile_name"]').filter(profile =>
        profile.closest('[role="article"]') === context.article && !profile.closest(bodySelector));
    if (profiles.length !== 1) return false;
    const links = nativeElements(profiles[0]!, 'h3 a[role="link"]');
    if (links.length !== 1 || !everyNativeElement(links[0]!, node =>
        ['b', 'span'].includes(node.localName) && !blockedAttributes.some(attribute => node.hasAttribute(attribute)), false)) return false;
    const name = text(links[0]!);
    return name.length > 0 && text(author) === `${name}回复了`;
}

export function isFacebookPublicPostReplySummary(element: Element): boolean {
    return readFacebookSyncCache(replySummaryReadCache, element, () => computeFacebookPublicPostReplySummary(element));
}

/** 为内置 Facebook 适配器叠加“作者回复了 · N条回复”摘要保护。 */
export function withFacebookPublicPostReplySummaryProtection(adapter: TranslationSiteAdapter): TranslationSiteAdapter {
    return withFacebookPublicPostProtection(adapter, isFacebookPublicPostReplySummary,
        'facebook-public-post:reply-summary', ['lang', 'aria-hidden', 'data-ad-rendering-role']);
}
