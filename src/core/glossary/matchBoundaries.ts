/**
 * @file src/core/glossary/matchBoundaries.ts
 * 文件职责：封装术语匹配所需的 Unicode 码点读取、ASCII/CJK 词边界判定、符号尾缀边界检测与正则元字符转义。
 * 主要内容：导出 codePointAtIndex、codePointBefore、escapeRegExpSource、hasValidTermBoundaries、isTrailingTermSymbol 与 isWordCharacter，确保代理对、中日韩脚本及 C++/C# 等编程语言符号术语均按一致边界规则匹配。
 * 模块边界：零外部依赖的纯字符与边界工具，不涉及 Aho-Corasick 自动机状态、缓存或术语库范围筛选。
 */

/** 判断 ASCII 码元是否属于英文词字符（字母、数字或下划线）。 */
function isAsciiWordCode(code: number): boolean {
    return (code >= 0x30 && code <= 0x39)
        || (code >= 0x41 && code <= 0x5a)
        || (code >= 0x61 && code <= 0x7a)
        || code === 0x5f;
}

/** 判断 BMP 码元是否属于中日韩文字区段（CJK 不要求两侧词边界）。 */
function isBmpCjkCode(code: number): boolean {
    return (code >= 0x3040 && code <= 0x30ff)
        || (code >= 0x3400 && code <= 0x9fff)
        || (code >= 0xac00 && code <= 0xd7af);
}

/** 判断单个 Unicode 字符是否参与词边界约束（排除 CJK 脚本）。 */
export function isWordCharacter(character: string): boolean {
    const code = character.charCodeAt(0);
    if (code < 0x80) return isAsciiWordCode(code);
    if (isBmpCjkCode(code)) return false;
    return /^[\p{L}\p{N}\p{M}_]$/u.test(character)
        && !/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u.test(character);
}

/** 判断指定偏移左侧紧邻字符是否为词字符。 */
function isWordCharBefore(text: string, index: number): boolean {
    if (index <= 0) return false;
    const code = text.charCodeAt(index - 1);
    if (code < 0x80) return isAsciiWordCode(code);
    if (isBmpCjkCode(code)) return false;
    return isWordCharacter(codePointBefore(text, index));
}

/** 判断指定偏移处字符是否为词字符。 */
function isWordCharAt(text: string, index: number): boolean {
    if (index >= text.length) return false;
    const code = text.charCodeAt(index);
    if (code < 0x80) return isAsciiWordCode(code);
    if (isBmpCjkCode(code)) return false;
    return isWordCharacter(codePointAtIndex(text, index));
}

/** 判断术语尾字符是否为 C++/C# 等语言名常见的尾部符号。 */
export function isTrailingTermSymbol(character: string): boolean {
    return character === '+' || character === '#';
}

/** 判断符号结尾术语（如 C++、C#）右侧是否被 `+`、`#` 或词字符粘连阻断。 */
function isSymbolEndBlockedAt(text: string, index: number): boolean {
    if (index >= text.length) return false;
    const code = text.charCodeAt(index);
    return code === 0x2b || code === 0x23 || isWordCharAt(text, index);
}

/** 校验候选命中区间两端是否满足术语词边界与尾部符号边界约束。 */
export function hasValidTermBoundaries(
    text: string,
    start: number,
    end: number,
    firstIsWord: boolean,
    lastIsWord: boolean,
    lastIsSymbol: boolean,
): boolean {
    return (!firstIsWord || !isWordCharBefore(text, start))
        && (!lastIsWord || !isWordCharAt(text, end))
        && (!lastIsSymbol || !isSymbolEndBlockedAt(text, end));
}

/** 安全读取偏移左侧的完整 Unicode 码点（正确处理 UTF-16 代理对）。 */
export function codePointBefore(text: string, index: number): string {
    const last = text.charCodeAt(index - 1);
    const start = last >= 0xdc00 && last <= 0xdfff && index > 1
        && text.charCodeAt(index - 2) >= 0xd800 && text.charCodeAt(index - 2) <= 0xdbff
        ? index - 2 : index - 1;
    return text.slice(start, index);
}

/** 安全读取偏移处的完整 Unicode 码点字符串。 */
export function codePointAtIndex(text: string, index: number): string {
    return String.fromCodePoint(text.codePointAt(index)!);
}

/** 转义正则元字符以便按字面匹配术语原文。 */
export function escapeRegExpSource(source: string): string {
    return source.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
