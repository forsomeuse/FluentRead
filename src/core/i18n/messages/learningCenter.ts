/**
 * @file src/core/i18n/messages/learningCenter.ts
 * 文件职责：提供学习中心（收藏与复习、阅读材料、阅读记录、学习笔记及壳层工具栏）的八语言模块化静态文案与格式化封装。
 * 主要内容：聚合 learning-center 目录下的八套语言 JSON，导出简体中文常量、按 UiLanguage 索引的只读词典映射，以及带语言归一化的 getLearningCenterMessages 与占位符格式化函数 getLearningCenterMessage。
 * 模块边界：纯静态国际化资源模块，不修改七个旧单体语言文件，不访问 DOM、存储或网络，供学习中心 UI 与测试统一消费。
 */
import {normalizeUiLanguage} from '../language';
import type {UiLanguage} from '../types';
import sharedCommonZhCN from './shared-common/zh-CN.json';
import sharedCommonZhTW from './shared-common/zh-TW.json';
import sharedCommonEnUS from './shared-common/en-US.json';
import sharedCommonJaJP from './shared-common/ja-JP.json';
import sharedCommonKoKR from './shared-common/ko-KR.json';
import sharedCommonFrFR from './shared-common/fr-FR.json';
import sharedCommonRuRU from './shared-common/ru-RU.json';
import sharedCommonEsES from './shared-common/es-ES.json';
import chineseJson from './learning-center/zh-CN.json';
import traditionalChinese from './learning-center/zh-TW.json';
import english from './learning-center/en-US.json';
import japanese from './learning-center/ja-JP.json';
import korean from './learning-center/ko-KR.json';
import french from './learning-center/fr-FR.json';
import russian from './learning-center/ru-RU.json';
import spanish from './learning-center/es-ES.json';

const chinese = {...sharedCommonZhCN, ...chineseJson};

export type LearningCenterMessageKey = keyof typeof chinese;
export type LearningCenterCatalog = Readonly<Record<LearningCenterMessageKey, string>>;

export const learningCenterChineseMessages: LearningCenterCatalog = chinese;

export const learningCenterMessages: Readonly<Record<UiLanguage, LearningCenterCatalog>> = {
    'zh-CN': chinese,
    'zh-TW': {...sharedCommonZhTW, ...traditionalChinese},
    'en-US': {...sharedCommonEnUS, ...english},
    'ja-JP': {...sharedCommonJaJP, ...japanese},
    'ko-KR': {...sharedCommonKoKR, ...korean},
    'fr-FR': {...sharedCommonFrFR, ...french},
    'ru-RU': {...sharedCommonRuRU, ...russian},
    'es-ES': {...sharedCommonEsES, ...spanish},
};

/** 按归一化后的界面语言返回对应的学习中心只读文案目录；未知语言回退简体中文。 */
export function getLearningCenterMessages(locale: unknown): LearningCenterCatalog {
    return learningCenterMessages[normalizeUiLanguage(locale)];
}

/** 按归一化界面语言读取单条学习中心文案并替换 {key} 占位符；未传入参数时原样返回模板。 */
export function getLearningCenterMessage(
    locale: unknown,
    key: LearningCenterMessageKey,
    values?: Readonly<Record<string, string | number>>,
): string {
    const template = getLearningCenterMessages(locale)[key];
    if (!values) return template;
    return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (match, name: string) =>
        Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match,
    );
}
