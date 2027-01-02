/**
 * @file tests/elementPlusLocale.test.ts
 * 文件职责：验证轻量八语 Element Plus locale 映射表的完整性、离线中文回退、厂商缺陷修正与零全量厂商 locale 依赖。
 * 主要内容：逐一断言 8 种 UI 语言均提供全部 7 个 Element Plus 分区（colorpicker、inputNumber、select、pagination、dialog、drawer、messagebox）且无空值；确认 ko-KR 的 inputNumber 增减标签已修正为正确语义；验证未注册语言包时 resolveElementPlusLocale 与 getElementPlusColorPickerClearLabel 统一回退 zh-CN；静态守护源码未整包导入 element-plus/es/locale/lang/*。
 * 模块边界：仅导入 src/ui/i18n/elementPlusLocale 与 core/i18n 注册能力，不挂载真实 Element Plus 弹窗或启动浏览器。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {registerUiLanguageBundle, UI_LANGUAGE_OPTIONS, type UiLanguage} from '@/src/core/i18n';
import {
    getElementPlusColorPickerClearLabel,
    resolveElementPlusLocale,
} from '@/src/ui/i18n/elementPlusLocale';
import {registerAllUiLanguageBundles} from './helpers/uiLanguageBundles';

const REQUIRED_SECTIONS = {
    colorpicker: ['confirm', 'clear', 'defaultLabel', 'description', 'alphaLabel'],
    inputNumber: ['decrease', 'increase'],
    select: ['loading', 'noMatch', 'noData', 'placeholder'],
    pagination: ['goto', 'pagesize', 'total', 'pageClassifier', 'page', 'prev', 'next', 'currentPage', 'prevPages', 'nextPages'],
    dialog: ['close'],
    drawer: ['close'],
    messagebox: ['title', 'confirm', 'cancel', 'error', 'close'],
} as const;

const LOCKED_CLEAR_LABELS: Readonly<Record<UiLanguage, string>> = {
    'zh-CN': '清空',
    'zh-TW': '清空',
    'en-US': 'Clear',
    'ja-JP': 'クリア',
    'ko-KR': '초기화',
    'fr-FR': 'Effacer',
    'ru-RU': 'Очистить',
    'es-ES': 'Despejar',
};

describe('elementPlusLocale lightweight 8-locale mapping', () => {
    it('does not import full vendor locale bundles from element-plus/es/locale/lang', () => {
        const source = readFileSync(resolve(process.cwd(), 'src/ui/i18n/elementPlusLocale.ts'), 'utf8');
        expect(source).not.toMatch(/element-plus\/es\/locale\/lang/u);
        expect(source).not.toMatch(/from\s+['"]element-plus['"]/u);
    });

    it('falls back to zh-CN when a non-Chinese language bundle is not registered', () => {
        const koFallback = resolveElementPlusLocale('ko-KR');
        expect(koFallback.name).toBe('zh-cn');
        expect(getElementPlusColorPickerClearLabel('ko-KR')).toBe('清空');

        // 注册后返回对应语言且修正 ko-KR 增减语义互换缺陷。
        registerUiLanguageBundle('ko-KR', {messages: {}, legacyText: {}, legacyPatterns: {early: [], late: []}});
        const koLoaded = resolveElementPlusLocale('ko-KR');
        expect(koLoaded.name).toBe('ko');
        expect(koLoaded.el.inputNumber).toEqual({
            decrease: '값 감소',
            increase: '값 증가',
        });
        expect(getElementPlusColorPickerClearLabel('ko-KR')).toBe('초기화');
    });

    it('covers all 7 required Element Plus sections across all 8 UI locales', () => {
        registerAllUiLanguageBundles();
        for (const {value: language} of UI_LANGUAGE_OPTIONS) {
            const locale = resolveElementPlusLocale(language);
            expect(locale.name.length).toBeGreaterThan(0);
            for (const [sectionName, keys] of Object.entries(REQUIRED_SECTIONS)) {
                const section = locale.el[sectionName] as Record<string, string>;
                expect(section, `${language}.${sectionName}`).toBeTypeOf('object');
                for (const key of keys) {
                    expect(section[key], `${language}.${sectionName}.${key}`).toBeTypeOf('string');
                    if (key !== 'goto' && key !== 'pageClassifier') {
                        expect(section[key].trim().length, `${language}.${sectionName}.${key}`).toBeGreaterThan(0);
                    }
                }
            }
            expect(getElementPlusColorPickerClearLabel(language)).toBe(LOCKED_CLEAR_LABELS[language]);
        }
    });
});
