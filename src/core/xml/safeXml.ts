/**
 * @file src/core/xml/safeXml.ts
 * 文件职责：提供零第三方依赖的纯 TypeScript 防 XXE 安全 XML 对外入口，为 TBX 术语库等标准 XML 格式提供可信 DOM 契约、序列化与查询工具。
 * 主要内容：重导出 safeXmlParser.ts 中的节点类型、错误类与默认配额常量，提供执行字节上限校验的 parseSafeXml 入口，以及对称的 XML 文本/属性转义、树序列化和命名空间无关的元素查询函数。
 * 模块边界：位于 src/core/xml 纯领域层，仅单向依赖同目录 safeXmlParser.ts，不依赖浏览器 DOMParser、Node API、文件系统或任何上层业务模块。
 */

import {
    SAFE_XML_DEFAULTS,
    SafeXmlError,
    SafeXmlParser,
    type SafeXmlElement,
    type SafeXmlErrorCode,
    type SafeXmlNode,
    type SafeXmlParseOptions,
    type SafeXmlSerializeOptions,
    type SafeXmlText,
} from './safeXmlParser';

export {
    SAFE_XML_DEFAULTS,
    SafeXmlError,
    type SafeXmlElement,
    type SafeXmlErrorCode,
    type SafeXmlNode,
    type SafeXmlParseOptions,
    type SafeXmlSerializeOptions,
    type SafeXmlText,
};

const UTF8_ENCODER = new TextEncoder();

/** 安全解析 XML 字符串，拒绝 XXE 与超限载荷并返回不可变元素树。 */
export function parseSafeXml(xml: string, options: SafeXmlParseOptions = {}): SafeXmlElement {
    // 步骤 1：解析默认预算配额并剥离前导 UTF-8 BOM。
    const maxBytes = options.maxBytes ?? SAFE_XML_DEFAULTS.maxBytes;
    const maxDepth = options.maxDepth ?? SAFE_XML_DEFAULTS.maxDepth;
    const maxNodes = options.maxNodes ?? SAFE_XML_DEFAULTS.maxNodes;
    const content = xml.replace(/^\uFEFF/u, '');

    // 步骤 2：校验 UTF-8 字节上限（单 UTF-16 码元最多对应 3 字节，先行快路径判断）。
    if (content.length > maxBytes
        || (content.length * 3 > maxBytes && UTF8_ENCODER.encode(content).length > maxBytes)) {
        throw new SafeXmlError('size-limit', `XML 文档大小超过上限 ${maxBytes} 字节。`, 0);
    }

    // 步骤 3：调用递归下降安全解析器生成元素树。
    return new SafeXmlParser(content, maxDepth, maxNodes).parseDocument();
}

/** 转义 XML 文本节点内容。 */
export function escapeXmlText(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
}

/** 转义 XML 双引号属性值。 */
export function escapeXmlAttribute(value: string): string {
    return escapeXmlText(value)
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&apos;');
}

/** 递归将单个元素节点及其属性和子节点序列化为 XML 字符串。 */
function serializeElementNode(element: SafeXmlElement, indent: string, depth: number): string {
    // 步骤 1：计算当前缩进并转义元素属性列表。
    const pad = indent ? indent.repeat(depth) : '';
    const attrs = Object.entries(element.attributes)
        .map(([key, value]) => ` ${key}="${escapeXmlAttribute(value)}"`)
        .join('');

    // 步骤 2：空元素输出自闭合形式，纯文本元素输出紧凑单行。
    if (element.children.length === 0) {
        return `${pad}<${element.name}${attrs}/>`;
    }
    const hasOnlyText = element.children.every((child): child is SafeXmlText => child.kind === 'text');
    if (hasOnlyText) {
        const text = element.children.map((child) => escapeXmlText(child.value)).join('');
        return `${pad}<${element.name}${attrs}>${text}</${element.name}>`;
    }

    // 步骤 3：混合或嵌套子元素逐项递归序列化并按缩进换行。
    const newline = indent ? '\n' : '';
    const inner = element.children
        .map((child) => child.kind === 'text'
            ? `${indent ? indent.repeat(depth + 1) : ''}${escapeXmlText(child.value)}`
            : serializeElementNode(child, indent, depth + 1))
        .join(newline);
    return `${pad}<${element.name}${attrs}>${newline}${inner}${newline}${pad}</${element.name}>`;
}

/** 将安全 XML 元素树序列化为 UTF-8 XML 字符串。 */
export function serializeSafeXml(root: SafeXmlElement, options: SafeXmlSerializeOptions = {}): string {
    const declaration = options.declaration !== false ? '<?xml version="1.0" encoding="UTF-8"?>\n' : '';
    const indent = options.indent ?? '  ';
    return `${declaration}${serializeElementNode(root, indent, 0)}`;
}

/** 提取元素名的本地部分（去掉命名空间前缀并保持原大小写）。 */
export function xmlLocalName(name: string): string {
    const colon = name.indexOf(':');
    return colon >= 0 ? name.slice(colon + 1) : name;
}

/** 返回直接子元素列表，可选按本地名过滤。 */
export function xmlChildElements(element: SafeXmlElement, localName?: string): SafeXmlElement[] {
    const result: SafeXmlElement[] = [];
    for (const child of element.children) {
        if (child.kind !== 'element') continue;
        if (!localName || xmlLocalName(child.name) === localName) result.push(child);
    }
    return result;
}

/** 递归提取元素内全部文本内容。 */
export function xmlTextContent(element: SafeXmlElement): string {
    let out = '';
    for (const child of element.children) {
        out += child.kind === 'text' ? child.value : xmlTextContent(child);
    }
    return out;
}

/** 按精确名或本地名读取元素属性。 */
export function xmlAttr(element: SafeXmlElement, name: string): string | undefined {
    if (Object.hasOwn(element.attributes, name)) return element.attributes[name];
    for (const [key, value] of Object.entries(element.attributes)) {
        if (xmlLocalName(key) === name) return value;
    }
    return undefined;
}
