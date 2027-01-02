/**
 * @file src/core/paper-index/citations.ts
 * 文件职责：实现学术论文参考文献区解析、正文数字与作者年份引用抽取，以及 PDF 内部链接落点与文献条目的确定性映射。
 * 主要内容：识别 References/Bibliography/参考文献分节标题，拆分编号式与作者年份式条目并提取作者、年份和标题，解析 [1]、[1, 2]、[1-3] 与 Author et al., 2024 等正文引用，支持按落点页码与纵坐标匹配文献。
 * 模块边界：纯字符串与几何坐标算法，无 DOM、PDF.js 或网络副作用，所有输出受调用方长度与数量预算约束。
 */

import type {PaperAnchor, PaperCitationEntry, PaperLinkInput} from './types';

export interface ParsedBibliographyItem {
    readonly id: string;
    readonly kind: 'citation';
    readonly citeKey: string;
    readonly numericKeys: readonly number[];
    readonly authorYearKeys: readonly string[];
    readonly rawReference: string;
    readonly title?: string;
    readonly authors?: string;
    readonly year?: string;
    readonly targetAnchor: PaperAnchor;
}

export interface InlineCitationMatch {
    readonly label: string;
    readonly start: number;
    readonly end: number;
    readonly numericKeys: readonly number[];
    readonly authorYearKeys: readonly string[];
}

const REFERENCES_HEADING_PATTERN = /^(?:\d+(?:\.\d+)*\.?\s+)?(?:references|bibliography|works\s+cited|literature\s+cited|参考文献)\s*$/iu;
const NUMBERED_ENTRY_PREFIX = /^\s*(?:\[(\d{1,4})\]|(\d{1,4})\.)\s+(.+)$/su;
const YEAR_PATTERN = /\b((?:19|20)\d{2}[a-z]?)\b/u;
const MAX_EXPANDED_RANGE = 20;

/** 判断文本是否为 References/Bibliography/参考文献等文献分节标题。 */
export function isReferencesHeading(text: string): boolean {
    const trimmed = text.trim();
    return trimmed.length > 0 && trimmed.length <= 64 && REFERENCES_HEADING_PATTERN.test(trimmed);
}

/** 将作者姓氏与出版年份归一化为去变音符号的小写引用键。 */
export function normalizeAuthorYearKey(surname: string, year: string): string {
    const cleanSurname = surname
        .normalize('NFKD')
        .replace(/\p{Diacritic}/gu, '')
        .toLowerCase()
        .replace(/[^a-z0-9]/gu, '');
    const cleanYear = year.toLowerCase().replace(/[^0-9a-z]/gu, '');
    return cleanSurname && cleanYear ? `${cleanSurname}:${cleanYear}` : '';
}

/** 压缩多余空白并按字符上限截断参考文献原文。 */
function clampReferenceText(text: string, maxChars: number): string {
    const compact = text.replace(/\s+/gu, ' ').trim();
    return compact.length <= maxChars ? compact : `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** 从单条参考文献正文中提取作者、出版年份、标题及作者年份索引键。 */
function parseReferenceMetadata(body: string): {authors?: string; year?: string; title?: string; authorYearKeys: string[]} {
    // 步骤 1：查找出版年份并据此切分作者与标题候选区间。
    const yearMatch = YEAR_PATTERN.exec(body);
    const year = yearMatch?.[1];
    let authors: string | undefined;
    let title: string | undefined;

    if (yearMatch && yearMatch.index > 0) {
        const beforeYear = body.slice(0, yearMatch.index).replace(/[(\s,.;:]+$/u, '').trim();
        if (beforeYear.length >= 2 && beforeYear.length <= 240) authors = beforeYear;
        const afterYear = body.slice(yearMatch.index + yearMatch[0].length).replace(/^[)\s.,;:]+/u, '').trim();
        const quotedTitle = /^["“]([^"”]{4,240})["”]/u.exec(afterYear)?.[1];
        const sentenceTitle = quotedTitle ?? afterYear.split(/(?<=[.!?])\s+/u)[0]?.replace(/\.$/u, '').trim();
        if (sentenceTitle && sentenceTitle.length >= 4 && sentenceTitle.length <= 260) title = sentenceTitle;
    } else {
        // 步骤 2：缺少年份时按句号分隔回退提取作者与标题段。
        const parts = body.split(/\.\s+/u).map(part => part.trim()).filter(Boolean);
        if (parts.length >= 2) {
            authors = parts[0].slice(0, 240);
            title = parts[1].slice(0, 260);
        }
    }

    // 步骤 3：生成标准化的第一作者姓氏+年份匹配键。
    const authorYearKeys: string[] = [];
    if (year && authors) {
        const firstSurname = extractFirstAuthorSurname(authors);
        const key = normalizeAuthorYearKey(firstSurname, year);
        if (key) authorYearKeys.push(key);
    }

    return {authors, year, title, authorYearKeys};
}

/** 从作者列表中提取第一作者姓氏（兼容 "Surname, A." 与 "First Surname"）。 */
function extractFirstAuthorSurname(authors: string): string {
    // 步骤 1：剥离前导编号并截取第一位作者片段。
    const clean = authors.replace(/^\s*(?:\[\d+\]|\d+\.)\s*/u, '').trim();
    const firstChunk = clean.split(/(?:,\s*and\s+|\s+and\s+|\s*&\s*|;)/iu)[0]!.trim();
    if (!firstChunk) return '';

    // 步骤 2：按逗号与缩写首字母格式判定姓氏所在位置。
    const commaParts = firstChunk.split(',').map(part => part.trim()).filter(Boolean);
    if (commaParts.length >= 2 && /^[A-Z]\.?$/u.test(commaParts[1].split(/\s+/u)[0])) {
        return commaParts[0].split(/\s+/u).at(-1)!;
    }
    const tokens = commaParts[0].split(/\s+/u).filter(token => !/^(?:et|al\.?|jr\.?|sr\.?)$/iu.test(token));
    return tokens.at(-1) ?? '';
}

/** 将参考文献文本块拆分为独立条目，支持 `[1]`、`1.` 编号及作者年份式单条或换行多条。 */
export function parseBibliographyBlock(
    text: string,
    anchor: PaperAnchor,
    maxReferenceChars = 1200,
): ParsedBibliographyItem[] {
    // 步骤 1：过滤过短文本块并按 `[n]` 或 `n.` 编号边界拆分条目。
    const trimmed = text.trim();
    if (!trimmed || trimmed.length < 12) return [];
    const multiNumbered = trimmed.split(/(?=(?:^|\n)\s*\[\d{1,4}\]\s+)/u).map(part => part.trim()).filter(Boolean);
    const chunks = multiNumbered.length > 1
        ? multiNumbered
        : trimmed.split(/\n(?=\s*\d{1,4}\.\s+[A-Z\p{Script=Han}])/u).map(part => part.trim()).filter(Boolean);

    // 步骤 2：逐条解析编号式或作者年份式参考文献元数据。
    const items: ParsedBibliographyItem[] = [];
    for (const chunk of chunks) {
        const rawReference = clampReferenceText(chunk, maxReferenceChars);
        if (rawReference.length < 12) continue;
        const numbered = NUMBERED_ENTRY_PREFIX.exec(rawReference);
        if (numbered) {
            const num = Number(numbered[1] ?? numbered[2]);
            const body = numbered[3].trim();
            const meta = parseReferenceMetadata(body);
            items.push({
                id: `cit:${num}`,
                kind: 'citation',
                citeKey: `[${num}]`,
                numericKeys: [num],
                authorYearKeys: meta.authorYearKeys,
                rawReference,
                title: meta.title,
                authors: meta.authors,
                year: meta.year,
                targetAnchor: anchor,
            });
            continue;
        }
        const meta = parseReferenceMetadata(rawReference);
        if (!meta.authorYearKeys.length) continue;
        const primaryKey = meta.authorYearKeys[0];
        const labelAuthor = extractFirstAuthorSurname(meta.authors!);
        items.push({
            id: `cit:${primaryKey}`,
            kind: 'citation',
            citeKey: `${labelAuthor} et al., ${meta.year}`,
            numericKeys: [],
            authorYearKeys: meta.authorYearKeys,
            rawReference,
            title: meta.title,
            authors: meta.authors,
            year: meta.year,
            targetAnchor: anchor,
        });
    }
    return items;
}

/** 将 `[1, 3-5]` 形式的引用编号字符串展开为有界去重整数数组。 */
function expandNumericList(inside: string): number[] {
    const numbers: number[] = [];
    const seen = new Set<number>();
    // 步骤 1：逐段识别区间写法或单个正整数并按上限展开去重。
    for (const part of inside.split(/\s*[,;]\s*/u)) {
        const range = /^(\d{1,4})\s*[–—-]\s*(\d{1,4})$/u.exec(part.trim());
        if (range) {
            const start = Number(range[1]);
            const end = Number(range[2]);
            if (start >= 1 && end >= start && end - start <= MAX_EXPANDED_RANGE) {
                for (let n = start; n <= end; n += 1) {
                    if (!seen.has(n)) {seen.add(n); numbers.push(n);}
                }
            }
            continue;
        }
        const num = Number(part.trim());
        if (num >= 1 && !seen.has(num)) {seen.add(num); numbers.push(num);}
    }
    return numbers;
}

const NUMERIC_CITATION_PATTERN = /\[(\d{1,4}(?:\s*(?:[,;]|[–—-])\s*\d{1,4})*)\]/gu;
const AUTHOR_YEAR_PAREN_PATTERN = /\(([^()]{4,140}?\b(?:19|20)\d{2}[a-z]?(?:;\s*[^()]{4,140}?\b(?:19|20)\d{2}[a-z]?)*)\)/gu;
const AUTHOR_YEAR_INLINE_PATTERN = /\b([A-Z][A-Za-zÀ-ÖØ-öø-ÿ'-]{1,28}(?:\s+et\s+al\.?|\s+(?:&|and)\s+[A-Z][A-Za-zÀ-ÖØ-öø-ÿ'-]{1,28}))(?:,?\s+|\s*\()((?:19|20)\d{2}[a-z]?)\)?/gu;
const AUTHOR_YEAR_CLAUSE_PATTERN = /([A-Z][A-Za-zÀ-ÖØ-öø-ÿ'-]{1,28})(?:\s+et\s+al\.?|\s+(?:&|and)\s+[A-Z][A-Za-zÀ-ÖØ-öø-ÿ'-]{1,28})?,?\s+((?:19|20)\d{2}[a-z]?)/gu;

/** 从正文句子中抽取数字引用（`[1]`、`[1, 2]`、`[1-3]`）与作者年份引用（`Author et al., 2024`）。 */
export function extractInlineCitations(text: string): InlineCitationMatch[] {
    const matches: InlineCitationMatch[] = [];
    const occupied: Array<{start: number; end: number}> = [];
    const overlapsOccupied = (start: number, end: number) =>
        occupied.some(span => start < span.end && end > span.start);

    // 步骤 1：抽取方括号数字引用并占用字符区间。
    for (const match of text.matchAll(NUMERIC_CITATION_PATTERN)) {
        const numericKeys = expandNumericList(match[1]);
        if (!numericKeys.length) continue;
        const start = match.index;
        const end = start + match[0].length;
        occupied.push({start, end});
        matches.push({label: match[0], start, end, numericKeys, authorYearKeys: []});
    }

    // 步骤 2：抽取圆括号内的单条或分号分隔作者年份引用。
    for (const match of text.matchAll(AUTHOR_YEAR_PAREN_PATTERN)) {
        const start = match.index;
        const end = start + match[0].length;
        const keys: string[] = [];
        for (const clause of match[1].matchAll(AUTHOR_YEAR_CLAUSE_PATTERN)) {
            const key = normalizeAuthorYearKey(clause[1], clause[2]);
            if (!keys.includes(key)) keys.push(key);
        }
        if (!keys.length) continue;
        occupied.push({start, end});
        matches.push({label: match[0], start, end, numericKeys: [], authorYearKeys: keys});
    }

    // 步骤 3：抽取句内非重叠的作者年份引用并按起始偏移排序返回。
    for (const match of text.matchAll(AUTHOR_YEAR_INLINE_PATTERN)) {
        const start = match.index;
        const end = start + match[0].length;
        if (overlapsOccupied(start, end)) continue;
        const surname = match[1].split(/\s+/u)[0];
        const key = normalizeAuthorYearKey(surname, match[2]);
        occupied.push({start, end});
        matches.push({label: match[0], start, end, numericKeys: [], authorYearKeys: [key]});
    }

    return matches.sort((left, right) => left.start - right.start);
}

/** 将 PDF.js 内部 Link 注释的落点页码与纵坐标映射到最近的文献条目（Tier 1 精确通道）。 */
export function matchLinkToBibliography(
    link: PaperLinkInput,
    citations: readonly PaperCitationEntry[],
): PaperCitationEntry | undefined {
    // 步骤 1：筛选落点页码一致的参考文献条目。
    const samePage = citations.filter(entry => entry.targetAnchor?.pageNumber === link.targetPageNumber);
    if (!samePage.length) return undefined;

    // 步骤 2：若链接文本携带明确引用标记，优先按编号或作者年份精确命中。
    if (link.label) {
        const inline = extractInlineCitations(link.label);
        for (const hit of inline) {
            const byNum = samePage.find(entry => hit.numericKeys.some(num => entry.numericKeys.includes(num)));
            if (byNum) return byNum;
            const byAuthor = samePage.find(entry => hit.authorYearKeys.some(key => entry.authorYearKeys.includes(key)));
            if (byAuthor) return byAuthor;
        }
    }

    // 步骤 3：缺失有效纵坐标时返回同页首项，否则按垂直距离阈值挑选最近条目。
    if (link.targetNormY === undefined || !Number.isFinite(link.targetNormY)) return samePage[0];
    let best: PaperCitationEntry | undefined;
    let bestDistance = Infinity;
    for (const entry of samePage) {
        const rect = entry.targetAnchor?.rect;
        if (!rect) continue;
        const distance = link.targetNormY >= rect.y && link.targetNormY <= rect.y + rect.height
            ? 0
            : Math.min(Math.abs(link.targetNormY - rect.y), Math.abs(link.targetNormY - (rect.y + rect.height)));
        if (distance < bestDistance) {
            bestDistance = distance;
            best = entry;
        }
    }
    return bestDistance <= 0.14 ? best : undefined;
}
