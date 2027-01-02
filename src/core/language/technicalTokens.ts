/**
 * @file src/core/language/technicalTokens.ts
 * 文件职责：统一识别文本中的技术标识符和名称类 Latin 词，只生成供语言识别使用的副本，避免把模型名、版本号、哈希、URL、路径和文件名当成外语正文。
 * 主要内容：先以单遍 O(N) 位掩码预扫描计算各类触发标点标志并按精确标志门控所有遮蔽步骤；按结构强弱顺序遮蔽 URL、邮箱、域名、@提及、行内代码、占位符、仓库引用、参数赋值、带单位数值、明确中文读音语境 IPA 注音、路径、小写扩展名文件名、UUID、提交哈希、带版本产品/模型名称、裸版本号、成员调用、snake_case、CLI 标志与混合编号；把连续三个以上全大写短语还原为小写；提供缩写、内部大写与内嵌词角色分类。本文件保持零相对导入以便测试以独立 data: 模块重放。
 * 模块边界：本文件属于 core 纯算法，只读字符串并返回新的识别副本，绝不修改原文、链接、代码或宿主 DOM；不判断文本语言，不访问配置、浏览器或检测库。
 */

export interface LanguageDetectionCopy {
    /** 仅供识别：结构化标识符替换为空格，全大写短语改为小写。 */
    text: string;
    /** 被遮蔽的结构项数量（URL、路径、哈希、版本、代码或明确注音等），不代表任何语言。 */
    identifiers: number;
    /** 被遮蔽的带版本产品/模型名称数量，按名称计权，不能主导目标语言结论。 */
    versionedNames: number;
}

export type EmbeddedLatinWordRole = 'name' | 'format' | 'letter' | 'prose';

/** Latin 词两侧的边界：ASCII 字母数字、下划线及带附加符号的 Latin 字母都不能与标识符相邻。 */
const LATIN_WORD_CHARACTER = 'A-Za-z0-9_\\u00C0-\\u024F\\u1E00-\\u1EFF';
const LATIN_WORD_CHARACTER_PATTERN = new RegExp(`[${LATIN_WORD_CHARACTER}]`, 'u');
const BEFORE = `(?<![${LATIN_WORD_CHARACTER}])`;
const AFTER = `(?![${LATIN_WORD_CHARACTER}])`;

const FILE_EXTENSIONS = 'js|mjs|cjs|ts|mts|cts|tsx|jsx|vue|svelte|json|jsonl|css|scss|less|html|htm|md|mdx|py|ipynb|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|zsh|ps1|yml|yaml|toml|ini|cfg|conf|xml|csv|tsv|txt|log|pdf|epub|doc|docx|xls|xlsx|ppt|pptx|odt|rtf|png|jpg|jpeg|gif|svg|webp|ico|mp3|mp4|mov|wav|flac|webm|zip|tar|gz|tgz|7z|rar|exe|dmg|apk|ipa|srt|vtt|ass|ssa|lrc|wasm|onnx|bin|gguf|safetensors|lock|env|sql|db|sqlite';
const SAFE_TOP_LEVEL_DOMAINS = 'com|org|net|edu|gov|io|ai|dev|app|co|cn|jp|kr|de|fr|uk|ru|tw|hk|info|xyz|tech|gg|tv|ly|sh';
const WORD_TOP_LEVEL_DOMAINS = 'me|so|be';
const TOP_LEVEL_DOMAINS = `${SAFE_TOP_LEVEL_DOMAINS}|${WORD_TOP_LEVEL_DOMAINS}`;

const URL_PATTERN = new RegExp(`${BEFORE}(?:[a-z][a-z\\d+.-]*:\\/\\/|www\\.)[^\\s<>"'\`，。、；：！？（）【】《》「」]+`, 'iyu');
const URL_CANDIDATE_PATTERN = new RegExp(`${BEFORE}[a-z][a-z\\d+.-]*`, 'giu');
const URL_NESTED_CANDIDATE_PATTERN = new RegExp(`${BEFORE}www\\.`, 'iu');
const EMAIL_PATTERN = /[A-Za-z\d._%+-]+@[A-Za-z\d-]+(?:\.[A-Za-z\d-]+)+/yu;
const EMAIL_CANDIDATE_PATTERN = /[A-Za-z\d._%+-]+/gu;
const DOMAIN_PATTERN = new RegExp(`${BEFORE}(?:(?:[a-z\\d](?:[a-z\\d-]*[a-z\\d])?\\.)+(?:${TOP_LEVEL_DOMAINS})|(?:[A-Za-z\\d](?:[A-Za-z\\d-]*[A-Za-z\\d])?\\.)+(?:${SAFE_TOP_LEVEL_DOMAINS}|${SAFE_TOP_LEVEL_DOMAINS.toUpperCase()}))(?:\\/[^\\s<>"'\`，。、；：！？（）]*)?${AFTER}`, 'yu');
const DOMAIN_CANDIDATE_PATTERN = new RegExp(`${BEFORE}[a-z\\d](?:[a-z\\d-]*[a-z\\d])?(?:\\.[a-z\\d](?:[a-z\\d-]*[a-z\\d])?)*`, 'giu');
const DOMAIN_SUFFIX_PATTERN = new RegExp(`\\.(?:${TOP_LEVEL_DOMAINS})${AFTER}`, 'iu');
const FILE_SUFFIX_PATTERN = new RegExp(`\\.(?:${FILE_EXTENSIONS})${AFTER}`, 'u');
const EMAIL_DOMAIN_PATTERN = /@[A-Za-z\d-]+(?:\.[A-Za-z\d-]+)+/u;
const MENTION_PATTERN = new RegExp(`${BEFORE}@[A-Za-z\\d_](?:[A-Za-z\\d_.-]*[A-Za-z\\d_])?`, 'gu');
const INLINE_CODE_PATTERN = /`[^`\n]{1,200}`/gu;
const REPOSITORY_REFERENCE_PATTERN = new RegExp(`${BEFORE}[\\w.-]+\\/[\\w.-]+#\\d+${AFTER}`, 'yu');
const REPOSITORY_CANDIDATE_PATTERN = new RegExp(`${BEFORE}[\\w.-]+`, 'gu');
const PARAMETER_ASSIGNMENT_PATTERN = new RegExp(`${BEFORE}[A-Za-z_][\\w.-]*[ \\t]*=[ \\t]*(?:-?\\d+(?:\\.\\d+)?|true|false|null)${AFTER}`, 'yu');
const ASSIGNMENT_CANDIDATE_PATTERN = new RegExp(`${BEFORE}[A-Za-z_][\\w.-]*`, 'gu');
const MEASUREMENT_PATTERN = new RegExp(`${BEFORE}\\d+(?:\\.\\d+)?[ \\t]*(?:px|rem|em|vw|vh|vmin|vmax|ms|s|Hz|kHz|MHz|GHz|KB|MB|GB|TB|KiB|MiB|GiB|TiB)${AFTER}`, 'gu');
const CHINESE_PRONUNCIATION_PATTERN = /((?:发音|發音|读音|讀音)(?:为|為|是)?[ \t]{0,8})\/(?=[A-Za-zæøðħŋœβθχ\u0250-\u02AFˈˌːˑ\u0300-\u036F.]{0,63}[\u0250-\u02AFˈˌːˑ])[A-Za-zæøðħŋœβθχ\u0250-\u02AFˈˌːˑ\u0300-\u036F.]{1,64}\//gu;
const PATH_PATTERN = new RegExp(`${BEFORE}(?:[A-Za-z]:)?(?:~|\\.{1,2})?[\\/\\\\]?[\\w.@+-]+(?:[\\/\\\\][\\w.@+-]+)+[\\/\\\\]?${AFTER}`, 'yu');
const PATH_CANDIDATE_PATTERN = new RegExp(`${BEFORE}(?:[A-Za-z]:)?(?:~|\\.{1,2})?[\\/\\\\]?[\\w.@+-]+(?:[\\/\\\\][\\w.@+-]+)*[\\/\\\\]?`, 'gu');
const FILE_EXTENSION_SUFFIX_PATTERN = new RegExp(`\\.(?:${FILE_EXTENSIONS})[\\\\/]?$`, 'iu');
const FILE_NAME_PATTERN = new RegExp(`${BEFORE}\\.?[\\w-]+(?:\\.[\\w-]+)*\\.(?:${FILE_EXTENSIONS})${AFTER}`, 'yu');
const FILE_CANDIDATE_PATTERN = new RegExp(`${BEFORE}\\.?[\\w-]+(?:\\.[\\w-]+)*`, 'gu');
const UUID_PATTERN = new RegExp(`${BEFORE}[\\da-f]{8}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{12}${AFTER}`, 'giu');
const HASH_PATTERN = new RegExp(`${BEFORE}(?=[\\da-f]*\\d)(?=[\\da-f]*[a-f])[\\da-f]{7,64}${AFTER}`, 'giu');
const VERSION_PATTERN = new RegExp(`${BEFORE}v?\\d+(?:\\.\\d+){1,3}(?:-[\\w.]+)?(?:\\+[\\w.]+)?${AFTER}`, 'giu');
const MEMBER_ACCESS_PATTERN = new RegExp(`${BEFORE}(?:[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*){2,}(?:\\([^()\\s]{0,40}\\))?|[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)+\\([^()\\s]{0,40}\\)|(?:[a-z_$][\\w$]*|[A-Z][a-z]*[A-Z_\\d$][\\w$]*)\\([^()\\s]{0,40}\\))`, 'gu');
const SNAKE_CASE_PATTERN = new RegExp(`${BEFORE}[A-Za-z]+(?:_[A-Za-z\\d]+)+${AFTER}`, 'gu');
const CLI_FLAG_PATTERN = new RegExp(`(?<![${LATIN_WORD_CHARACTER}-])(?:--(?!(?:[\\w]+-){0,2}(?:please|translate|click|sentence)(?![\\w]))[A-Za-z][\\w]*(?:-[\\w]+){0,2}|-(?!(?:[A-Z][a-z]{4,}|Help|Save|Stop|Open|Exit|Fail|Free|Sale|Back|Next|Wait|More|Note|Read|Copy|Send|View|Show|Hide|Home|Page)(?![\\w]))(?!(?:[\\w]+-){0,2}(?:please|translate|click|sentence)(?![\\w]))[A-Za-z][\\w]*(?:-[\\w]+){0,2})(?![\\w-])`, 'gu');
const PLACEHOLDER_PATTERN = /\{\{?\s*[\w.$-]+\s*\}?\}|\$\{[^}\s]{1,40}\}|<\/?[A-Za-z][\w-]*(?:\s[^<>]{0,80})?>/gu;
const ALPHANUMERIC_PATTERN = new RegExp(`${BEFORE}[A-Za-z\\d]+(?:[-_.][A-Za-z\\d]+)*${AFTER}`, 'gu');
const VALID_ALPHANUMERIC_TOKEN = /^(?=.*\d)(?=.*[A-Za-z])(?!(?=(?:[a-z\d]+-){2,}[a-z\d]+$)(?:[a-z\d]+-)*(?:please|click|translate|welcome|hello)(?:-|$))/u;
const CAPS_LONG_WORD = "[A-Z](?:[A-Z]+(?:['’][A-Z]+)?|['’][A-Z]+)";
const CAPS_WORD = `(?:${CAPS_LONG_WORD}|[AI])`;
const CAPS_COLON_PREFIX = `(?:${CAPS_LONG_WORD}(?:[ \\t]+${CAPS_LONG_WORD})?:[ \\t]+)?`;
const UPPERCASE_PHRASE_PATTERN = new RegExp(`${BEFORE}${CAPS_COLON_PREFIX}(?:${CAPS_LONG_WORD}[ \\t]+(?:${CAPS_LONG_WORD}[ \\t]+${CAPS_WORD}|[AI][ \\t]+${CAPS_LONG_WORD})|[AI][ \\t]+${CAPS_LONG_WORD}[ \\t]+(?:[AI][ \\t]+)?${CAPS_LONG_WORD})(?:[ \\t]+${CAPS_WORD})*(?![${LATIN_WORD_CHARACTER}]|['’][a-z])`, 'gu');

const MAX_VERSIONED_NAME_LENGTH = 48;
const VERSION_FUNCTION_HEADS = 'the|is|in|at|to|of|on|or|by|as|an|if|it|we|he|be|do|no|so|up|for|and|not|are|was|has|had|can|but|you|all|any|her|his|our|out|who|how|why|may|per|via|from|with|that|this|into|over|than|then|when|will|have|been|were|they|them|some|more|most|only|very|just|also|after|under|about|since|until|while|where|which|there|their|these|those|would|could|should';
const VERSION_PROSE_HEADS = 'error|warning|notice|alert|status|code|line|step|part|item|level|stage|phase|attempt|retry|exit|return|result';
const VERSION_UNIT_HEADS = 'version|release|chapter|section|page|grade|tier|score|ratio|rate|size|time|year|month|day|hour|plus|minus';
const LOWERCASE_VERSION_EXCLUDED_HEADS = `${VERSION_FUNCTION_HEADS}|${VERSION_PROSE_HEADS}|${VERSION_UNIT_HEADS}`;
const TITLE_VERSION_EXCLUDED_HEADS = `${VERSION_FUNCTION_HEADS}|${VERSION_PROSE_HEADS}`.replace(/\b[a-z]/gu, (ch) => ch.toUpperCase());
const UPPER_VERSION_EXCLUDED_HEADS = VERSION_PROSE_HEADS.toUpperCase();
const VERSION_SUFFIX_EXCLUDED_WORDS = new Set(`${VERSION_FUNCTION_HEADS}|${VERSION_PROSE_HEADS}|failed|broken|please|found|ok|here|now|today`.split('|'));
const NAME_HEAD = `(?:(?!(?:${UPPER_VERSION_EXCLUDED_HEADS})[-_ ]?v?\\d)[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}|[a-z]{1,${MAX_VERSIONED_NAME_LENGTH}}[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}|(?!(?:${TITLE_VERSION_EXCLUDED_HEADS})[-_ ]?v?\\d)[A-Z][a-z]{1,15})`;
const NAME_PREFIX = `(?:(?:[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}|[a-z]{1,${MAX_VERSIONED_NAME_LENGTH}}[A-Z][A-Za-z]{0,${MAX_VERSIONED_NAME_LENGTH}}) )?`;
const VERSIONED_NAME_PATTERN = new RegExp(`${BEFORE}(?:${NAME_PREFIX}${NAME_HEAD}[-_ ]?v?\\d+(?:\\.\\d+)*[a-z]?|(?!(?:${LOWERCASE_VERSION_EXCLUDED_HEADS})[-_ ])[a-z]{2,15}[-_ ]v?\\d+\\.\\d+(?:\\.\\d+)*[a-z]?)${AFTER}`, 'gu');

const SCAN_NON_ASCII = 1, SCAN_ASCII_LETTER = 1 << 1, SCAN_UPPER = 1 << 2, SCAN_DIGIT = 1 << 3;
const SCAN_DOT = 1 << 4, SCAN_SLASH = 1 << 5, SCAN_BACKSLASH = 1 << 6, SCAN_AT = 1 << 7;
const SCAN_BACKTICK = 1 << 8, SCAN_BRACKET = 1 << 9, SCAN_HASH = 1 << 10, SCAN_EQUAL = 1 << 11;
const SCAN_DASH = 1 << 12, SCAN_UNDERSCORE = 1 << 13, SCAN_PAREN = 1 << 14, SCAN_COLON = 1 << 15;
const SCAN_TRIGGER_MASK = SCAN_DOT | SCAN_SLASH | SCAN_BACKSLASH | SCAN_AT | SCAN_BACKTICK | SCAN_BRACKET
    | SCAN_HASH | SCAN_EQUAL | SCAN_DASH | SCAN_UNDERSCORE | SCAN_PAREN | SCAN_COLON;

const ASCII_SCAN_FLAGS = new Uint16Array(128);
for (let code = 0x41; code <= 0x5A; code += 1) ASCII_SCAN_FLAGS[code] = SCAN_ASCII_LETTER | SCAN_UPPER;
for (let code = 0x61; code <= 0x7A; code += 1) ASCII_SCAN_FLAGS[code] = SCAN_ASCII_LETTER;
for (let code = 0x30; code <= 0x39; code += 1) ASCII_SCAN_FLAGS[code] = SCAN_DIGIT;
for (const [character, flag] of [
    ['.', SCAN_DOT], ['/', SCAN_SLASH], ['\\', SCAN_BACKSLASH], ['@', SCAN_AT], ['`', SCAN_BACKTICK],
    ['{', SCAN_BRACKET], ['<', SCAN_BRACKET], ['#', SCAN_HASH], ['=', SCAN_EQUAL], ['-', SCAN_DASH],
    ['_', SCAN_UNDERSCORE], ['(', SCAN_PAREN], [':', SCAN_COLON],
] as const) ASCII_SCAN_FLAGS[character.charCodeAt(0)] = flag;

/** 单遍 O(N) 位掩码预扫描，用于精确门控后续技术标识符正则步骤。 */
function scanTechnicalFlags(value: string): number {
    let flags = 0;
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        flags |= code < 128 ? ASCII_SCAN_FLAGS[code]! : SCAN_NON_ASCII;
    }
    return flags;
}

const VARIANT_WORDS = new Set('mini nano micro pro max plus ultra turbo lite flash instruct chat preview base large small medium xl xxl air ti se beta alpha rc lts'.split(' '));
const FORMAT_WORDS = new Set('pdf epub doc docx xls xlsx ppt pptx html htm txt markdown md srt vtt ass ssa lrc json csv tsv xml yaml yml rtf odt mobi azw3 png jpg jpeg gif svg webp mp3 mp4 wav zip'.split(' '));
const TECHNICAL_WORDS = new Set('ai api app bug cpu css dns dom git gpu http https id ip js llm npm ok os pc pnpm sdk sql ssh ts ui url usb ux vpn wifi yarn'.split(' '));
const MAX_ACRONYM_LENGTH = 10;
const MAX_MIXED_CASE_NAME_LENGTH = 24;
const INLINE_DOM_IDENTIFIERS = new Set(['code', 'pre', 'span', 'div', 'body', 'head', 'style', 'script', 'html']);

/** 产品/模型名称中的通用变体词，仅由名称语境调用；单独的 Plus/Chat 仍可属于外语正文。 */
export function isNameVariantWord(word: string): boolean {
    return VARIANT_WORDS.has(word.toLowerCase());
}

/** 已有通用技术缩写词集的证据，不按大写字形猜测任意缩写，也不维护品牌名单。 */
export function isTechnicalAbbreviation(word: string): boolean {
    return TECHNICAL_WORDS.has(word.toLowerCase());
}

/** 判断反引号包裹内容是否具备明确代码/标识符/版本结构，避免误遮蔽自然英文短句。 */
function isStructuredInlineCode(token: string): boolean {
    // 步骤 1：剥离反引号并优先接纳无字母字面量、成员链、snake_case 与版本号。
    const content = token.slice(1, -1).trim();
    if (!/\p{L}/u.test(content)) return true;
    if (/^(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+|[A-Za-z]+(?:_[A-Za-z\d]+)+|v?\d+(?:\.\d+){1,3}(?:-[A-Za-z\d.-]+)?)$/u.test(content)
        || isMixedCaseName(content) || isTechnicalAbbreviation(content) || INLINE_DOM_IDENTIFIERS.has(content)) return true;

    // 步骤 2：匹配声明/赋值、对象/标签字面量、函数调用、表达式与带参数技术命令。
    if (/^(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*[:=])/u.test(content)
        || /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*(?:[+*/%-]?=)(?!=)/u.test(content)) return true;
    if (/^(?:\{[^]*\}|\[[^]*\]|<\/?[A-Za-z][^<>]*>)$/u.test(content)) return true;
    if (/^(?:(?:await|return|yield|new)\s+)?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\([^]*\);?$/u.test(content)) return true;
    if (/^[\w$.]+(?:\s*[<>+*/%&|!=-]{1,3}\s*[\w$.]+)+;?$/u.test(content)) return true;
    const firstWord = /^[A-Za-z]+/u.exec(content)?.[0];
    return firstWord !== undefined && isTechnicalAbbreviation(firstWord) && /(?:^|\s)--?[A-Za-z]/u.test(content);
}

interface MarkdownDestination {
    start: number;
    end: number;
    bounded: boolean;
}

/**
 * 线性定位 Markdown `](` 链接目标边界（处理嵌套括号与反斜杠转义），
 * 未闭合目标标记为 bounded=false 以保留正文证据。
 */
function markdownDestinations(text: string): MarkdownDestination[] {
    const destinations: MarkdownDestination[] = [];
    // 步骤 1：逐个定位 `](` 起点并跳过前导空白。
    for (let index = text.indexOf(']('); index !== -1; index = text.indexOf('](', index)) {
        let start = index + 2;
        while (start < text.length && /\s/u.test(text[start]!)) start += 1;

        // 步骤 2：配对圆括号并识别空白或尖括号边界，记录目标范围与闭合状态。
        let depth = 0;
        let cursor = start;
        for (; cursor < text.length; cursor += 1) {
            const character = text[cursor]!;
            if (character === '\\') { cursor += 1; continue; }
            if (/\s/u.test(character) || character === '<' || character === '>') break;
            if (character === '(') depth += 1;
            else if (character === ')') {
                if (depth === 0) break;
                depth -= 1;
            }
        }
        destinations.push({start, end: Math.min(cursor, text.length), bounded: cursor < text.length});
        index = cursor;
    }
    return destinations;
}

/** 在候选起点上匹配完整模式并替换为单空格，防止长点号链或连续链接触发正则回溯。 */
function maskCandidateTokens(text: string, candidates: RegExp, pattern: RegExp, accept: (token: string) => boolean, nestedCandidate?: RegExp): {text: string; count: number} {
    // 步骤 1：针对 URL/域名模式预先提取 Markdown 链接目标区间。
    let output = '';
    let lastIndex = 0;
    let count = 0;
    const destinations = pattern === URL_PATTERN || pattern === DOMAIN_PATTERN ? markdownDestinations(text) : [];
    let destinationIndex = 0;
    candidates.lastIndex = 0;

    // 步骤 2：逐候选起点限定扫描窗口并执行匹配（含候选内部 www. 嵌套入口）。
    let candidate: RegExpExecArray | null;
    while ((candidate = candidates.exec(text)) !== null) {
        while (destinationIndex < destinations.length && destinations[destinationIndex]!.end <= candidate.index) destinationIndex += 1;
        const destination = destinations[destinationIndex];
        const inDestination = destination && candidate.index >= destination.start;
        if (inDestination && !destination.bounded) {
            candidates.lastIndex = destination.end;
            continue;
        }
        const offset = inDestination ? candidate.index - 1 : 0;
        const input = inDestination ? text.slice(offset, destination.end) : text;
        pattern.lastIndex = candidate.index - offset;
        let match = pattern.exec(input);
        if (!match && nestedCandidate) {
            const nested = nestedCandidate.exec(candidate[0]);
            if (nested) {
                pattern.lastIndex = candidate.index + nested.index - offset;
                match = pattern.exec(input);
            }
        }
        if (!match) continue;
        match.index += offset;
        candidates.lastIndex = match.index + match[0].length;
        if (!accept(match[0])) continue;
        output += `${text.slice(lastIndex, match.index)} `;
        lastIndex = match.index + match[0].length;
        candidates.lastIndex = lastIndex;
        count += 1;
    }
    return {text: output + text.slice(lastIndex), count};
}

/** 有界名称正则不能漏掉原本会被整体拒绝的超长厂商前缀，避免把内层名称改计为一个名称。 */
function hasOversizedNamePrefix(text: string, start: number, length: number): boolean {
    // 步骤 1：仅当紧邻前导空格时向前扫描连续 ASCII 字母前缀。
    if (text[start - 1] !== ' ') return false;
    const end = start - 1;
    let cursor = end;
    while (cursor > 0 && /[A-Za-z]/u.test(text[cursor - 1]!)) cursor -= 1;

    // 步骤 2：校验总长越界、左边界独立性及首字母后含大写特征。
    if (end - cursor + 1 + length <= MAX_VERSIONED_NAME_LENGTH) return false;
    if (cursor > 0 && LATIN_WORD_CHARACTER_PATTERN.test(text[cursor - 1]!)) return false;
    return /[A-Z]/u.test(text.slice(cursor + 1, end));
}

/** 在带版本名称之后吸收规模（70B）、通用变体词（mini/Pro）和至多一个首字母大写后缀（Sol、Sonnet）。 */
function extendVersionedName(text: string, start: number, end: number): number {
    // 步骤 1：最多向后吸收三段规模、变体词或首字母大写后缀。
    let cursor = end;
    let capitalizedSuffixes = 0;
    for (let taken = 0; taken < 3; taken += 1) {
        const match = /^[-_ ](\d+(?:\.\d+)?[A-Za-z]?|[A-Za-z]+)/u.exec(text.slice(cursor, cursor + MAX_VERSIONED_NAME_LENGTH));
        if (!match) break;
        const token = match[1]!;
        const next = text[cursor + match[0].length];
        if (next !== undefined && LATIN_WORD_CHARACTER_PATTERN.test(next)) break;

        // 步骤 2：校验后缀类别、大写后缀上限与总长度预算。
        const isSize = /^\d+(?:\.\d+)?[BKMTbkmt]$/u.test(token);
        const isVariant = isNameVariantWord(token);
        const isCapitalized = /^[A-Z][a-z]{1,15}$/u.test(token) && !VERSION_SUFFIX_EXCLUDED_WORDS.has(token.toLowerCase());
        if (!isSize && !isVariant && !(isCapitalized && capitalizedSuffixes === 0)) break;
        if (isCapitalized && !isVariant) capitalizedSuffixes += 1;
        if (cursor + match[0].length - start > MAX_VERSIONED_NAME_LENGTH) break;
        cursor += match[0].length;
    }
    return cursor;
}

/** 遮蔽带版本号的产品或模型名称（跳过超长厂商前缀并扩展合法后缀）。 */
function maskVersionedNames(text: string): {text: string; count: number} {
    let count = 0;
    let output = '';
    let lastIndex = 0;
    for (const match of text.matchAll(VERSIONED_NAME_PATTERN)) {
        const start = match.index;
        if (start < lastIndex) continue;
        if (hasOversizedNamePrefix(text, start, match[0].length)) continue;
        const end = extendVersionedName(text, start, start + match[0].length);
        if (end - start > MAX_VERSIONED_NAME_LENGTH) continue;
        output += `${text.slice(lastIndex, start)} `;
        lastIndex = end;
        count += 1;
    }
    return {text: output + text.slice(lastIndex), count};
}

/**
 * 生成识别副本。顺序从结构最强到最弱：先吃掉 URL/路径，再处理名称与编号，防止 URL 中的
 * 版本片段或路径中的文件名被拆成零散字母。副本只用于统计与字符集判断。
 */
export function createLanguageDetectionCopy(value: string): LanguageDetectionCopy {
    // 步骤 1：执行 O(N) 字符位掩码预扫描并按需执行 NFC 规范化。
    const flags = scanTechnicalFlags(value);
    let text = flags & SCAN_NON_ASCII ? value.normalize('NFC') : value;
    if (!(flags & (SCAN_ASCII_LETTER | SCAN_DIGIT | SCAN_TRIGGER_MASK))) {
        return {text, identifiers: 0, versionedNames: 0};
    }

    let identifiers = 0;
    const mask = (input: string, pattern: RegExp, accept: (token: string) => boolean = () => true, candidates?: RegExp, nestedCandidate?: RegExp): string => {
        if (candidates) {
            const masked = maskCandidateTokens(input, candidates, pattern, accept, nestedCandidate);
            identifiers += masked.count;
            return masked.text;
        }
        return input.replace(pattern, (token) => {
            if (!accept(token)) return token;
            identifiers += 1;
            return ' ';
        });
    };

    // 步骤 2：按结构强弱依次遮蔽 URL、邮箱、域名、提及、行内代码、占位符、仓库引用、赋值、单位与中文注音。
    const hasDigitLetter = (flags & (SCAN_DIGIT | SCAN_ASCII_LETTER)) === (SCAN_DIGIT | SCAN_ASCII_LETTER);
    const hasDotLetter = (flags & (SCAN_DOT | SCAN_ASCII_LETTER)) === (SCAN_DOT | SCAN_ASCII_LETTER);
    if (((flags & (SCAN_COLON | SCAN_SLASH)) === (SCAN_COLON | SCAN_SLASH) && text.includes('://'))
        || (hasDotLetter && /www\./iu.test(text))) {
        text = mask(text, URL_PATTERN, undefined, URL_CANDIDATE_PATTERN, URL_NESTED_CANDIDATE_PATTERN);
    }
    if ((flags & (SCAN_AT | SCAN_DOT)) === (SCAN_AT | SCAN_DOT) && EMAIL_DOMAIN_PATTERN.test(text)) {
        text = mask(text, EMAIL_PATTERN, undefined, EMAIL_CANDIDATE_PATTERN);
    }
    if (hasDotLetter && DOMAIN_SUFFIX_PATTERN.test(text)) text = mask(text, DOMAIN_PATTERN, undefined, DOMAIN_CANDIDATE_PATTERN);
    if ((flags & SCAN_AT) && text.includes('@')) text = mask(text, MENTION_PATTERN);
    if (flags & SCAN_BACKTICK) text = mask(text, INLINE_CODE_PATTERN, isStructuredInlineCode);
    if (flags & SCAN_BRACKET) text = mask(text, PLACEHOLDER_PATTERN);
    if ((flags & (SCAN_SLASH | SCAN_HASH | SCAN_DIGIT)) === (SCAN_SLASH | SCAN_HASH | SCAN_DIGIT)) {
        text = mask(text, REPOSITORY_REFERENCE_PATTERN, undefined, REPOSITORY_CANDIDATE_PATTERN);
    }
    if (flags & SCAN_EQUAL) text = mask(text, PARAMETER_ASSIGNMENT_PATTERN, undefined, ASSIGNMENT_CANDIDATE_PATTERN);
    if (hasDigitLetter) text = mask(text, MEASUREMENT_PATTERN);
    if ((flags & (SCAN_SLASH | SCAN_NON_ASCII)) === (SCAN_SLASH | SCAN_NON_ASCII)) {
        text = text.replace(CHINESE_PRONUNCIATION_PATTERN, (_annotation, prefix: string) => {
            identifiers += 1;
            return `${prefix} `;
        });
    }

    // 步骤 3：遮蔽路径、文件名、UUID、哈希、带版本名称、裸版本号、代码调用、CLI 标志与混合编号。
    if ((flags & (SCAN_SLASH | SCAN_BACKSLASH)) && /[\\/][\w.@+-]/u.test(text)) {
        text = mask(text, PATH_PATTERN, (token) => /[\\/].*[\\/]/u.test(token)
            || /^(?:[A-Za-z]:|~|\.{1,2})?[\\/]/u.test(token)
            || /\d/u.test(token)
            || FILE_EXTENSION_SUFFIX_PATTERN.test(token), PATH_CANDIDATE_PATTERN);
    }
    if (hasDotLetter && FILE_SUFFIX_PATTERN.test(text)) text = mask(text, FILE_NAME_PATTERN, undefined, FILE_CANDIDATE_PATTERN);
    if (flags & SCAN_DASH) text = mask(text, UUID_PATTERN);
    if (hasDigitLetter) text = mask(text, HASH_PATTERN);
    const versioned = hasDigitLetter ? maskVersionedNames(text) : {text, count: 0};
    text = versioned.text;
    if ((flags & (SCAN_DIGIT | SCAN_DOT)) === (SCAN_DIGIT | SCAN_DOT)) text = mask(text, VERSION_PATTERN);
    if (flags & (SCAN_DOT | SCAN_PAREN)) text = mask(text, MEMBER_ACCESS_PATTERN);
    if ((flags & (SCAN_UNDERSCORE | SCAN_ASCII_LETTER)) === (SCAN_UNDERSCORE | SCAN_ASCII_LETTER)) text = mask(text, SNAKE_CASE_PATTERN);
    if ((flags & (SCAN_DASH | SCAN_ASCII_LETTER)) === (SCAN_DASH | SCAN_ASCII_LETTER)) text = mask(text, CLI_FLAG_PATTERN);
    if (hasDigitLetter) text = mask(text, ALPHANUMERIC_PATTERN, (token) => VALID_ALPHANUMERIC_TOKEN.test(token));

    // 步骤 4：将三个及以上连续全大写短语还原为小写，防止被当作缩写忽略。
    if (flags & SCAN_UPPER) text = text.replace(UPPERCASE_PHRASE_PATTERN, (phrase) => phrase.toLowerCase());
    return {text, identifiers, versionedNames: versioned.count};
}

/** 判断词形是否为长度受限的全大写缩写（兼容复数尾 s）。 */
export function isAcronymWord(word: string): boolean {
    return word.length - (word.endsWith('s') ? 1 : 0) <= MAX_ACRONYM_LENGTH && /^[A-Z]{2,}s?$/u.test(word);
}

/** 判断词形是否为驼峰或内部大写的混合大小写名称。 */
export function isMixedCaseName(word: string): boolean {
    return word.length <= MAX_MIXED_CASE_NAME_LENGTH
        && /^(?:[A-Z][a-z]*[A-Z][A-Za-z]*|[a-z]+[A-Z][A-Za-z]*)$/u.test(word)
        && !/^[A-Z]+s?$/u.test(word);
}

/**
 * 非 Latin 正文中的 Latin 词角色。名称按一个词计权，格式名不计权，单字母（A 股、Plan B 中的 B）计 1；
 * 普通小写词、首字母大写的普通词及超长缩写都视为正文，使夹带的外语句子保留翻译机会。
 */
export function classifyEmbeddedLatinWord(word: string): {role: EmbeddedLatinWordRole; weight: number} {
    const lower = word.toLowerCase();
    if (FORMAT_WORDS.has(lower)) return {role: 'format', weight: 0};
    if (/^[A-Za-z]$/u.test(word)) return {role: 'letter', weight: 1};
    if (isAcronymWord(word) || isMixedCaseName(word)) return {role: 'name', weight: 2};
    if (word === lower && TECHNICAL_WORDS.has(lower)) return {role: 'name', weight: 2};
    return {role: 'prose', weight: 0};
}
