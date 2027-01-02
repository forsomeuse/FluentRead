/**
 * @file tests/i18nUiCopyBudget.test.ts
 * 文件职责：守护 FluentRead 多语言文案目录的去重完整性、字形纯度、复数形态与 Popup 紧凑槽位长度预算。
 * 主要内容：检查模块化 JSON 目录无跨目录重复键（验证 shared-common 正确供 fluentReadCloud 与 learningCenter 复用）、zh-TW 无简体字泄漏、非汉字语言除语言自称外无汉字泄漏、新增复数键具备多语变形，以及 Popup 关键按钮/页脚/服务组合名满足长度上限。
 * 模块边界：仅读取静态 JSON/TS i18n 资源与 serviceLabels，不依赖 DOM、浏览器 API、Vue 组件或网络请求。
 */
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {zhCNMessages} from '@/src/core/i18n/messages/zh-CN';
import {zhTWMessages} from '@/src/core/i18n/messages/zh-TW';
import {enUSMessages} from '@/src/core/i18n/messages/en-US';
import {jaJPMessages} from '@/src/core/i18n/messages/ja-JP';
import {koKRMessages} from '@/src/core/i18n/messages/ko-KR';
import {frFRLegacyText, frFRMessages} from '@/src/core/i18n/messages/fr-FR';
import {ruRULegacyText, ruRUMessages} from '@/src/core/i18n/messages/ru-RU';
import {esESLegacyText, esESMessages} from '@/src/core/i18n/messages/es-ES';
import {translateServiceLabel} from '@/src/core/i18n/serviceLabels';
import {fluentReadCloudMessages} from '@/src/core/i18n/messages/fluentreadCloud';
import {learningCenterMessages} from '@/src/core/i18n/messages/learningCenter';
import type {UiLanguage} from '@/src/core/i18n/types';

const LOCALES: readonly UiLanguage[] = [
    'zh-CN',
    'zh-TW',
    'en-US',
    'ja-JP',
    'ko-KR',
    'fr-FR',
    'ru-RU',
    'es-ES',
];

const MESSAGES_DIR = path.resolve(process.cwd(), 'src/core/i18n/messages');

const NON_FLAT_DIRS = new Set([
    'count-forms',
    'legacy-corrections',
    'legacy-overrides',
    'runtime-feedback',
    'zh-tw-legacy',
    'learning-materials',
]);

// High-confidence Simplified-only characters that never appear in authentic Traditional Chinese UI copy.
const SC_TRAP_CHARS = /[并准历晒卫丰庄发复获范这来个国学时说对关开实点门长车东书买传体儿党创别办务动区单卖压县变吓吗听启吴员团园图坏场声备头夸夺奖妇妈孙审宫导将层岁岛币师帅帮干应店废异弃张弹归当录彻惊惩态总恋恳恶恼悬愿懒戏战扩扫扬扰损换据摆摊摇敌断无旷显暂杀权条杨极构枪柜标栋栏树桥桩检楼欧欢残污汤泪泻泳泼泽洁洒浑浓涌涵淋淘渊渐渔渗渡温港湾湿溃溅滚满滤滥滨潜激灌灯灵灶灾灿炉烂烈烘烦烧烫热炼烟煮煽熊熏燃爱牵牺状犹独狭狮狱狼猎猪猫献猴环现琐监盖盘码矿研砖破础确礼种积称稳穷竞笔筑简篮紧红约级纪纬纯纱纸纹纺纽线练组细织终经结绕绘给络绝统继绩绪续绳维绵绿绸缀缓编缘缝缩缠缴网罚罢习翘联聪肃脉脏脑脚脱脸苏药菜蓝虽蛮装裤见观规视览觉触计订认讥讨让训议讯记讲许论设访证评识诉词译试诗话该详语误请诸读课谁调谅谈谊谋谐谓谜谢谨谣谱贝贞负贡财责贤败账货质贩贪贫购贮贯贰贱贴贵贷贸费贺贼贾资赋赌赏赔赖赚赛赞赢赶趋跃轨转轮软轻较载辅辆辈辉辑输辞边达迁过迈运进远违连迟迪递逛逝逢逮逸遇遍遗遥遭邀邓邮邻郁郑针钓钟钢钥钦钧钩钱钳铁铅银铺链销锁锅锋错锡锦键镜闪闭问闯闲闻阁阀阅阳阴阵阶际陆陈降陕险随隐难雏韵页顶项顺须顽顾顿颁颂预领颇颈颊频颓颖颗题颜额风飞饥饭饮饰饱饼馆马驰驱驯驳驻驾驼骄骇验鱼鲜鸟鸡鸭鸥鸦鸽鹅鹰齐齿龄龙龟]/u;

// Language autonyms intentionally kept in non-Han locales.
const ALLOWED_AUTONYMS = ['简体中文', '繁體中文', '中文', '日本語'];

const CATALOGS: Readonly<Record<UiLanguage, Readonly<Record<string, string>>>> = {
    'zh-CN': zhCNMessages,
    'zh-TW': zhTWMessages,
    'en-US': enUSMessages,
    'ja-JP': jaJPMessages,
    'ko-KR': koKRMessages,
    'fr-FR': frFRMessages,
    'ru-RU': ruRUMessages,
    'es-ES': esESMessages,
};

function stripAllowedAutonyms(text: string): string {
    let out = text;
    for (const name of ALLOWED_AUTONYMS) out = out.split(name).join('');
    return out;
}

describe('i18n UI copy budget & catalog guardrails', () => {
    it('模块化 JSON 目录跨目录无重复 zh-CN 键，且 shared-common 同时供应两个独立模块', () => {
        const seen = new Map<string, string>();
        const duplicates: string[] = [];

        for (const entry of readdirSync(MESSAGES_DIR, {withFileTypes: true})) {
            if (!entry.isDirectory() || NON_FLAT_DIRS.has(entry.name)) continue;
            const zhPath = path.join(MESSAGES_DIR, entry.name, 'zh-CN.json');
            let parsed: Record<string, unknown>;
            try {
                parsed = JSON.parse(readFileSync(zhPath, 'utf8')) as Record<string, unknown>;
            } catch {
                continue;
            }
            const flat = parsed.messages && typeof parsed.messages === 'object'
                ? parsed.messages as Record<string, unknown>
                : parsed;
            for (const key of Object.keys(flat)) {
                const prev = seen.get(key);
                if (prev) duplicates.push(`${key} (${prev} & ${entry.name})`);
                else seen.set(key, entry.name);
            }
        }

        expect(duplicates).toEqual([]);
        for (const locale of LOCALES) {
            expect(fluentReadCloudMessages[locale]['common.cancel']).toBeTruthy();
            expect(fluentReadCloudMessages[locale]['common.close']).toBeTruthy();
            expect(learningCenterMessages[locale]['common.cancel']).toBe(fluentReadCloudMessages[locale]['common.cancel']);
            expect(learningCenterMessages[locale]['common.close']).toBe(fluentReadCloudMessages[locale]['common.close']);
        }
    });

    it('非汉字语言目录不含除语言自称外的汉字泄漏，且新增关键键覆盖八语', () => {
        const checkedKeys = [
            'metadata.sidepanelTitle',
            'popup.openSourceProject',
            'popup.providers.title',
            'popup.siteRule.disableAriaDesc',
            'settingsUx.modelPicker.count',
            'settingsUx.backup.reviewLogsSummary',
            'settingsUx.hotkey.title',
            'settingsUx.clickSelection.label',
            'learningUx.savedExplanation.edit',
            'uiCraft.materials.showMore',
            'uiCraft.colon',
        ];
        for (const locale of LOCALES) {
            const catalog = CATALOGS[locale];
            for (const key of checkedKeys) {
                expect(catalog[key], `${locale}:${key}`).toBeTruthy();
            }
        }
        const nonHanLocales: readonly UiLanguage[] = ['en-US', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'];
        for (const locale of nonHanLocales) {
            const catalog = CATALOGS[locale];
            const leaks: string[] = [];
            for (const [key, value] of Object.entries(catalog)) {
                if (typeof value !== 'string') continue;
                const stripped = stripAllowedAutonyms(value);
                if (/[\u4e00-\u9fff]/u.test(stripped)) {
                    leaks.push(`${key}: ${value}`);
                }
            }
            expect(leaks, `${locale} Han leaks`).toEqual([]);
        }
    });

    it('zh-TW 新迁移的 ui-craft-v2 与 shared-common 条目不含简体专属陷阱字', () => {
        for (const dir of ['ui-craft-v2', 'shared-common', 'legacy-overrides']) {
            const data = JSON.parse(readFileSync(path.join(MESSAGES_DIR, dir, 'zh-TW.json'), 'utf8')) as Record<string, string>;
            const hits: string[] = [];
            for (const [key, value] of Object.entries(data)) {
                const match = value.match(SC_TRAP_CHARS);
                if (match) hits.push(`${dir}/zh-TW.json:${key} (${match[0]})`);
            }
            expect(hits).toEqual([]);
        }
    });

    it('Popup 紧凑槽位与免费服务组合标签满足八语长度预算', () => {
        for (const locale of LOCALES) {
            const catalog = CATALOGS[locale];
            const isCjk = locale === 'zh-CN' || locale === 'zh-TW' || locale === 'ja-JP' || locale === 'ko-KR';
            expect(catalog['popup.openSourceProject'].length, `${locale}: openSourceProject`).toBeLessThanOrEqual(isCjk ? 8 : 16);
            expect(catalog['popup.providers.title'].length, `${locale}: providers.title`).toBeLessThanOrEqual(isCjk ? 8 : 20);
            const combo = translateServiceLabel('免费翻译服务组合', locale) ?? '';
            expect(combo.length, `${locale}: freeTranslationCombo`).toBeGreaterThan(0);
            expect(combo.length, `${locale}: freeTranslationCombo`).toBeLessThanOrEqual(isCjk ? 9 : 22);
        }
        expect(translateServiceLabel('免费翻译服务组合', 'zh-CN')).toBe('免费翻译服务组合');
        expect(translateServiceLabel('免费翻译服务组合', 'en-US')).toBe('Free Translation Combo');
        expect(frFRLegacyText['自动检测']).toBe('Auto');
        expect(ruRULegacyText['自动检测']).toBe('Авто');
        expect(esESLegacyText['自动检测']).toBe('Auto');
    });

    it('新增复数基础键在 en-US、fr-FR、ru-RU、es-ES 具备语法正确的单复数形态', () => {
        const bases = [
            'settingsUx.modelPicker.count',
            'settingsUx.modelPicker.availableCount',
            'settingsUx.modelPicker.limitReached',
            'settingsUx.backup.reviewLogsSummary',
            'settingsUx.prompt.maxChars',
        ];
        const en = CATALOGS['en-US'];
        const fr = CATALOGS['fr-FR'];
        const ru = CATALOGS['ru-RU'];
        const es = CATALOGS['es-ES'];
        for (const base of bases) {
            expect(en[`${base}.plural.one`]).toBeTruthy();
            expect(en[`${base}.plural.other`]).toBeTruthy();
            expect(fr[`${base}.plural.one`]).toBeTruthy();
            expect(fr[`${base}.plural.other`]).toBeTruthy();
            expect(ru[`${base}.plural.one`]).toBeTruthy();
            expect(ru[`${base}.plural.few`]).toBeTruthy();
            expect(ru[`${base}.plural.many`]).toBeTruthy();
            expect(es[`${base}.plural.one`]).toBeTruthy();
            expect(es[`${base}.plural.other`]).toBeTruthy();
        }
        expect(en['settingsUx.modelPicker.count.plural.one']).toBe('{count} model');
        expect(en['settingsUx.modelPicker.count.plural.other']).toBe('{count} models');
        expect(ru['settingsUx.backup.reviewLogsSummary.plural.many']).toContain('записей');
    });
});
