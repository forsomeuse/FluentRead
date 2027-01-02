/**
 * @file src/core/archive/bilingualHtmlArchiver.ts
 * 文件职责：Clean-Room 独立实现零脚本双语单文件 HTML 归档生成器与无损回导解析器，不依赖任何 AGPL 第三方归档代码。
 * 主要内容：编排 `htmlSanitizer.ts` 的主动 HTML 净化与 `archiveTemplate.ts` 的零脚本 CSS/片段渲染，按单遍原生 UTF-8 编码装配归档字节并回填精确 `totalBytes`，提供 `buildBilingualArchiveHtml`、`buildBilingualArchiveBytes` 与 `parseBilingualArchiveHtml` 闭环接口。
 * 模块边界：本文件属于 core 纯算法层，仅执行纯字符串与 UTF-8 字节转换，不发起网络请求、不访问 DOM 或浏览器扩展 API；外部资源抓取消毒由 feature 后台 assetFetcher 负责。
 */

import {
    buildArchiveFileName,
    buildZeroScriptArchiveCss,
    DEFAULT_ARCHIVE_LABELS,
    renderAppendixHtml,
    renderArchivePrefixHtml,
    renderSegmentsHtml,
    type BilingualArchiveLabels,
} from './archiveTemplate';
import {stripActiveArchiveHtml} from './htmlSanitizer';
import {
    BILINGUAL_ARCHIVE_MANIFEST_MIME,
    BILINGUAL_ARCHIVE_MANIFEST_VERSION,
    parseArchiveManifestJson,
    sanitizeArchiveSourceUrl,
    serializeArchiveManifestJson,
    type ArchiveHighlightItem,
    type ArchiveSegmentRecord,
    type ArchiveSkippedAssetRecord,
    type ArchiveSourceKind,
    type ArchiveViewMode,
    type BilingualArchiveManifestV1,
} from './manifest';

export {
    buildZeroScriptArchiveCss,
    DEFAULT_ARCHIVE_LABELS,
    stripActiveArchiveHtml,
    type BilingualArchiveLabels,
};

export interface BuildBilingualArchiveInput {
    readonly title: string;
    readonly sourceUrl?: string;
    readonly sourceKind: ArchiveSourceKind;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly generatorVersion: string;
    readonly capturedAt?: string;
    readonly defaultView?: ArchiveViewMode;
    readonly includeAppendix?: boolean;
    readonly segments: readonly ArchiveSegmentRecord[];
    readonly bodyHtml?: string;
    readonly highlights?: readonly ArchiveHighlightItem[];
    readonly personalCorrectionCount?: number;
    readonly inlinedAssets?: number;
    readonly skippedAssets?: readonly ArchiveSkippedAssetRecord[];
    readonly truncated?: boolean;
    readonly labels?: Partial<BilingualArchiveLabels>;
}

export interface BuildBilingualArchiveResult {
    readonly html: string;
    readonly bytes: Uint8Array;
    readonly manifest: BilingualArchiveManifestV1;
    readonly fileName: string;
}

export interface ParsedBilingualArchive {
    readonly manifest: BilingualArchiveManifestV1;
    readonly segments: readonly ArchiveSegmentRecord[];
    readonly translations: readonly string[];
    readonly highlights: readonly ArchiveHighlightItem[];
}

const sharedUtf8Encoder = new TextEncoder();
const ARCHIVE_SUFFIX_HTML = '</script>\n</body>\n</html>';
const ARCHIVE_SUFFIX_BYTES = sharedUtf8Encoder.encode(ARCHIVE_SUFFIX_HTML);

/** 仅按 1 遍原生 UTF-8 编码拼接归档字节与回填总字节数，避免大归档二次渲染与二次整文编码。 */
function assembleArchiveOutput(
    prefixHtml: string,
    draftManifestJson: string,
    includeHtml: boolean,
): {readonly html: string; readonly bytes: Uint8Array; readonly totalBytes: number} {
    // 步骤 1：编码文档前缀与草案清单，并通过不动点迭代计算包含数字位数后的精确总字节数。
    const prefixBytes = sharedUtf8Encoder.encode(prefixHtml);
    const draftManifestBytes = sharedUtf8Encoder.encode(draftManifestJson);
    const totalBytesToken = '"totalBytes":0';
    const tokenIndex = draftManifestJson.lastIndexOf(totalBytesToken);
    const tokenPrefixLen = '"totalBytes":'.length;
    // "totalBytes":0 占用 1 字节的 '0'；通过不动点计算回填实际位数后的精确总字节数。
    const baseBytes = prefixBytes.byteLength + draftManifestBytes.byteLength + ARCHIVE_SUFFIX_BYTES.byteLength - 1;
    let totalBytes = baseBytes + String(baseBytes).length;
    while (baseBytes + String(totalBytes).length !== totalBytes) {
        totalBytes = baseBytes + String(totalBytes).length;
    }
    const totalBytesText = String(totalBytes);
    // 步骤 2：按需拼接完整 HTML 字符串，同时基于纯 ASCII 尾部偏移零拷贝切分 UTF-8 清单字节。
    const html = includeHtml
        ? `${prefixHtml}${draftManifestJson.slice(0, tokenIndex + tokenPrefixLen)}${totalBytesText}${draftManifestJson.slice(tokenIndex + totalBytesToken.length)}${ARCHIVE_SUFFIX_HTML}`
        : '';

    const tailLength = draftManifestJson.length - tokenIndex;
    const tokenByteOffset = draftManifestBytes.byteLength - tailLength;
    const manifestHead = draftManifestBytes.subarray(0, tokenByteOffset + tokenPrefixLen);
    const manifestTail = draftManifestBytes.subarray(tokenByteOffset + totalBytesToken.length);
    const totalBytesAscii = sharedUtf8Encoder.encode(totalBytesText);

    // 步骤 3：一次性分配最终 Uint8Array 并顺序写入五段内容。
    const bytes = new Uint8Array(
        prefixBytes.byteLength + manifestHead.byteLength + totalBytesAscii.byteLength + manifestTail.byteLength + ARCHIVE_SUFFIX_BYTES.byteLength,
    );
    let offset = 0;
    bytes.set(prefixBytes, offset);
    offset += prefixBytes.byteLength;
    bytes.set(manifestHead, offset);
    offset += manifestHead.byteLength;
    bytes.set(totalBytesAscii, offset);
    offset += totalBytesAscii.byteLength;
    bytes.set(manifestTail, offset);
    offset += manifestTail.byteLength;
    bytes.set(ARCHIVE_SUFFIX_BYTES, offset);
    return {html, bytes, totalBytes};
}

/** 内部统一归档构建管线：按需生成完整 HTML 字符串或仅输出 UTF-8 字节流。 */
function buildBilingualArchiveInternal(input: BuildBilingualArchiveInput, includeHtml: boolean): BuildBilingualArchiveResult {
    // 步骤 1：归一化选项默认值、安全来源 URL 与展示标签。
    const defaultView: ArchiveViewMode = input.defaultView ?? 'bilingual';
    const capturedAt = input.capturedAt ?? new Date().toISOString();
    const safeSourceUrl = sanitizeArchiveSourceUrl(input.sourceUrl);
    const highlights = input.highlights ?? [];
    const includeAppendix = input.includeAppendix ?? highlights.length > 0;
    const skippedAssetList = input.skippedAssets ?? [];
    const labels: BilingualArchiveLabels = {...DEFAULT_ARCHIVE_LABELS, ...input.labels};
    const title = input.title.trim() || 'FluentRead Bilingual Archive';
    // 步骤 2：净化外部 HTML 或渲染结构化双语段落与批注附录，组装基础清单对象。
    const bodyContent = input.bodyHtml !== undefined
        ? stripActiveArchiveHtml(input.bodyHtml)
        : renderSegmentsHtml(input.segments);
    const appendixHtml = includeAppendix ? renderAppendixHtml(highlights, labels.appendixTitle) : '';
    const css = buildZeroScriptArchiveCss();

    const baseManifest: BilingualArchiveManifestV1 = {
        schemaVersion: BILINGUAL_ARCHIVE_MANIFEST_VERSION,
        generator: 'FluentRead',
        generatorVersion: input.generatorVersion,
        capturedAt,
        ...(safeSourceUrl !== undefined ? {sourceUrl: safeSourceUrl} : {}),
        title,
        sourceKind: input.sourceKind,
        sourceLanguage: input.sourceLanguage,
        targetLanguage: input.targetLanguage,
        defaultView,
        includeAppendix,
        segments: input.segments,
        highlights,
        personalCorrectionCount: Math.max(0, Math.floor(input.personalCorrectionCount ?? 0)),
        skippedAssetList,
        stats: {
            inlinedAssets: Math.max(0, Math.floor(input.inlinedAssets ?? 0)),
            skippedAssets: skippedAssetList.length,
            totalBytes: 0,
            truncated: input.truncated === true,
        },
    };

    // 步骤 3：渲染前缀并单遍装配 HTML/字节及回填最终总字节数。
    const prefixHtml = renderArchivePrefixHtml({
        targetLanguage: input.targetLanguage,
        title,
        css,
        defaultView,
        labels,
        capturedAt,
        safeSourceUrl,
        bodyContent,
        appendixHtml,
    });
    const draftManifestJson = serializeArchiveManifestJson(baseManifest);
    const {html, bytes, totalBytes} = assembleArchiveOutput(prefixHtml, draftManifestJson, includeHtml);

    return {
        html,
        bytes,
        manifest: {
            ...baseManifest,
            stats: {
                ...baseManifest.stats,
                totalBytes,
            },
        },
        fileName: buildArchiveFileName(title),
    };
}

/**
 * 构建自包含、零脚本、纯 CSS 三态切换的双语单文件 HTML 归档快照，
 * 并内嵌经严格 `<`/`>`/`\u2028`/`\u2029` 转义的 `application/vnd.fluentread.archive+json` 清单。
 */
export function buildBilingualArchiveHtml(input: BuildBilingualArchiveInput): BuildBilingualArchiveResult {
    return buildBilingualArchiveInternal(input, true);
}

/** 仅生成归档 UTF-8 字节与清单，跳过未使用的完整 HTML 字符串拼接以降低大文档内存峰值。 */
export function buildBilingualArchiveBytes(input: BuildBilingualArchiveInput): Omit<BuildBilingualArchiveResult, 'html'> {
    const {html: _unused, ...result} = buildBilingualArchiveInternal(input, false);
    return result;
}

const MANIFEST_TAG_RE = /<script\b[^>]*type=["']application\/vnd\.fluentread\.archive\+json["'][^>]*>([\s\S]*?)<\/script>/iu;

/** 从 FluentRead 双语单文件 HTML 归档中无损解析清单、段落原文、译文与批注记录。 */
export function parseBilingualArchiveHtml(html: string): ParsedBilingualArchive | null {
    // 步骤 1：快速特征嗅探并正则提取嵌入清单脚本标签正文。
    if (typeof html !== 'string' || !html.includes(BILINGUAL_ARCHIVE_MANIFEST_MIME)) return null;
    const match = MANIFEST_TAG_RE.exec(html);
    if (!match) return null;
    // 步骤 2：执行严格清单 schema 校验并展开平行译文数组。
    const manifest = parseArchiveManifestJson(match[1]!);
    if (!manifest) return null;
    const translations = manifest.segments.map(segment => segment.translation ?? '');
    return {
        manifest,
        segments: manifest.segments,
        translations,
        highlights: manifest.highlights,
    };
}
