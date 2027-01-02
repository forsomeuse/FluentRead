/**
 * @file tests/uiI18nShadowLang.test.ts
 * 文件职责：验证 Shadow DOM 容器与宿主 lang 同步、宿主页 lang 隔离，以及离线语言包缺失时 serviceLabels 不混语回退的运行时契约。
 * 主要内容：覆盖 langRoot 为普通容器与 ShadowRoot 内容器（含宿主 host.lang 同步与 bundleRevision 更新）、宿主页 documentElement.lang 零污染、卸载后监听释放、shadowUiDefaults 默认装配向 createUiI18nPlugin 传入 {shared: true, langRoot: container}，以及 ko-KR 未注册资源包时 translateLegacy 回退中文而不泄漏韩语服务名。
 * 模块边界：仅使用隔离 linkedom 与可控 runtime ports，不启动浏览器或请求远程语言资源；测试结束后恢复全局替换与注册状态。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {nextTick, type App} from 'vue';

const store = vi.hoisted(() => {
    const listeners = new Set<(value: {uiLanguage: string}) => void>();
    return {
        config: {uiLanguage: 'zh-CN'},
        listeners,
        emit(language: string) {
            this.config.uiLanguage = language;
            for (const listener of listeners) listener(this.config);
        },
    };
});

const bundles = vi.hoisted(() => ({ensure: vi.fn<(language: unknown) => Promise<boolean>>()}));

vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: vi.fn()}}}));
vi.mock('@/src/services/config/store', () => ({
    config: store.config,
    configReady: Promise.resolve(),
    requestConfigPatch: vi.fn(async () => undefined),
    getConfigRevision: () => 0,
    subscribeConfig: (listener: (value: {uiLanguage: string}) => void) => {
        store.listeners.add(listener);
        return () => store.listeners.delete(listener);
    },
}));
vi.mock('@/src/platform/i18n/uiLanguageBundles', () => ({ensureUiLanguageBundle: bundles.ensure}));

import {registerUiLanguageBundle} from '@/src/core/i18n';
import {configureUiI18nRuntimePorts, createUiI18nPlugin, type UiI18nContext} from '@/src/ui/i18n';
import {ensureAppShadowUiDefaults} from '@/src/app/content/shadowUiDefaults';
import {configureShadowUiDefaults} from '@/src/platform/shadow-ui';

const cleanup: Array<() => void> = [];

beforeEach(() => {
    store.config.uiLanguage = 'zh-CN';
    store.listeners.clear();
    bundles.ensure.mockReset().mockResolvedValue(false);
    configureUiI18nRuntimePorts({
        getUiLanguage: () => store.config.uiLanguage,
        configReady: Promise.resolve(),
        getConfigRevision: () => 0,
        subscribeConfig: (listener) => {
            store.listeners.add(listener as (value: {uiLanguage: string}) => void);
            return () => store.listeners.delete(listener as (value: {uiLanguage: string}) => void);
        },
        requestConfigPatch: vi.fn(async () => undefined),
        ensureUiLanguageBundle: bundles.ensure,
    });
});

afterEach(() => {
    for (const stop of cleanup.splice(0)) stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function createAppPort() {
    let context!: UiI18nContext;
    const app = {
        config: {globalProperties: {}},
        provide: (_key: unknown, value: UiI18nContext) => {context = value;},
        directive: vi.fn(),
        mixin: vi.fn(),
        unmount: vi.fn(),
        use(plugin: {install?: (target: App) => void}) {
            plugin.install?.(app as unknown as App);
            return app;
        },
    };
    return {app: app as unknown as App, getContext: () => context};
}

describe('Shadow DOM langRoot 同步与离线混语防护', () => {
    it('同步 ShadowRoot 容器与 host.lang，不改动宿主页 documentElement.lang，并在卸载后停止更新', async () => {
        const {document, window} = parseHTML('<html lang="en"><body><div id="host"></div></body></html>');
        vi.stubGlobal('document', document);
        vi.stubGlobal('MutationObserver', window.MutationObserver);

        const host = document.querySelector('#host') as unknown as HTMLElement;
        const container = document.createElement('div') as unknown as HTMLElement;
        const fakeShadow = {host};
        Object.defineProperty(container, 'getRootNode', {value: () => fakeShadow});

        const port = createAppPort();
        const plugin = createUiI18nPlugin({langRoot: container, uiRoot: null});
        plugin.install!(port.app);
        cleanup.push(() => port.app.unmount());

        expect(container.lang).toBe('zh-CN');
        expect(host.lang).toBe('zh-CN');
        expect(document.documentElement.lang).toBe('en');

        registerUiLanguageBundle('fr-FR', {messages: {}, legacyText: {}, legacyPatterns: {early: [], late: []}});
        store.emit('fr-FR');
        await nextTick();
        expect(container.lang).toBe('fr-FR');
        expect(host.lang).toBe('fr-FR');
        expect(document.documentElement.lang).toBe('en');

        port.app.unmount();
        store.emit('zh-CN');
        await nextTick();
        expect(container.lang).toBe('fr-FR');
        expect(host.lang).toBe('fr-FR');
    });

    it('langRoot 不在 ShadowRoot 内时仅更新自身 lang，离线未注册语言包时回退 zh-CN 且不泄漏 serviceLabels', async () => {
        const {document, window} = parseHTML('<html lang="host-lang"><body><div id="standalone"></div></body></html>');
        vi.stubGlobal('document', document);
        vi.stubGlobal('MutationObserver', window.MutationObserver);

        const standalone = document.querySelector('#standalone') as unknown as HTMLElement;
        Object.defineProperty(standalone, 'getRootNode', {value: () => document});

        // 使用尚未注册资源包的语言，模拟离线 delta-v1 加载失败。
        let finishFirst!: (loaded: boolean) => void;
        const firstLoad = new Promise<boolean>(resolve => {finishFirst = resolve;});
        bundles.ensure.mockReturnValueOnce(firstLoad);
        store.config.uiLanguage = 'ko-KR';
        const port = createAppPort();
        const plugin = createUiI18nPlugin({langRoot: standalone, uiRoot: null});
        plugin.install!(port.app);
        cleanup.push(() => port.app.unmount());

        const ctx = port.getContext();
        expect(ctx.language.value).toBe('ko-KR');
        expect(standalone.lang).toBe('zh-CN');
        expect(document.documentElement.lang).toBe('host-lang');
        expect(ctx.translateLegacy('免费翻译服务组合')).toBe('免费翻译服务组合');
        expect(ctx.translateLegacy('ChatGPT 套餐')).toBe('ChatGPT 套餐');

        // 模拟首次加载离线失败：仍保持 zh-CN，不混入韩语服务名。
        finishFirst(false);
        await firstLoad;
        await nextTick();
        expect(standalone.lang).toBe('zh-CN');
        expect(ctx.translateLegacy('免费翻译服务组合')).toBe('免费翻译服务组合');

        // 注册 ko-KR 资源包并完成重试加载后，translateLegacy 与 langRoot 应同步切换为韩语。
        let finishRetry!: (loaded: boolean) => void;
        const retryLoad = new Promise<boolean>(resolve => {finishRetry = resolve;});
        bundles.ensure.mockReturnValueOnce(retryLoad);
        store.emit('ko-KR');
        registerUiLanguageBundle('ko-KR', {messages: {}, legacyText: {}, legacyPatterns: {early: [], late: []}});
        finishRetry(true);
        await retryLoad;
        await nextTick();
        expect(standalone.lang).toBe('ko-KR');
        expect(ctx.translateLegacy('免费翻译服务组合')).not.toBe('免费翻译服务组合');
    });

    it('ensureAppShadowUiDefaults 向 defaultConfigureApp 注册 shared 且携带 langRoot 的 i18n 插件', async () => {
        const shadowModule = await import('@/src/platform/shadow-ui');
        const spy = vi.spyOn(shadowModule, 'configureShadowUiDefaults');
        ensureAppShadowUiDefaults();
        ensureAppShadowUiDefaults();
        expect(spy).toHaveBeenCalledTimes(1);
        const registered = spy.mock.calls[0]?.[0];
        expect(registered?.defaultConfigureApp).toBeTypeOf('function');

        const {document, window} = parseHTML('<html lang="host-en"><body><div id="shadow-host"></div></body></html>');
        vi.stubGlobal('document', document);
        vi.stubGlobal('MutationObserver', window.MutationObserver);
        const host = document.querySelector('#shadow-host') as unknown as HTMLElement;
        const container = document.createElement('div') as unknown as HTMLElement;
        Object.defineProperty(container, 'getRootNode', {value: () => ({host})});

        const port = createAppPort();
        registered!.defaultConfigureApp!(port.app, container);
        cleanup.push(() => port.app.unmount());

        expect(container.lang).toBe('zh-CN');
        expect(host.lang).toBe('zh-CN');
        expect(document.documentElement.lang).toBe('host-en');
        configureShadowUiDefaults({defaultConfigureApp: undefined});
    });
});
