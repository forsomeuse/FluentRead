/**
 * @file src/core/epub/cfiParser.ts
 * 文件职责：实现 IDPF EPUB CFI 1.1 词法状态机解析器，将单点与范围 CFI 字符串安全解析为结构化路径对象。
 * 主要内容：处理方括号断言转义、`^` 字符反转义、顶层逗号与 `!` 间接跳转分隔、非负整数与步进校验、spine 前缀解码以及局部路径/终结偏移/偏向断言解析，并导出 parseEpubCfi 与 isValidEpubCfi。
 * 模块边界：仅依赖同目录 cfiTypes 纯类型模块，不操作 DOM、不格式化或比较路径，也不依赖任何第三方库或运行时全局对象。
 */

import {
    EPUB_CFI_MAX_LENGTH,
    type EpubCfiAssertion,
    type EpubCfiLocation,
    type EpubCfiStep,
    type EpubCfiTerminus,
} from './cfiTypes';

interface ParsedLocalPath {
    readonly steps: EpubCfiStep[];
    readonly terminus?: EpubCfiTerminus;
}

interface BracketContent {
    readonly raw: string;
    readonly nextPos: number;
}

/** 读取从左方括号开始的断言内容，保留 `^` 转义序列直至配对右方括号结束。 */
function readBracketGroup(source: string, start: number): BracketContent {
    // 步骤 1：跳过起始左方括号，初始化扫描游标与原始缓冲。
    let pos = start + 1;
    let raw = '';
    // 步骤 2：逐字符读取并跳过成对 `^` 转义字符，直至遇到未转义右方括号。
    for (;;) {
        const ch = source[pos]!;
        if (ch === '^') {
            raw += '^' + source[pos + 1]!;
            pos += 2;
            continue;
        }
        if (ch === ']') {
            return {raw, nextPos: pos + 1};
        }
        raw += ch;
        pos += 1;
    }
}

/** 还原断言文本中的 `^` 转义序列为字面字符。 */
function unescapeAssertionPart(escaped: string): string {
    // 步骤 1：遍历已校验的转义串。
    let output = '';
    // 步骤 2：遇到转义前缀 `^` 时消费其后紧邻的字面字符。
    for (let i = 0; i < escaped.length; i += 1) {
        if (escaped[i] === '^') {
            i += 1;
            output += escaped[i]!;
        } else {
            output += escaped[i]!;
        }
    }
    return output;
}

/** 按未被 `^` 转义的指定分隔符拆分断言内容。 */
function splitUnescaped(raw: string, delimiter: string): string[] {
    // 步骤 1：初始化分组数组与当前片段缓冲。
    const parts: string[] = [];
    let current = '';
    // 步骤 2：扫描字符，转义序列原样保留，命中字面分隔符时提交片段。
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i]!;
        if (ch === '^') {
            current += '^' + raw[i + 1]!;
            i += 1;
            continue;
        }
        if (ch === delimiter) {
            parts.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    // 步骤 3：追加末尾剩余片段并返回。
    parts.push(current);
    return parts;
}

/** 解析终结点方括号中的文本前后缀断言（`before,after`）与偏向参数（`;s=a|b`）。 */
function parseTerminusAssertion(raw: string): {side?: 'a' | 'b'; assertion?: EpubCfiAssertion} | null {
    if (!raw) return null;
    // 步骤 1：按未转义分号拆出文本断言与偏向参数，校验仅接受 `s=a` / `s=b`。
    const semiParts = splitUnescaped(raw, ';');
    const textPart = semiParts[0]!;
    let side: 'a' | 'b' | undefined;
    for (let i = 1; i < semiParts.length; i += 1) {
        const param = semiParts[i]!;
        if (param === 's=a') side = 'a';
        else if (param === 's=b') side = 'b';
        else return null;
    }
    // 步骤 2：解析可选的 `before,after` 文本上下文并反转义。
    let assertion: EpubCfiAssertion | undefined;
    if (textPart.length > 0) {
        const commaParts = splitUnescaped(textPart, ',');
        if (commaParts.length > 2) return null;
        const before = commaParts[0] ? unescapeAssertionPart(commaParts[0]) : undefined;
        const after = commaParts[1] ? unescapeAssertionPart(commaParts[1]) : undefined;
        if (before !== undefined || after !== undefined) {
            assertion = {
                ...(before !== undefined ? {before} : {}),
                ...(after !== undefined ? {after} : {}),
            };
        }
    }
    // 步骤 3：至少存在偏向或文本断言之一才视为有效终结断言。
    if (side === undefined && assertion === undefined) return null;
    return {
        ...(side !== undefined ? {side} : {}),
        ...(assertion !== undefined ? {assertion} : {}),
    };
}

/** 读取规范非负十进制整数（禁止前导零与安全整数溢出）。 */
function readNonNegativeInt(source: string, start: number): {value: number; nextPos: number} | null {
    // 步骤 1：连续收集 ASCII 数字字符。
    let pos = start;
    while (pos < source.length && source[pos]! >= '0' && source[pos]! <= '9') pos += 1;
    if (pos === start) return null;
    // 步骤 2：拒绝前导零与超出安全整数范围的取值。
    const digits = source.slice(start, pos);
    if (digits.length > 1 && digits[0] === '0') return null;
    const value = Number(digits);
    if (!Number.isSafeInteger(value)) return null;
    return {value, nextPos: pos};
}

/** 解析 CFI 局部路径（`/step[id]...`、可选 `:offset` 与可选终结点断言）。 */
function parseLocalPath(source: string, allowEmptySteps: boolean): ParsedLocalPath | null {
    // 步骤 1：循环解析 `/index[id]` 步进序列，仅偶数元素步允许携带 ID 断言。
    let pos = 0;
    const steps: EpubCfiStep[] = [];
    while (pos < source.length && source[pos] === '/') {
        pos += 1;
        const parsedIndex = readNonNegativeInt(source, pos);
        if (!parsedIndex || parsedIndex.value < 1) return null;
        pos = parsedIndex.nextPos;
        let id: string | undefined;
        if (source[pos] === '[') {
            if (parsedIndex.value % 2 !== 0) return null;
            const group = readBracketGroup(source, pos);
            if (group.raw.length === 0) return null;
            id = unescapeAssertionPart(group.raw);
            pos = group.nextPos;
        }
        steps.push(id !== undefined ? {index: parsedIndex.value, id} : {index: parsedIndex.value});
    }
    if (!allowEmptySteps && steps.length === 0) return null;

    // 步骤 2：解析可选的 `:offset` 字符偏移。
    let offset: number | undefined;
    if (source[pos] === ':') {
        pos += 1;
        const parsedOffset = readNonNegativeInt(source, pos);
        if (!parsedOffset) return null;
        offset = parsedOffset.value;
        pos = parsedOffset.nextPos;
    }

    // 步骤 3：解析可选的终结点方括号断言并确认已完整消费全部字符。
    let side: 'a' | 'b' | undefined;
    let assertion: EpubCfiAssertion | undefined;
    if (source[pos] === '[') {
        const group = readBracketGroup(source, pos);
        const parsed = parseTerminusAssertion(group.raw);
        if (!parsed) return null;
        side = parsed.side;
        assertion = parsed.assertion;
        pos = group.nextPos;
    }

    if (pos !== source.length) return null;
    const terminus: EpubCfiTerminus | undefined = offset !== undefined || side !== undefined || assertion !== undefined
        ? {
            ...(offset !== undefined ? {offset} : {}),
            ...(side !== undefined ? {side} : {}),
            ...(assertion !== undefined ? {assertion} : {}),
        }
        : undefined;
    return terminus ? {steps, terminus} : {steps};
}

/** 按顶层未转义且不在方括号内的逗号切分单点或范围 CFI 主体，同时校验转义与方括号闭合。 */
function splitTopLevelCommas(body: string): string[] | null {
    // 步骤 1：维护方括号状态与转义跳过，逐字符收集顶层分段。
    const parts: string[] = [];
    let current = '';
    let inBracket = false;
    for (let i = 0; i < body.length; i += 1) {
        const ch = body[i]!;
        if (ch === '^') {
            if (i + 1 >= body.length) return null;
            current += '^' + body[i + 1]!;
            i += 1;
            continue;
        }
        if (ch === '[') {
            inBracket = true;
            current += ch;
            continue;
        }
        if (ch === ']') {
            inBracket = false;
            current += ch;
            continue;
        }
        if (ch === ',' && !inBracket) {
            parts.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    // 步骤 2：拒绝未闭合方括号并返回切分结果。
    if (inBracket) return null;
    parts.push(current);
    return parts;
}

/** 查找方括号断言之外的首个未转义间接跳转分隔符 `!`。 */
function findTopLevelBang(prefix: string): number {
    // 步骤 1：初始化方括号嵌套标志。
    let inBracket = false;
    // 步骤 2：跳过 `^` 转义对和断言区间，定位首个顶层 `!`。
    for (let i = 0; i < prefix.length; i += 1) {
        const ch = prefix[i]!;
        if (ch === '^') {
            i += 1;
            continue;
        }
        if (ch === '[') {
            inBracket = true;
            continue;
        }
        if (ch === ']') {
            inBracket = false;
            continue;
        }
        if (ch === '!' && !inBracket) return i;
    }
    return -1;
}

/** 解析 `/6/<evenStep>[id]!` 形式的 spine 间接引用前缀。 */
function parseSpinePrefix(prefix: string): {spineIndex: number; spineIdRef?: string; rest: string} | null {
    // 步骤 1：定位顶层 `!` 并切分出 spine 路径与章节内剩余路径。
    const bang = findTopLevelBang(prefix);
    if (bang < 0) return null;
    const spinePart = prefix.slice(0, bang);
    const rest = prefix.slice(bang + 1);
    // 步骤 2：校验固定两步 `/6/<偶数>=spineIndex*2+2` 结构且不带终结点断言。
    const parsedSpine = parseLocalPath(spinePart, false);
    if (!parsedSpine || parsedSpine.terminus !== undefined || parsedSpine.steps.length !== 2) return null;
    const [spineContainer, spineItem] = parsedSpine.steps;
    if (spineContainer!.index !== 6 || spineItem!.index < 2 || spineItem!.index % 2 !== 0) return null;
    return {
        spineIndex: spineItem!.index / 2 - 1,
        ...(spineItem!.id !== undefined ? {spineIdRef: spineItem!.id} : {}),
        rest,
    };
}

/** 解析规范 EPUB CFI 1.1 字符串（支持单点与 `,start,end` 范围）；格式非法或超长时返回 null。 */
export function parseEpubCfi(raw: string): EpubCfiLocation | null {
    // 步骤 1：检查类型、长度上限与 `epubcfi(...)` 外壳。
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > EPUB_CFI_MAX_LENGTH) return null;
    if (!trimmed.startsWith('epubcfi(') || !trimmed.endsWith(')')) return null;
    const body = trimmed.slice(8, -1);
    if (!body) return null;

    // 步骤 2：按顶层逗号拆分为单点（1 段）或范围（3 段），并解析 spine 前缀。
    const rangeParts = splitTopLevelCommas(body);
    if (!rangeParts || (rangeParts.length !== 1 && rangeParts.length !== 3)) return null;

    const spine = parseSpinePrefix(rangeParts[0]!);
    if (!spine) return null;

    // 步骤 3：单点 CFI 直接解析局部路径并返回。
    if (rangeParts.length === 1) {
        const local = parseLocalPath(spine.rest, false);
        if (!local) return null;
        return {
            raw: trimmed,
            start: {
                spineIndex: spine.spineIndex,
                ...(spine.spineIdRef !== undefined ? {spineIdRef: spine.spineIdRef} : {}),
                steps: local.steps,
                ...(local.terminus !== undefined ? {terminus: local.terminus} : {}),
            },
        };
    }

    // 步骤 4：范围 CFI 解析公共父路径及起止相对后缀并合并为完整路径。
    const parent = parseLocalPath(spine.rest, true);
    if (!parent || parent.terminus !== undefined) return null;
    const startSuffix = parseLocalPath(rangeParts[1]!, true);
    const endSuffix = parseLocalPath(rangeParts[2]!, true);
    if (!startSuffix || !endSuffix) return null;
    const startSteps = [...parent.steps, ...startSuffix.steps];
    const endSteps = [...parent.steps, ...endSuffix.steps];
    if (startSteps.length === 0 || endSteps.length === 0) return null;

    return {
        raw: trimmed,
        start: {
            spineIndex: spine.spineIndex,
            ...(spine.spineIdRef !== undefined ? {spineIdRef: spine.spineIdRef} : {}),
            steps: startSteps,
            ...(startSuffix.terminus !== undefined ? {terminus: startSuffix.terminus} : {}),
        },
        end: {
            spineIndex: spine.spineIndex,
            ...(spine.spineIdRef !== undefined ? {spineIdRef: spine.spineIdRef} : {}),
            steps: endSteps,
            ...(endSuffix.terminus !== undefined ? {terminus: endSuffix.terminus} : {}),
        },
    };
}

/** 快速校验未知值是否为合法且在长度上限内的 EPUB CFI 字符串。 */
export function isValidEpubCfi(value: unknown): value is string {
    return typeof value === 'string' && parseEpubCfi(value) !== null;
}
