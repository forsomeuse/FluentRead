/**
 * @file src/core/archive/archiveTemplate.ts
 * 文件职责：负责双语单文件离线 HTML 归档的零脚本 CSS 样式生成、安全文件名推导与 HTML 文档片段渲染。
 * 主要内容：导出严格零脚本三态切换 CSS（双语对照 / 仅原文 / 仅译文、暗色自适应与打印排版）、`buildArchiveFileName`、`renderSegmentsHtml`、`renderAppendixHtml` 与 `renderArchivePrefixHtml`，所有动态文本均经 HTML 转义并保留换行结构。
 * 模块边界：位于 `src/core/archive` 纯渲染子层，仅生成确定性字符串，不执行 UTF-8 字节装配、清单序列化或 DOM 操作。
 */

import {hasDistinctTranslation} from '@/src/core/translation/result';
import {escapeHtml} from '@/src/shared/text/htmlEscape';
import {
    BILINGUAL_ARCHIVE_MANIFEST_ID,
    BILINGUAL_ARCHIVE_MANIFEST_MIME,
    type ArchiveHighlightItem,
    type ArchiveSegmentRecord,
    type ArchiveViewMode,
} from './manifest';

export interface BilingualArchiveLabels {
    readonly bilingual: string;
    readonly source: string;
    readonly translated: string;
    readonly appendixTitle: string;
    readonly sourceLink: string;
}

export const DEFAULT_ARCHIVE_LABELS: BilingualArchiveLabels = Object.freeze({
    bilingual: '双语对照',
    source: '仅原文',
    translated: '仅译文',
    appendixTitle: '精读批注与生词附录',
    sourceLink: '原始来源',
});

const ARCHIVE_CSP = "default-src 'none'; script-src 'none'; object-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none';";

/** 转义 HTML 文本并将 `\r\n` / `\r` / `\n` 换行统一渲染为 `<br>`。 */
function escapeMultilineHtml(value: string): string {
    return escapeHtml(value).replace(/\r\n?|\n/gu, '<br>');
}

/** 生成零脚本三态切换、纸面阅读排版、亮暗自适应与打印优化的内联 CSS。 */
export function buildZeroScriptArchiveCss(): string {
    // 步骤 1：定义亮暗双主题 CSS 变量、纸面排版与纯 CSS 单选三态切换样式。
    // 步骤 2：声明双语并排栅格、附录卡片、窄屏适配与打印分页规则。
    return `
:root {
  color-scheme: light dark;
  --fr-bg: #f6f7fa;
  --fr-paper: #ffffff;
  --fr-surface: #f7f8fb;
  --fr-ink: #172033;
  --fr-source: #30384a;
  --fr-muted: #5d6678;
  --fr-line: #e7eaf1;
  --fr-accent: #d4235a;
  --fr-accent-soft: #fff0f5;
  --fr-font-sans: Inter, "SF Pro Text", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
  --fr-font-serif: "Noto Serif SC", "Songti SC", Georgia, "Times New Roman", serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --fr-bg: #14171c;
    --fr-paper: #1c2028;
    --fr-surface: #232833;
    --fr-ink: #f1f3f7;
    --fr-source: #d0d7e6;
    --fr-muted: #a5aebf;
    --fr-line: #2f3542;
    --fr-accent: #ff85ab;
    --fr-accent-soft: rgba(244, 101, 144, .16);
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--fr-bg); color: var(--fr-ink); font-family: var(--fr-font-sans); line-height: 1.75; }
.fr-view-radio { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.fr-toolbar { position: sticky; top: 0; z-index: 10; display: flex; flex-wrap: nowrap; align-items: center; justify-content: space-between; gap: 16px; min-height: 54px; padding: 10px 24px; background: var(--fr-paper); border-bottom: 1px solid var(--fr-line); }
.fr-brand { display: flex; align-items: baseline; gap: 10px; flex: 1 1 0; min-width: 0; overflow: hidden; }
.fr-brand strong { flex-shrink: 0; font-size: 14px; font-weight: 700; letter-spacing: -.01em; color: var(--fr-accent); white-space: nowrap; }
.fr-brand span { flex: 1 1 auto; min-width: 0; font-size: 13px; color: var(--fr-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fr-mode-switch { display: inline-flex; flex-shrink: 0; align-items: center; padding: 3px; border: 1px solid var(--fr-line); border-radius: 10px; background: var(--fr-surface); gap: 2px; }
.fr-mode-label { display: inline-flex; align-items: center; height: 28px; padding: 0 12px; border-radius: 7px; font-size: 13px; font-weight: 500; color: var(--fr-muted); white-space: nowrap; cursor: pointer; user-select: none; transition: background-color 140ms ease, color 140ms ease; }
.fr-mode-label:hover { color: var(--fr-ink); }
#fr-mode-bilingual:checked ~ .fr-toolbar label[for="fr-mode-bilingual"],
#fr-mode-source:checked ~ .fr-toolbar label[for="fr-mode-source"],
#fr-mode-translated:checked ~ .fr-toolbar label[for="fr-mode-translated"] {
  background: var(--fr-paper);
  color: var(--fr-accent);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(23, 32, 51, .08);
}
.fr-archive-shell { max-width: 960px; margin: 28px auto 64px; padding: 44px 52px; background: var(--fr-paper); border: 1px solid var(--fr-line); border-radius: 14px; }
.fr-archive-header { padding-bottom: 20px; margin-bottom: 28px; border-bottom: 1px solid var(--fr-line); }
.fr-archive-header h1 { margin: 0 0 10px; font-size: 28px; line-height: 1.3; letter-spacing: -.02em; font-family: var(--fr-font-serif); }
.fr-archive-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; font-size: 13px; font-variant-numeric: tabular-nums; color: var(--fr-muted); }
.fr-archive-meta a { color: var(--fr-accent); text-decoration: underline; text-underline-offset: 3px; }
.fr-seg { margin: 0 0 22px; break-inside: avoid; }
.fr-source { margin: 0; color: var(--fr-source); font-size: 16px; }
.fr-translation { margin: 8px 0 0; padding: 4px 0 4px 14px; border-left: 2.5px solid var(--fr-accent); color: var(--fr-ink); font-size: 16px; font-weight: 500; }
.fr-seg.fr-role-heading .fr-source, .fr-seg.fr-role-heading .fr-translation { font-family: var(--fr-font-serif); font-weight: 700; font-size: 20px; line-height: 1.35; }
.fr-seg.fr-role-quote { padding: 10px 16px; border-radius: 10px; background: var(--fr-surface); }
@media (min-width: 900px) {
  #fr-mode-bilingual:checked ~ .fr-archive-shell { max-width: 1200px; }
  #fr-mode-bilingual:checked ~ .fr-archive-shell .fr-seg.has-translation { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); column-gap: 36px; align-items: start; }
  #fr-mode-bilingual:checked ~ .fr-archive-shell .fr-seg.has-translation .fr-translation { margin-top: 0; border-left: 0; padding-left: 0; }
}
#fr-mode-source:checked ~ .fr-archive-shell .fr-translation,
#fr-mode-source:checked ~ .fr-archive-shell [data-fluent-read-document-translation="true"],
#fr-mode-source:checked ~ .fr-archive-shell .fluentread-translation { display: none !important; }
#fr-mode-translated:checked ~ .fr-archive-shell .fr-seg.has-translation .fr-source { display: none !important; }
.fr-appendix { margin-top: 44px; padding-top: 28px; border-top: 1px solid var(--fr-line); }
.fr-appendix h2 { margin: 0 0 18px; font-size: 18px; line-height: 1.35; letter-spacing: -.01em; }
.fr-appendix-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 14px; }
.fr-appendix-card { padding: 16px 18px; border: 1px solid var(--fr-line); border-left: 3px solid var(--fr-accent); border-radius: 10px; background: var(--fr-surface); break-inside: avoid; page-break-inside: avoid; }
.fr-appendix-quote { margin: 0; font-size: 15px; line-height: 1.65; font-weight: 600; color: var(--fr-ink); }
.fr-appendix-translation { margin: 8px 0 0; color: var(--fr-source); font-size: 14px; line-height: 1.65; }
.fr-appendix-note { margin: 10px 0 0; padding-top: 10px; border-top: 1px solid var(--fr-line); color: var(--fr-muted); font-size: 13px; line-height: 1.6; }
@media (max-width: 680px) {
  .fr-toolbar { gap: 10px; padding: 10px 14px; }
  .fr-mode-label { padding: 0 9px; font-size: 12px; }
  .fr-archive-shell { margin: 12px; padding: 24px 18px; border-radius: 10px; }
}
@media (max-width: 520px) {
  .fr-brand span { display: none; }
}
@media print {
  @page { margin: 16mm 14mm; }
  body { background: #fff !important; color: #111 !important; font-size: 11pt; line-height: 1.65; }
  .fr-toolbar { display: none !important; }
  .fr-archive-shell { max-width: none !important; margin: 0 !important; padding: 0 !important; border: 0 !important; border-radius: 0 !important; box-shadow: none !important; background: #fff !important; }
  .fr-archive-header { margin-bottom: 18px; padding-bottom: 12px; break-after: avoid; page-break-after: avoid; }
  .fr-archive-meta a { color: #111 !important; text-decoration: none; }
  .fr-seg { margin-bottom: 14px; break-inside: avoid; page-break-inside: avoid; }
  .fr-seg.fr-role-heading { break-after: avoid; page-break-after: avoid; }
  .fr-appendix { margin-top: 24px; padding-top: 16px; }
  .fr-appendix-card { background: #fff !important; border-color: #d2d7e2 !important; }
}
`.trim();
}

/** 清洗文档标题并生成跨平台安全的归档下载文件名。 */
export function buildArchiveFileName(title: string): string {
    const cleaned = title
        .trim()
        .replace(/\.[^./\\]+$/u, '')
        .replace(/[<>:"/\\|?*\x00-\x1f]+/gu, '-')
        .replace(/\s+/gu, '-')
        .replace(/-+/gu, '-')
        .replace(/^-|-$/gu, '')
        .slice(0, 80);
    return `${cleaned || 'fluentread-snapshot'}-bilingual-archive.html`;
}

/** 将结构化双语段落列表渲染为带语义角色、页码与 EPUB CFI 属性的 HTML 章节片段。 */
export function renderSegmentsHtml(segments: readonly ArchiveSegmentRecord[]): string {
    return segments.map((segment) => {
        // 步骤 1：判定是否存在有效译文并钳制标题级别至 h1..h6。
        const hasTranslation = Boolean(segment.translation && hasDistinctTranslation(segment.source, segment.translation));
        const roleClass = segment.role ? ` fr-role-${segment.role}` : '';
        const headingLevel = typeof segment.headingLevel === 'number' && Number.isFinite(segment.headingLevel)
            ? Math.min(6, Math.max(1, Math.trunc(segment.headingLevel)))
            : 2;
        const tag = segment.role === 'heading' ? `h${headingLevel}` : 'p';
        const cfiAttr = segment.cfi ? ` data-epub-cfi="${escapeHtml(segment.cfi)}"` : '';
        const pageAttr = segment.pageNumber !== undefined ? ` data-page-number="${segment.pageNumber}"` : '';
        // 步骤 2：转义原文与译文内容并包裹为单段对照容器。
        const sourceHtml = `<${tag} class="fr-source">${escapeMultilineHtml(segment.source)}</${tag}>`;
        const translationHtml = hasTranslation
            ? `<${tag} class="fr-translation fluentread-translation" data-fluent-read-document-translation="true">${escapeMultilineHtml(segment.translation!)}</${tag}>`
            : '';
        return `<section class="fr-seg${roleClass}${hasTranslation ? ' has-translation' : ''}" data-fr-segment-id="${segment.id}"${cfiAttr}${pageAttr}>${sourceHtml}${translationHtml}</section>`;
    }).join('\n');
}

/** 渲染归档文末的精读批注与生词附录卡片列表。 */
export function renderAppendixHtml(highlights: readonly ArchiveHighlightItem[], appendixTitle: string): string {
    if (highlights.length === 0) return '';
    const cards = highlights.map((item) => {
        const translation = item.translation ? `<p class="fr-appendix-translation">${escapeMultilineHtml(item.translation)}</p>` : '';
        const note = item.note ? `<p class="fr-appendix-note">${escapeMultilineHtml(item.note)}</p>` : '';
        return `<li class="fr-appendix-card" data-fr-highlight-kind="${escapeHtml(item.kind)}"><p class="fr-appendix-quote">${escapeMultilineHtml(item.quote)}</p>${translation}${note}</li>`;
    }).join('\n');
    return `<section class="fr-appendix" aria-label="${escapeHtml(appendixTitle)}"><h2>${escapeHtml(appendixTitle)}</h2><ul class="fr-appendix-list">${cards}</ul></section>`;
}

/** 拼装归档 HTML 文档从 doctype 到 manifest `<script>` 起始标签之前的全部前缀文本。 */
export function renderArchivePrefixHtml(options: {
    readonly targetLanguage: string;
    readonly title: string;
    readonly css: string;
    readonly defaultView: ArchiveViewMode;
    readonly labels: BilingualArchiveLabels;
    readonly capturedAt: string;
    readonly safeSourceUrl?: string;
    readonly bodyContent: string;
    readonly appendixHtml: string;
}): string {
    // 步骤 1：按安全来源 URL 准备可选外链标记并拼装文档头与 CSP 策略。
    const {targetLanguage, title, css, defaultView, labels, capturedAt, safeSourceUrl, bodyContent, appendixHtml} = options;
    const sourceLinkHtml = safeSourceUrl
        ? `<a href="${escapeHtml(safeSourceUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(labels.sourceLink)}</a>`
        : '';
    // 步骤 2：组合零脚本单选切换栏、正文与附录区域，结尾停在清单脚本起始标签。
    return [
        '<!doctype html>',
        `<html lang="${escapeHtml(targetLanguage || 'zh-CN')}">`,
        '<head>',
        '<meta charset="utf-8">',
        `<meta http-equiv="Content-Security-Policy" content="${ARCHIVE_CSP}">`,
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        `<title>${escapeHtml(title)}</title>`,
        `<style>${css}</style>`,
        '</head>',
        '<body>',
        `<input class="fr-view-radio" type="radio" name="fr-archive-view" id="fr-mode-bilingual"${defaultView === 'bilingual' ? ' checked' : ''}>`,
        `<input class="fr-view-radio" type="radio" name="fr-archive-view" id="fr-mode-source"${defaultView === 'source' ? ' checked' : ''}>`,
        `<input class="fr-view-radio" type="radio" name="fr-archive-view" id="fr-mode-translated"${defaultView === 'translated' ? ' checked' : ''}>`,
        '<header class="fr-toolbar">',
        `<div class="fr-brand"><strong>FluentRead</strong><span title="${escapeHtml(title)}">${escapeHtml(title)}</span></div>`,
        '<div class="fr-mode-switch" role="radiogroup">',
        `<label class="fr-mode-label" for="fr-mode-bilingual">${escapeHtml(labels.bilingual)}</label>`,
        `<label class="fr-mode-label" for="fr-mode-source">${escapeHtml(labels.source)}</label>`,
        `<label class="fr-mode-label" for="fr-mode-translated">${escapeHtml(labels.translated)}</label>`,
        '</div>',
        '</header>',
        '<main class="fr-archive-shell">',
        '<div class="fr-archive-header">',
        `<h1>${escapeHtml(title)}</h1>`,
        `<div class="fr-archive-meta"><span>${escapeHtml(capturedAt)}</span>${sourceLinkHtml}</div>`,
        '</div>',
        `<article class="fr-archive-body">${bodyContent}</article>`,
        appendixHtml,
        '</main>',
        `<script type="${BILINGUAL_ARCHIVE_MANIFEST_MIME}" id="${BILINGUAL_ARCHIVE_MANIFEST_ID}">`,
    ].join('\n');
}
