/**
 * @file src/core/site-adaptation/snapshotRedaction.ts
 * 文件职责：为站点适配诊断快照提供 URL 路径清洗、六类 PII 隐私脱敏与结构化假文占位转换算法。
 * 主要内容：封装基于 `core/privacy` 检测与掩码格式的文本脱敏器、`sanitizeSnapshotUrl`（剥离 query/hash 并占位替换 UUID、句柄、长数字、不透明令牌与 PII 片段）、等长 CJK/拉丁假文填充与 `pii-masked-only` / `structural-lorem` 两种文本脱敏模式。
 * 模块边界：位于 `src/core/site-adaptation` 纯算法层，不访问 DOM 节点、浏览器全局对象或网络，仅处理字符串并返回脱敏结果。
 */

import {createPrivacyDetector} from '@/src/core/privacy/detect';
import {formatPrivacyMaskedDisplay, type PrivacyMaskedCategory} from '@/src/core/privacy/maskDisplay';
import {PRIVACY_CATEGORIES} from '@/src/core/privacy/policy';

export type SnapshotTextMode = 'structural-lorem' | 'pii-masked-only';

export const SNAPSHOT_MAX_TEXT_CHUNK_LENGTH = 2048;

export interface DomSnapshotRedactionSummary {
    piiHits: number;
    piiByCategory: Partial<Record<PrivacyMaskedCategory, number>>;
    droppedAttributes: number;
    truncatedNodes: number;
    urlSegmentsRedacted: number;
}

export interface SanitizedUrlResult {
    sanitizedOrigin: string;
    sanitizedPathname: string;
    redactedSegments: number;
}

export type SnapshotTextRedactor = (raw: string) => {text: string; hadPii: boolean};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const LONG_DIGITS_RE = /^\d{5,}$/u;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{24,}$/u;
const HANDLE_SEGMENT_RE = /^@[\p{L}\p{N}._-]{1,64}$/u;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const FULL_PRIVACY_POLICY = Object.freeze({
    enabled: true,
    mode: 'mask' as const,
    categories: [...PRIVACY_CATEGORIES],
});

const LATIN_LOREM = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ';
const CJK_LOREM = '示例正文片段，用于复现当前站点的双语翻译排版与节点保护边界。';

/** 创建带统计累加的六类隐私与自定义词脱敏函数，并限制单次文本处理长度。 */
export function createSnapshotRedactor(
    customTerms: readonly string[],
    summary: DomSnapshotRedactionSummary,
): SnapshotTextRedactor {
    // 步骤 1：构造覆盖全部隐私类别及用户自定义词的检测器。
    const detect = createPrivacyDetector(FULL_PRIVACY_POLICY, customTerms);
    return (raw: string): {text: string; hadPii: boolean} => {
        if (!raw) return {text: '', hadPii: false};
        const bounded = raw.length > SNAPSHOT_MAX_TEXT_CHUNK_LENGTH
            ? raw.slice(0, SNAPSHOT_MAX_TEXT_CHUNK_LENGTH)
            : raw;
        // 步骤 2：无敏感命中时直接返回截断文本，否则逐段替换为掩码并累加分类计数。
        const spans = detect(bounded);
        if (spans.length === 0) return {text: bounded, hadPii: false};
        let cursor = 0;
        let output = '';
        for (const span of spans) {
            output += bounded.slice(cursor, span.start);
            output += formatPrivacyMaskedDisplay(bounded.slice(span.start, span.end), span.category);
            cursor = span.end;
            summary.piiHits += 1;
            summary.piiByCategory[span.category] = (summary.piiByCategory[span.category] ?? 0) + 1;
        }
        output += bounded.slice(cursor);
        return {text: output, hadPii: true};
    };
}

/** 对 URL 路径逐段解码并脱敏 UUID、句柄、长数字、不透明令牌与含 PII 的片段。 */
export function sanitizeSnapshotPathname(
    pathname: string,
    redact: SnapshotTextRedactor,
): {pathname: string; redactedSegments: number} {
    // 步骤 1：按斜杠切分路径段并尽力执行百分号解码。
    const rawSegments = pathname.split('/');
    let redactedSegments = 0;
    const cleaned = rawSegments.map((segment) => {
        if (!segment) return '';
        let decoded = segment;
        try {
            decoded = decodeURIComponent(segment);
        } catch {
            // 保留原始片段继续做敏感信息检测
        }
        // 步骤 2：依次匹配 UUID、@句柄、长数字/令牌以及通用 PII 特征并替换占位符。
        if (UUID_RE.test(decoded)) {
            redactedSegments += 1;
            return ':uuid';
        }
        if (HANDLE_SEGMENT_RE.test(decoded)) {
            redactedSegments += 1;
            return ':@handle';
        }
        if (LONG_DIGITS_RE.test(decoded) || OPAQUE_TOKEN_RE.test(decoded)) {
            redactedSegments += 1;
            return ':id';
        }
        const checked = redact(decoded);
        if (checked.hadPii) {
            redactedSegments += 1;
            return ':redacted';
        }
        return decoded.length > 48 ? `${decoded.slice(0, 48)}...` : decoded;
    });
    return {
        pathname: cleaned.join('/'),
        redactedSegments,
    };
}

/** 清洗 URL：剥离 query/hash，拦截非 http(s) 协议路径泄漏，并对路径中的 UUID/长数字/句柄/敏感段占位替换。 */
export function sanitizeSnapshotUrl(rawUrl: string, customTerms: readonly string[] = []): SanitizedUrlResult {
    // 步骤 1：初始化局部脱敏器并解析输入 URL；非法地址返回安全占位。
    const summary: DomSnapshotRedactionSummary = {
        piiHits: 0,
        piiByCategory: {},
        droppedAttributes: 0,
        truncatedNodes: 0,
        urlSegmentsRedacted: 0,
    };
    const redact = createSnapshotRedactor(customTerms, summary);
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return {sanitizedOrigin: 'unknown', sanitizedPathname: '/', redactedSegments: 0};
    }
    // 步骤 2：非 http(s) 协议仅保留协议名，不泄漏本地路径或内部地址。
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {
            sanitizedOrigin: parsed.protocol.replace(/:$/u, ''),
            sanitizedPathname: '/',
            redactedSegments: parsed.pathname && parsed.pathname !== '/' ? 1 : 0,
        };
    }
    // 步骤 3：清洗路径段并把剥离的查询串/哈希计入脱敏总数。
    const pathResult = sanitizeSnapshotPathname(parsed.pathname, redact);
    const strippedQueryOrHash = (parsed.search ? 1 : 0) + (parsed.hash ? 1 : 0);
    return {
        sanitizedOrigin: parsed.origin,
        sanitizedPathname: pathResult.pathname,
        redactedSegments: pathResult.redactedSegments + strippedQueryOrHash,
    };
}

/** 生成与原文本字符长度与首尾空白对齐的 CJK 或拉丁占位假文。 */
function buildLengthMatchedPlaceholder(sample: string): string {
    // 步骤 1：保留纯空白与账号句柄专用占位格式。
    const trimmed = sample.trim();
    if (!trimmed) return sample;
    if (HANDLE_SEGMENT_RE.test(trimmed)) return sample.replace(trimmed, '@user_handle');
    // 步骤 2：按文字系统循环拼接示例语料并按 Unicode 码点截取目标长度。
    const source = CJK_CHAR_RE.test(trimmed) ? CJK_LOREM : LATIN_LOREM;
    const targetChars = Array.from(trimmed).length;
    let built = '';
    while (Array.from(built).length < targetChars) {
        built += source;
    }
    const replacement = Array.from(built).slice(0, targetChars).join('').trimEnd();
    const leading = sample.match(/^\s*/u)![0];
    const trailing = sample.match(/\s*$/u)![0];
    return `${leading}${replacement}${trailing}`;
}

/** 按指定脱敏模式和代码块上下文转换单个文本节点内容。 */
export function transformSnapshotTextNode(
    raw: string,
    mode: SnapshotTextMode,
    insideCode: boolean,
    redact: SnapshotTextRedactor,
): string {
    // 步骤 1：先执行 PII 掩码替换；仅掩码模式直接返回脱敏结果。
    const redacted = redact(raw);
    if (mode === 'pii-masked-only') return redacted.text;
    // 步骤 2：假文模式下代码节点统一占位，混合文本保留 `*` 掩码片段并替换其余明文。
    if (insideCode) return 'CODE_TOKEN';
    if (redacted.hadPii) {
        return redacted.text
            .split(/(\S*\*\S*)/gu)
            .map((part) => (!part || part.includes('*') ? part : buildLengthMatchedPlaceholder(part)))
            .join('');
    }
    return buildLengthMatchedPlaceholder(redacted.text);
}
