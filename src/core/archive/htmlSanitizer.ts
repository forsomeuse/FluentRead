/**
 * @file src/core/archive/htmlSanitizer.ts
 * 文件职责：为双语单文件离线 HTML 归档提供单遍 O(N) 主动 HTML 安全净化器。
 * 主要内容：实现 `stripActiveArchiveHtml` 以及内部标签扫描、闭合配对、`meta http-equiv` 拦截、内联 `on*` 事件剥离与实体解码后的安全 URL 协议白名单校验（阻断 `javascript:`、`vbscript:`、`data:text/html` 与 `data:image/svg+xml`）。
 * 模块边界：位于 `src/core/archive` 纯算法子层，仅执行字符串扫描与 `entities` 实体解码，不访问 DOM、浏览器扩展 API 或网络；注释与未知 `<?`/`<!` 声明按既有契约原样保留。
 */

import {decodeHTML} from 'entities/lib/decode.js';

const DANGEROUS_PAIRED_TAGS = new Set(['script', 'iframe', 'object', 'form', 'applet']);
const DANGEROUS_VOID_TAGS = new Set(['base', 'embed']);
const DANGEROUS_URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href']);
const SAFE_URL_SCHEME_RE = /^(?:https?|mailto|tel|ftp):/iu;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);/iu;
const META_BLOCKED_HTTP_EQUIV_RE = /^(?:refresh|content-security-policy)$/iu;
const EVENT_HANDLER_ATTR_RE = /^on[a-z]+$/iu;

/** 解码实体并剥离控制/空白字符后校验属性值 URL 是否属于安全协议或相对路径。 */
function isSafeArchiveUrl(rawValue: string): boolean {
    // 步骤 1：解码 HTML 实体并去除可绕过正则的 ASCII 控制与空白字符。
    const compact = decodeHTML(rawValue).replace(/[\x00-\x20\x7f]+/gu, '');
    if (!compact || compact.startsWith('#') || compact.startsWith('/') || compact.startsWith('?')
        || compact.startsWith('./') || compact.startsWith('../')) {
        return true;
    }
    // 步骤 2：若冒号出现在首个路径/查询/哈希分隔符之后则视为相对路径，否则严格匹配安全协议白名单。
    const colonIndex = compact.indexOf(':');
    if (colonIndex === -1) return true;
    const slashIndex = compact.indexOf('/');
    const queryIndex = compact.indexOf('?');
    const hashIndex = compact.indexOf('#');
    const delimIndex = Math.min(
        slashIndex === -1 ? Infinity : slashIndex,
        queryIndex === -1 ? Infinity : queryIndex,
        hashIndex === -1 ? Infinity : hashIndex,
    );
    if (colonIndex > delimIndex) return true;
    return SAFE_URL_SCHEME_RE.test(compact) || SAFE_DATA_IMAGE_RE.test(compact);
}

/** 检测 meta http-equiv 是否尝试注入 refresh 重定向或覆盖文档级 CSP 策略。 */
function isBlockedMetaHttpEquiv(rawValue: string): boolean {
    const normalized = decodeHTML(rawValue).replace(/[\x00-\x20\x7f]+/gu, '');
    return META_BLOCKED_HTTP_EQUIV_RE.test(normalized);
}

/** 判断字符码是否为 ASCII 英文字母。 */
function isAsciiLetter(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** 判断字符码是否可出现在 HTML 标签名中（字母、数字、连字符、冒号或下划线）。 */
function isTagNameChar(code: number): boolean {
    return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58 || code === 95;
}

/** 判断字符码是否属于 HTML 属性空白字符。 */
function isHtmlSpace(code: number): boolean {
    return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

/** 判断字符码是否为属性分隔符（HTML 空白或防斜杠绕过的 `/`）。 */
function isAttrSeparator(code: number): boolean {
    return isHtmlSpace(code) || code === 47;
}

/** 从指定偏移扫描起始标签的闭合 `>`，跳过单/双引号包裹的属性值内部的 `>`。 */
function findTagEnd(html: string, from: number): number {
    let quote = 0;
    for (let i = from; i < html.length; i += 1) {
        const code = html.charCodeAt(i);
        if (quote) {
            if (code === quote) quote = 0;
        } else if (code === 34 || code === 39) {
            quote = code;
        } else if (code === 62) {
            return i;
        }
    }
    return -1;
}

/** 定位危险成对标签（如 script/iframe）的真实闭合标签结束位置，避免 `</scriptx>` 伪闭合逃逸。 */
function findDangerousCloseEnd(html: string, lowerHtml: string, tagName: string, from: number): number {
    const needle = `</${tagName}`;
    let searchFrom = from;
    while (searchFrom < html.length) {
        const idx = lowerHtml.indexOf(needle, searchFrom);
        if (idx === -1) return html.length;
        const after = idx + needle.length;
        const nextCode = after < html.length ? html.charCodeAt(after) : 0;
        if (nextCode === 62) return after + 1;
        if (isAttrSeparator(nextCode)) {
            const closeEnd = findTagEnd(html, after);
            return closeEnd === -1 ? html.length : closeEnd + 1;
        }
        searchFrom = after;
    }
    return html.length;
}

/** 清洗起始标签属性列表：剔除内联 `on*` 事件、拦截危险 `meta http-equiv` 并将不安全 URL 降级为 `#`。 */
function sanitizeOpenTag(tagName: string, attrsSource: string, selfClosing: boolean): string {
    // 步骤 1：逐项扫描属性名与可选属性值（支持双引号、单引号及无引号形式）。
    let dropMeta = false;
    const keptAttrs: string[] = [];
    let i = 0;
    const len = attrsSource.length;
    while (i < len) {
        while (i < len && isAttrSeparator(attrsSource.charCodeAt(i))) i += 1;
        if (i >= len) break;
        const nameStart = i;
        while (i < len && !isAttrSeparator(attrsSource.charCodeAt(i)) && attrsSource.charCodeAt(i) !== 61) i += 1;
        const rawName = attrsSource.slice(nameStart, i);
        const lowerName = rawName.toLowerCase();
        while (i < len && isHtmlSpace(attrsSource.charCodeAt(i))) i += 1;
        let rawValue = '';
        let unquotedValue = '';
        if (i < len && attrsSource.charCodeAt(i) === 61) {
            const eqStart = i;
            i += 1;
            while (i < len && isHtmlSpace(attrsSource.charCodeAt(i))) i += 1;
            if (i < len && (attrsSource.charCodeAt(i) === 34 || attrsSource.charCodeAt(i) === 39)) {
                const quote = attrsSource.charCodeAt(i);
                const valStart = i + 1;
                const close = attrsSource.indexOf(String.fromCharCode(quote), valStart);
                if (close === -1) {
                    unquotedValue = attrsSource.slice(valStart);
                    i = len;
                } else {
                    unquotedValue = attrsSource.slice(valStart, close);
                    i = close + 1;
                }
                rawValue = attrsSource.slice(eqStart, i);
            } else {
                const valStart = i;
                while (i < len && !isHtmlSpace(attrsSource.charCodeAt(i))) i += 1;
                unquotedValue = attrsSource.slice(valStart, i);
                rawValue = attrsSource.slice(eqStart, i);
            }
        }
        // 步骤 2：丢弃事件处理器、危险 meta 标签，并将非法 URL 属性改写为安全占位 `#`。
        if (EVENT_HANDLER_ATTR_RE.test(lowerName)) continue;
        if (tagName.toLowerCase() === 'meta' && lowerName === 'http-equiv' && isBlockedMetaHttpEquiv(unquotedValue)) {
            dropMeta = true;
            break;
        }
        if (DANGEROUS_URL_ATTRS.has(lowerName) && !isSafeArchiveUrl(unquotedValue)) {
            keptAttrs.push(` ${rawName}="#"`);
            continue;
        }
        keptAttrs.push(` ${rawName}${rawValue}`);
    }
    if (dropMeta) return '';
    return `<${tagName}${keptAttrs.join('')}${selfClosing ? '/>' : '>'}`;
}

/** 单遍 O(N) 剥离宿主 HTML 中的全部可执行脚本、危险嵌入式标签、刷新/CSP 覆盖头、内联事件处理器与危险伪协议。 */
export function stripActiveArchiveHtml(html: string): string {
    // 步骤 1：按 `<` 锚点单遍推进，原样拷贝普通文本段。
    const out: string[] = [];
    let lowerHtml: string | undefined;
    const len = html.length;
    let i = 0;
    while (i < len) {
        const lt = html.indexOf('<', i);
        if (lt === -1) {
            out.push(html.slice(i));
            break;
        }
        if (lt > i) out.push(html.slice(i, lt));
        const next = lt + 1 < len ? html.charCodeAt(lt + 1) : 0;
        // 步骤 2：剥离 XML 处理指令与 DOCTYPE 声明；对其余 `<` 起始的常规标签执行安全判定。
        if (next === 63) {
            lowerHtml ??= html.toLowerCase();
            if (lowerHtml.startsWith('<?xml', lt)) {
                const end = html.indexOf('?>', lt + 5);
                i = end === -1 ? len : end + 2;
                continue;
            }
        } else if (next === 33) {
            lowerHtml ??= html.toLowerCase();
            if (lowerHtml.startsWith('<!doctype', lt)) {
                const end = html.indexOf('>', lt + 9);
                i = end === -1 ? len : end + 1;
                continue;
            }
        } else if (isAsciiLetter(next)) {
            let nameEnd = lt + 2;
            while (nameEnd < len && isTagNameChar(html.charCodeAt(nameEnd))) nameEnd += 1;
            const rawTag = html.slice(lt + 1, nameEnd);
            const tagName = rawTag.toLowerCase();
            const tagEnd = findTagEnd(html, nameEnd);
            if (tagEnd === -1) {
                if (DANGEROUS_PAIRED_TAGS.has(tagName) || DANGEROUS_VOID_TAGS.has(tagName)) break;
                out.push(html.slice(lt));
                break;
            }
            let innerEnd = tagEnd;
            while (innerEnd > nameEnd && isHtmlSpace(html.charCodeAt(innerEnd - 1))) innerEnd -= 1;
            const selfClosing = innerEnd > nameEnd && html.charCodeAt(innerEnd - 1) === 47;
            if (selfClosing) innerEnd -= 1;
            // 步骤 3：跳过危险空标签与成对标签整段子树，保留标签则执行属性净化后输出。
            if (DANGEROUS_VOID_TAGS.has(tagName)) {
                i = tagEnd + 1;
                continue;
            }
            if (DANGEROUS_PAIRED_TAGS.has(tagName)) {
                if (selfClosing) {
                    i = tagEnd + 1;
                } else {
                    lowerHtml ??= html.toLowerCase();
                    i = findDangerousCloseEnd(html, lowerHtml, tagName, tagEnd + 1);
                }
                continue;
            }
            const attrsSource = html.slice(nameEnd, innerEnd);
            out.push(sanitizeOpenTag(rawTag, attrsSource, selfClosing));
            i = tagEnd + 1;
            continue;
        }
        out.push('<');
        i = lt + 1;
    }
    return out.join('');
}
