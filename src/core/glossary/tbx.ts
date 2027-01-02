/**
 * @file src/core/glossary/tbx.ts
 * 文件职责：实现 ISO 30042 标准 TBX v2（martif）与 TBX v3（tbx）术语库的双向解析与序列化，无缝融入 FluentRead 术语库导入导出模型。
 * 主要内容：基于防 XXE 的安全 XML 解析器与 tbxParseHelpers 辅助函数读取 TBX v2/v3 概念条并按语言对分组，保留原文条目，并将 GlossaryLibrary 稳定序列化为可互通且精确回导的标准 TBX XML。
 * 模块边界：位于 src/core/glossary 纯领域层，仅依赖 safeXml、tbxParseHelpers 与同目录 glossary model，不接触文件系统、UI 组件或翻译网络。
 */

import {
    parseSafeXml,
    SafeXmlError,
    serializeSafeXml,
    xmlAttr,
    xmlChildElements,
    xmlLocalName,
    type SafeXmlElement,
} from '../xml/safeXml';
import {
    GLOSSARY_LIMITS,
    normalizeGlossaryLanguage,
    type GlossaryLibrary,
} from './model';
import {
    buildTermNotes,
    extractHeaderTitle,
    extractLangGroups,
    parseTbxLanguage,
    selectSourceAndTargets,
    type TbxVersion,
} from './tbxParseHelpers';

export type {TbxVersion} from './tbxParseHelpers';

export interface TbxParsedEntry {
    readonly source: string;
    readonly target: string;
    readonly caseSensitive: boolean;
}

export interface TbxParsedLibrary {
    readonly name: string;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly entries: TbxParsedEntry[];
}

export interface TbxParseResult {
    readonly version: TbxVersion | 'unknown';
    readonly libraries: TbxParsedLibrary[];
    readonly warnings: string[];
    readonly errors: string[];
    readonly totalEntries: number;
}

export interface ParseTbxGlossaryOptions {
    readonly sourceLanguage?: string;
    readonly targetLanguage?: string;
}

export interface SerializeTbxGlossaryOptions {
    readonly version?: TbxVersion;
}

/** 解析 TBX v2/v3 XML 文本并按语言对分组生成可供导入校验的术语库列表。 */
export function parseTbxGlossary(xmlText: string, options: ParseTbxGlossaryOptions = {}): TbxParseResult {
    // 步骤 1：使用防 XXE 安全解析器解析 XML 文本并识别 TBX 版本与根元素。
    const warnings: string[] = [];
    const errors: string[] = [];
    let root: SafeXmlElement;
    try {
        root = parseSafeXml(xmlText, {maxBytes: GLOSSARY_LIMITS.importBytes});
    } catch (error) {
        return {version: 'unknown', libraries: [], warnings, errors: [(error as SafeXmlError).message], totalEntries: 0};
    }

    const rootLocal = xmlLocalName(root.name);
    let version: TbxVersion;
    if (rootLocal === 'tbx') version = 'v3';
    else if (rootLocal === 'martif') version = 'v2';
    else {
        errors.push(`不支持的 TBX 根元素 <${root.name}>，预期 <tbx> 或 <martif>。`);
        return {version: 'unknown', libraries: [], warnings, errors, totalEntries: 0};
    }

    // 步骤 2：定位 `<body>` 节点并解析标题、默认源/目标语言与概念条集合。
    const body = xmlChildElements(root, 'text').flatMap((textNode) => xmlChildElements(textNode, 'body'))[0];
    if (!body) {
        errors.push('TBX 文件缺少 <body> 术语主体节点。');
        return {version, libraries: [], warnings, errors, totalEntries: 0};
    }

    const baseName = extractHeaderTitle(root, version) || '导入的术语库';
    const rootDefaultSource = parseTbxLanguage(xmlAttr(root, 'lang'), errors, 'TBX 根元素');
    const preferredSource = options.sourceLanguage ? normalizeGlossaryLanguage(options.sourceLanguage) : rootDefaultSource;
    const preferredTarget = options.targetLanguage ? normalizeGlossaryLanguage(options.targetLanguage) : '';
    const conceptTag = version === 'v3' ? 'conceptEntry' : 'termEntry';
    const concepts = xmlChildElements(body, conceptTag);
    const grouped = new Map<string, TbxParsedLibrary>();
    let totalEntries = 0;

    // 步骤 3：遍历概念条提取语言节，按语言对分组生成词条（支持单语言保留原文项）。
    concepts.forEach((concept, index) => {
        const label = `第 ${index + 1} 个概念条`;
        const langGroups = extractLangGroups(concept, version, errors, label);
        if (langGroups.length === 0) {
            warnings.push(`${label} 不包含有效术语节点，已跳过。`);
            return;
        }
        const {source, targets} = selectSourceAndTargets(langGroups, preferredSource, preferredTarget);
        if (targets.length === 0) {
            const keepItems = source.terms.filter((term) => term.keepOriginal);
            if (keepItems.length === 0) {
                warnings.push(`${label} 仅包含单一语言节，无法形成源译词对，已跳过。`);
                return;
            }
            const key = `${source.language}:`;
            let targetLibrary = grouped.get(key);
            if (!targetLibrary) {
                targetLibrary = {name: baseName, sourceLanguage: source.language, targetLanguage: '', entries: []};
                grouped.set(key, targetLibrary);
            }
            for (const item of keepItems) {
                totalEntries += 1;
                targetLibrary.entries.push({source: item.text, target: '', caseSensitive: item.caseSensitive});
            }
            return;
        }

        for (const targetGroup of targets) {
            const primaryTarget = targetGroup.terms[0];
            const key = `${source.language}:${targetGroup.language}`;
            let targetLibrary = grouped.get(key);
            if (!targetLibrary) {
                targetLibrary = {
                    name: baseName,
                    sourceLanguage: source.language,
                    targetLanguage: targetGroup.language,
                    entries: [],
                };
                grouped.set(key, targetLibrary);
            }
            for (const sourceTerm of source.terms) {
                totalEntries += 1;
                targetLibrary.entries.push({
                    source: sourceTerm.text,
                    target: primaryTarget.text,
                    caseSensitive: sourceTerm.caseSensitive || primaryTarget.caseSensitive,
                });
            }
        }
    });

    // 步骤 4：多语言对拆分时附带目标语言后缀与提示警告。
    const libraries = [...grouped.values()].map((library) => (
        grouped.size > 1 && library.targetLanguage
            ? {...library, name: `${library.name} (${library.targetLanguage})`}
            : library
    ));
    if (libraries.length > 1) {
        warnings.push(`已按语言分成 ${libraries.length} 个术语库，请分别确认适用语言。`);
    }

    return {version, libraries, warnings, errors, totalEntries};
}

/** 将术语库序列化为标准 TBX v3（默认）或 TBX v2 XML 字符串。 */
export function serializeGlossaryToTbx(library: GlossaryLibrary, options: SerializeTbxGlossaryOptions = {}): string {
    // 步骤 1：根据目标 TBX 版本确定概念、语言节、术语容器与头部标签名。
    const version = options.version ?? 'v3';
    const srcLang = library.sourceLanguage || 'und';
    const tgtLang = library.targetLanguage || 'und';
    const conceptTag = version === 'v3' ? 'conceptEntry' : 'termEntry';
    const langTag = version === 'v3' ? 'langSec' : 'langSet';
    const termContainerTag = version === 'v3' ? 'termSec' : 'tig';
    const headerTag = version === 'v3' ? 'tbxHeader' : 'martifHeader';

    // 步骤 2：将每条术语转换为 `<conceptEntry>` / `<termEntry>` 节点。
    const concepts: SafeXmlElement[] = library.entries.map((entry, index) => {
        const keepOriginal = entry.target === '';
        const sourceTerm: SafeXmlElement = {
            kind: 'element',
            name: termContainerTag,
            attributes: {},
            children: [
                {kind: 'element', name: 'term', attributes: {}, children: [{kind: 'text', value: entry.source}]},
                ...buildTermNotes(entry.caseSensitive, keepOriginal && !library.targetLanguage),
            ],
        };
        const langChildren: SafeXmlElement[] = [
            {kind: 'element', name: langTag, attributes: {'xml:lang': srcLang}, children: [sourceTerm]},
        ];
        if (!keepOriginal || library.targetLanguage) {
            const targetTerm: SafeXmlElement = {
                kind: 'element',
                name: termContainerTag,
                attributes: {},
                children: [
                    {
                        kind: 'element',
                        name: 'term',
                        attributes: {},
                        children: entry.target ? [{kind: 'text', value: entry.target}] : [],
                    },
                ],
            };
            langChildren.push({
                kind: 'element',
                name: langTag,
                attributes: {'xml:lang': tgtLang},
                children: [targetTerm],
            });
        }
        return {
            kind: 'element',
            name: conceptTag,
            attributes: {id: `c-${index + 1}`},
            children: langChildren,
        };
    });

    // 步骤 3：组装文件头、主体与根节点并调用安全 XML 序列化输出。
    const header: SafeXmlElement = {
        kind: 'element',
        name: headerTag,
        attributes: {},
        children: [
            {
                kind: 'element',
                name: 'fileDesc',
                attributes: {},
                children: [
                    {
                        kind: 'element',
                        name: 'titleStmt',
                        attributes: {},
                        children: [
                            {kind: 'element', name: 'title', attributes: {}, children: [{kind: 'text', value: library.name}]},
                        ],
                    },
                    {
                        kind: 'element',
                        name: 'sourceDesc',
                        attributes: {},
                        children: [
                            {kind: 'element', name: 'p', attributes: {}, children: [{kind: 'text', value: 'Exported by FluentRead'}]},
                        ],
                    },
                ],
            },
        ],
    };

    const bodyNode: SafeXmlElement = {
        kind: 'element',
        name: 'text',
        attributes: {},
        children: [{kind: 'element', name: 'body', attributes: {}, children: concepts}],
    };

    const root: SafeXmlElement = version === 'v3'
        ? {
            kind: 'element',
            name: 'tbx',
            attributes: {
                style: 'dca',
                type: 'TBX-Core',
                'xml:lang': srcLang,
                xmlns: 'urn:iso:std:iso:30042:ed-2',
            },
            children: [header, bodyNode],
        }
        : {
            kind: 'element',
            name: 'martif',
            attributes: {type: 'TBX', 'xml:lang': srcLang},
            children: [header, bodyNode],
        };

    return serializeSafeXml(root, {declaration: true, indent: '  '});
}
