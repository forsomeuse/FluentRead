/**
 * @file src/core/glossary/tbxParseHelpers.ts
 * 文件职责：提供 ISO 30042 TBX v2/v3 XML 解析与序列化所需的纯节点提取与元信息构建辅助函数。
 * 主要内容：实现布尔值与语言标签解析、头部标题提取、概念条内术语与 termNote 元信息解析、语言节分组、源/目标语言选择以及 TBX 术语备注节点构建。
 * 模块边界：仅依赖 safeXml 与同目录 glossary model，不负责完整文档解析、多语言对分组汇总或 XML 序列化根结构组装。
 */

import {
    xmlAttr,
    xmlChildElements,
    xmlLocalName,
    xmlTextContent,
    type SafeXmlElement,
} from '../xml/safeXml';
import {
    cleanGlossaryText,
    normalizeGlossaryLanguage,
} from './model';

export type TbxVersion = 'v2' | 'v3';

export interface ExtractedTbxTerm {
    readonly text: string;
    readonly caseSensitive: boolean;
    readonly keepOriginal: boolean;
}

export interface ExtractedLangGroup {
    readonly rawLang: string;
    readonly language: string;
    readonly terms: ExtractedTbxTerm[];
}

/** 将 TBX termNote 中的布尔文本（兼容中英文与 0/1）解析为 boolean。 */
function parseTbxBoolean(value: string): boolean {
    return ['true', '1', 'yes', '是'].includes(value.trim().toLowerCase());
}

/** 校验并归一化 TBX `xml:lang` 属性值；无效代码写入错误列表并返回空串。 */
export function parseTbxLanguage(raw: string | undefined, errors: string[], context: string): string {
    // 步骤 1：空值或未指定语言标识（und/auto）视为不限语言。
    const trimmed = (raw ?? '').trim();
    if (!trimmed) return '';
    const lower = trimmed.toLowerCase();
    if (lower === 'und' || lower === 'auto') return '';
    // 步骤 2：归一化语言代码并在非法时登记可读错误。
    const normalized = normalizeGlossaryLanguage(trimmed);
    if (!normalized) {
        errors.push(`${context} 语言代码无效：${trimmed}。`);
        return '';
    }
    return normalized;
}

/** 从 TBX v3 `tbxHeader` 或 v2 `martifHeader` 中提取术语库标题。 */
export function extractHeaderTitle(root: SafeXmlElement, version: TbxVersion): string {
    const header = xmlChildElements(root, version === 'v3' ? 'tbxHeader' : 'martifHeader')[0];
    const fileDesc = header ? xmlChildElements(header, 'fileDesc')[0] : undefined;
    const titleStmt = fileDesc ? xmlChildElements(fileDesc, 'titleStmt')[0] : undefined;
    const titleNode = titleStmt ? xmlChildElements(titleStmt, 'title')[0] : undefined;
    return titleNode ? cleanGlossaryText(xmlTextContent(titleNode)) : '';
}

/** 从单个 `termSec` / `tig` / `ntig` 容器提取术语文本及大小写、保留原文元信息。 */
function extractTermFromContainer(container: SafeXmlElement): ExtractedTbxTerm | null {
    // 步骤 1：兼容 TBX v2 `ntig` 内的 `termGrp` 包裹层定位 `<term>` 节点。
    const termGroup = xmlLocalName(container.name) === 'ntig'
        ? (xmlChildElements(container, 'termGrp')[0] ?? container)
        : container;
    const termElement = xmlChildElements(termGroup, 'term')[0];
    if (!termElement) return null;
    // 步骤 2：汇总同层与外层的 `<termNote>` 标注，解析大小写与保留原文标记。
    const text = xmlTextContent(termElement);
    const notes = [
        ...xmlChildElements(termGroup, 'termNote'),
        ...(termGroup === container ? [] : xmlChildElements(container, 'termNote')),
    ];
    let caseSensitive = false;
    let keepOriginal = false;
    for (const note of notes) {
        const type = (xmlAttr(note, 'type') ?? '').trim().toLowerCase();
        const noteText = xmlTextContent(note).trim();
        if (type === 'casesensitive') {
            caseSensitive = parseTbxBoolean(noteText);
        } else if (type === 'administrativestatus' && noteText.toLowerCase() === 'keeporiginal') {
            keepOriginal = true;
        }
    }
    return {text, caseSensitive, keepOriginal};
}

/** 提取概念条下全部有效语言节及其术语列表。 */
export function extractLangGroups(
    conceptElement: SafeXmlElement,
    version: TbxVersion,
    errors: string[],
    conceptLabel: string,
): ExtractedLangGroup[] {
    // 步骤 1：按 TBX 版本选择语言节标签名与术语容器标签名。
    const langTag = version === 'v3' ? 'langSec' : 'langSet';
    const groups: ExtractedLangGroup[] = [];
    // 步骤 2：遍历每个语言节，解析语言代码并提取有效术语条目。
    for (const langEl of xmlChildElements(conceptElement, langTag)) {
        const rawLang = (xmlAttr(langEl, 'lang') ?? '').trim();
        const language = parseTbxLanguage(rawLang, errors, conceptLabel);
        const containers = version === 'v3'
            ? xmlChildElements(langEl, 'termSec')
            : [...xmlChildElements(langEl, 'tig'), ...xmlChildElements(langEl, 'ntig')];
        const terms: ExtractedTbxTerm[] = [];
        for (const container of containers) {
            const term = extractTermFromContainer(container);
            if (term) terms.push(term);
        }
        if (terms.length > 0) groups.push({rawLang, language, terms});
    }
    return groups;
}

/** 根据首选源/目标语言从概念条的语言节数组中选出源语言节和目标语言节列表。 */
export function selectSourceAndTargets(
    groups: readonly ExtractedLangGroup[],
    preferredSource: string,
    preferredTarget: string,
): {source: ExtractedLangGroup; targets: ExtractedLangGroup[]} {
    // 步骤 1：优先匹配首选源语言，未命中时回退为首个语言节。
    let sourceIndex = 0;
    if (preferredSource) {
        const matched = groups.findIndex((group) => group.language === preferredSource);
        if (matched >= 0) sourceIndex = matched;
    }
    const source = groups[sourceIndex];
    // 步骤 2：排除源语言节后按首选目标语言过滤（无匹配时保留其余全部语言节）。
    let targets = groups.filter((_, index) => index !== sourceIndex);
    if (preferredTarget) {
        const matchedTargets = targets.filter((group) => group.language === preferredTarget);
        if (matchedTargets.length > 0) targets = matchedTargets;
    }
    return {source, targets};
}

/** 构造序列化所需的 `<termNote>` XML 节点列表（区分大小写与保留原文标注）。 */
export function buildTermNotes(caseSensitive: boolean, keepOriginal: boolean): SafeXmlElement[] {
    // 步骤 1：按需添加 caseSensitive 标注。
    const notes: SafeXmlElement[] = [];
    if (caseSensitive) {
        notes.push({
            kind: 'element',
            name: 'termNote',
            attributes: {type: 'caseSensitive'},
            children: [{kind: 'text', value: 'true'}],
        });
    }
    // 步骤 2：按需添加 keepOriginal 标注。
    if (keepOriginal) {
        notes.push({
            kind: 'element',
            name: 'termNote',
            attributes: {type: 'administrativeStatus'},
            children: [{kind: 'text', value: 'keepOriginal'}],
        });
    }
    return notes;
}
