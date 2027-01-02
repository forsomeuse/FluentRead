/**
 * @file src/core/xml/safeXmlParser.ts
 * 文件职责：提供防 XXE 安全 XML 核心类型、错误定义、默认配额与递归下降解析器，保证模块依赖严格单向无环。
 * 主要内容：导出 SafeXmlError、SafeXmlNode 等基础契约与 SAFE_XML_DEFAULTS 配额常量，并实现 XML 名称/空白/合法 Unicode 码点判定、预定义实体与十/十六进制数字字符引用解码、DOCTYPE/ENTITY 阻断、嵌套深度与节点数上限校验，以及拆解为属性表读取与子节点读取两阶段的 SafeXmlParser。
 * 模块边界：位于 src/core/xml 叶子层，零项目内部依赖，不依赖浏览器 DOMParser、Node API 或任何上层业务模块。
 */

export type SafeXmlErrorCode =
    | 'size-limit'
    | 'depth-limit'
    | 'node-limit'
    | 'xxe-disallowed'
    | 'syntax'
    | 'unclosed-tag'
    | 'tag-mismatch'
    | 'duplicate-attribute'
    | 'unknown-entity'
    | 'invalid-entity'
    | 'empty-document'
    | 'multiple-roots';

/** 安全 XML 解析异常，携带稳定错误码与源码偏移。 */
export class SafeXmlError extends Error {
    readonly code: SafeXmlErrorCode;
    readonly offset: number;

    /** 构造包含错误码与偏移位置的安全 XML 错误实例。 */
    constructor(code: SafeXmlErrorCode, message: string, offset = 0) {
        super(message);
        this.name = 'SafeXmlError';
        this.code = code;
        this.offset = offset;
    }
}

export interface SafeXmlText {
    readonly kind: 'text';
    readonly value: string;
}

export interface SafeXmlElement {
    readonly kind: 'element';
    readonly name: string;
    readonly attributes: Readonly<Record<string, string>>;
    readonly children: readonly SafeXmlNode[];
}

export type SafeXmlNode = SafeXmlElement | SafeXmlText;

export interface SafeXmlParseOptions {
    readonly maxBytes?: number;
    readonly maxDepth?: number;
    readonly maxNodes?: number;
}

export interface SafeXmlSerializeOptions {
    readonly declaration?: boolean;
    readonly indent?: string;
}

export const SAFE_XML_DEFAULTS = {
    maxBytes: 2 * 1024 * 1024,
    maxDepth: 64,
    maxNodes: 50_000,
} as const;

const PREDEFINED_ENTITIES: Readonly<Record<string, string>> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
};

/** 判断字符码点是否可作为 XML 名称首字符（ASCII 字母、下划线或冒号）。 */
function isNameStartCode(code: number): boolean {
    return (code >= 65 && code <= 90)
        || (code >= 97 && code <= 122)
        || code === 95
        || code === 58;
}

/** 判断字符码点是否可作为 XML 名称后续字符（含数字、点号与连字符）。 */
function isNameCharCode(code: number): boolean {
    return isNameStartCode(code)
        || (code >= 48 && code <= 57)
        || code === 46
        || code === 45;
}

function isWhitespace(char: string | undefined): boolean {
    return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

/** 校验字符码点是否属于 XML 1.0 合法字符范围（自动排除代理项与控制字符）。 */
function isValidXmlCodePoint(code: number): boolean {
    return code === 0x09
        || code === 0x0A
        || code === 0x0D
        || (code >= 0x20 && code <= 0xD7FF)
        || (code >= 0xE000 && code <= 0xFFFD)
        || (code >= 0x10000 && code <= 0x10FFFF);
}

/** 解码 XML 文本或属性值中的预定义实体与数字字符引用，拒绝未知或非法实体。 */
function decodeXmlEntities(raw: string, baseOffset: number): string {
    if (!raw.includes('&')) return raw;
    let out = '';
    let index = 0;
    while (index < raw.length) {
        // 步骤 1：定位下一个实体起始符并追加之前的原文片段。
        const amp = raw.indexOf('&', index);
        if (amp === -1) {
            out += raw.slice(index);
            break;
        }
        out += raw.slice(index, amp);

        // 步骤 2：定位实体结束分号并校验实体名称非悬空。
        const semi = raw.indexOf(';', amp + 1);
        if (semi === -1) {
            throw new SafeXmlError('invalid-entity', '未闭合的 XML 实体引用。', baseOffset + amp);
        }

        // 步骤 3：分别解码数字字符引用与五种预定义实体，拦截其余自定义实体。
        const token = raw.slice(amp + 1, semi);
        if (token.startsWith('#')) {
            const isHex = token[1] === 'x' || token[1] === 'X';
            const digits = isHex ? token.slice(2) : token.slice(1);
            const pattern = isHex ? /^[0-9a-fA-F]+$/u : /^[0-9]+$/u;
            if (!pattern.test(digits)) {
                throw new SafeXmlError('invalid-entity', `无效的字符引用 &${token};。`, baseOffset + amp);
            }
            const code = Number.parseInt(digits, isHex ? 16 : 10);
            if (!isValidXmlCodePoint(code)) {
                throw new SafeXmlError('invalid-entity', `不支持的 XML 字符码点 &${token};。`, baseOffset + amp);
            }
            out += String.fromCodePoint(code);
        } else if (Object.hasOwn(PREDEFINED_ENTITIES, token)) {
            out += PREDEFINED_ENTITIES[token];
        } else {
            throw new SafeXmlError('unknown-entity', `禁止解析自定义或未知实体 &${token};。`, baseOffset + amp);
        }
        index = semi + 1;
    }
    return out;
}

/** 零依赖防 XXE XML 递归下降解析器，强制执行嵌套深度与节点数预算上限。 */
export class SafeXmlParser {
    private readonly source: string;
    private readonly maxDepth: number;
    private readonly maxNodes: number;
    private pos = 0;
    private nodeCount = 0;

    /** 创建绑定源码与安全配额的单次解析器实例。 */
    constructor(source: string, maxDepth: number, maxNodes: number) {
        this.source = source;
        this.maxDepth = maxDepth;
        this.maxNodes = maxNodes;
    }

    /** 解析完整 XML 文档并确保有且仅有一个根元素。 */
    parseDocument(): SafeXmlElement {
        let root: SafeXmlElement | null = null;
        while (this.pos < this.source.length) {
            // 步骤 1：跳过前导或尾随空白，遇非标签字符立即报语法错误。
            this.skipWhitespace();
            if (this.pos >= this.source.length) break;
            if (this.source[this.pos] !== '<') {
                throw new SafeXmlError('syntax', 'XML 根元素外存在非法字符数据。', this.pos);
            }

            // 步骤 2：跳过注释与处理指令并拦截 DOCTYPE/ENTITY 声明。
            if (this.trySkipMisc()) continue;

            // 步骤 3：解析唯一根元素，禁止多个并列根元素。
            if (root) {
                throw new SafeXmlError('multiple-roots', 'XML 文档只能包含一个根元素。', this.pos);
            }
            root = this.parseElement(1);
        }
        if (!root) {
            throw new SafeXmlError('empty-document', 'XML 文档缺少根元素。', this.pos);
        }
        return root;
    }

    /** 推进游标跳过当前连续的 XML 空白字符。 */
    private skipWhitespace(): void {
        while (this.pos < this.source.length && isWhitespace(this.source[this.pos])) {
            this.pos += 1;
        }
    }

    /** 检测并拒绝 DOCTYPE 或 ENTITY 声明，阻断 XXE 注入与实体膨胀攻击。 */
    private assertNoXxeDeclaration(): void {
        const rest = this.source.slice(this.pos, this.pos + 16).toUpperCase();
        if (rest.startsWith('<!DOCTYPE') || rest.startsWith('<!ENTITY')) {
            throw new SafeXmlError('xxe-disallowed', '出于 XXE 安全防护，禁止解析 DOCTYPE 或 ENTITY 声明。', this.pos);
        }
    }

    /** 尝试跳过注释或处理指令，并在遇到不支持声明或 XXE 指令时抛出错误。 */
    private trySkipMisc(): boolean {
        // 步骤 1：匹配并跳过完整 XML 注释。
        if (this.source.startsWith('<!--', this.pos)) {
            const end = this.source.indexOf('-->', this.pos + 4);
            if (end === -1) throw new SafeXmlError('syntax', '未闭合的 XML 注释。', this.pos);
            this.pos = end + 3;
            return true;
        }

        // 步骤 2：匹配并跳过完整处理指令（含 XML 声明）。
        if (this.source.startsWith('<?', this.pos)) {
            const end = this.source.indexOf('?>', this.pos + 2);
            if (end === -1) throw new SafeXmlError('syntax', '未闭合的 XML 处理指令。', this.pos);
            this.pos = end + 2;
            return true;
        }

        // 步骤 3：拒绝 DOCTYPE/ENTITY 声明与其他未知 <! 声明。
        this.assertNoXxeDeclaration();
        if (this.source.startsWith('<!', this.pos)) {
            throw new SafeXmlError('syntax', '不支持的 XML 声明语法。', this.pos);
        }
        return false;
    }

    /** 从当前游标读取合法 XML 元素名或属性名。 */
    private readName(): string {
        // 步骤 1：校验首字符满足 XML 名称起始规则。
        const start = this.pos;
        if (start >= this.source.length || !isNameStartCode(this.source.charCodeAt(start))) {
            throw new SafeXmlError('syntax', '预期有效的 XML 名称。', start);
        }

        // 步骤 2：向后扫描合法名称字符并返回切片。
        this.pos += 1;
        while (this.pos < this.source.length && isNameCharCode(this.source.charCodeAt(this.pos))) {
            this.pos += 1;
        }
        return this.source.slice(start, this.pos);
    }

    /** 解析开始标签内的全部属性并返回属性表及是否自闭合标记。 */
    private readAttributes(name: string, openStart: number): {attributes: Record<string, string>; selfClosing: boolean} {
        const attributes: Record<string, string> = {};
        while (true) {
            // 步骤 1：检查标签闭合符 `/>` 或 `>` 以及属性间的必需空白。
            const beforeWs = this.pos;
            this.skipWhitespace();
            if (this.pos >= this.source.length) {
                throw new SafeXmlError('unclosed-tag', `标签 <${name}> 未闭合。`, openStart);
            }
            if (this.source.startsWith('/>', this.pos)) {
                this.pos += 2;
                return {attributes, selfClosing: true};
            }
            if (this.source[this.pos] === '>') {
                this.pos += 1;
                return {attributes, selfClosing: false};
            }
            if (this.pos === beforeWs) {
                throw new SafeXmlError('syntax', `标签 <${name}> 属性之间缺少空白分隔。`, this.pos);
            }

            // 步骤 2：读取属性名并拒绝重复属性。
            const attrName = this.readName();
            if (Object.hasOwn(attributes, attrName)) {
                throw new SafeXmlError('duplicate-attribute', `标签 <${name}> 存在重复属性 ${attrName}。`, this.pos);
            }

            // 步骤 3：读取等号与引号包裹的属性值，使用 defineProperty 防止原型污染。
            this.skipWhitespace();
            if (this.source[this.pos] !== '=') {
                throw new SafeXmlError('syntax', `属性 ${attrName} 缺少等号。`, this.pos);
            }
            this.pos += 1;
            this.skipWhitespace();
            const quote = this.source[this.pos];
            if (quote !== '"' && quote !== "'") {
                throw new SafeXmlError('syntax', `属性 ${attrName} 值必须使用引号包裹。`, this.pos);
            }
            this.pos += 1;
            const valueStart = this.pos;
            const quoteEnd = this.source.indexOf(quote, valueStart);
            if (quoteEnd === -1) {
                throw new SafeXmlError('syntax', `属性 ${attrName} 引号未闭合。`, valueStart);
            }
            const rawAttr = this.source.slice(valueStart, quoteEnd);
            if (rawAttr.includes('<')) {
                throw new SafeXmlError('syntax', `属性 ${attrName} 值不得包含未转义的 "<"。`, valueStart);
            }
            Object.defineProperty(attributes, attrName, {
                value: decodeXmlEntities(rawAttr, valueStart),
                enumerable: true,
                writable: true,
                configurable: true,
            });
            this.pos = quoteEnd + 1;
        }
    }

    /** 解析非自闭合元素的子节点序列，直至遇到匹配的结束标签。 */
    private readChildren(name: string, openStart: number, depth: number): SafeXmlNode[] {
        const children: SafeXmlNode[] = [];
        while (this.pos < this.source.length) {
            // 步骤 1：检测并校验匹配的结束标签。
            if (this.source.startsWith('</', this.pos)) {
                const closeStart = this.pos;
                this.pos += 2;
                const closeName = this.readName();
                this.skipWhitespace();
                if (this.source[this.pos] !== '>') {
                    throw new SafeXmlError('syntax', `结束标签 </${closeName}> 缺少 ">"。`, closeStart);
                }
                this.pos += 1;
                if (closeName !== name) {
                    throw new SafeXmlError('tag-mismatch', `结束标签 </${closeName}> 与开始标签 <${name}> 不匹配。`, closeStart);
                }
                return children;
            }

            // 步骤 2：处理 CDATA 原始文本区块。
            if (this.source.startsWith('<![CDATA[', this.pos)) {
                const cdataStart = this.pos + 9;
                const cdataEnd = this.source.indexOf(']]>', cdataStart);
                if (cdataEnd === -1) {
                    throw new SafeXmlError('syntax', '未闭合的 CDATA 区块。', this.pos);
                }
                const value = this.source.slice(cdataStart, cdataEnd);
                if (value) children.push({kind: 'text', value});
                this.pos = cdataEnd + 3;
                continue;
            }

            // 步骤 3：跳过杂项或递归解析子元素。
            if (this.source[this.pos] === '<') {
                if (this.trySkipMisc()) continue;
                children.push(this.parseElement(depth + 1));
                continue;
            }

            // 步骤 4：读取并解码普通文本节点。
            const textStart = this.pos;
            const nextTag = this.source.indexOf('<', textStart);
            if (nextTag === -1) {
                throw new SafeXmlError('unclosed-tag', `标签 <${name}> 缺少结束标签。`, openStart);
            }
            const rawText = this.source.slice(textStart, nextTag);
            const decoded = decodeXmlEntities(rawText, textStart);
            if (decoded) children.push({kind: 'text', value: decoded});
            this.pos = nextTag;
        }
        throw new SafeXmlError('unclosed-tag', `标签 <${name}> 缺少结束标签。`, openStart);
    }

    /** 递归解析单个 XML 元素节点并执行深度与节点总数检查。 */
    private parseElement(depth: number): SafeXmlElement {
        // 步骤 1：检查嵌套深度与全局节点配额。
        if (depth > this.maxDepth) {
            throw new SafeXmlError('depth-limit', `XML 嵌套深度超过上限 ${this.maxDepth}。`, this.pos);
        }
        this.nodeCount += 1;
        if (this.nodeCount > this.maxNodes) {
            throw new SafeXmlError('node-limit', `XML 节点数超过上限 ${this.maxNodes}。`, this.pos);
        }

        // 步骤 2：读取开始标签名与属性，自闭合标签直接返回。
        const openStart = this.pos;
        this.pos += 1; // '<'
        const name = this.readName();
        const {attributes, selfClosing} = this.readAttributes(name, openStart);
        if (selfClosing) {
            return {kind: 'element', name, attributes, children: []};
        }

        // 步骤 3：递归解析子节点并组装元素对象。
        const children = this.readChildren(name, openStart, depth);
        return {kind: 'element', name, attributes, children};
    }
}
