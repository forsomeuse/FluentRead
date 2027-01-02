/**
 * @file src/core/site-rules/subframeDomain.ts
 * 文件职责：为内容脚本（顶层网页与受限子 frame）提供不依赖完整 Public Suffix 表（tldts）的轻量站点域名匹配实现。
 * 主要内容：保持与 core/site-rules/domain 相同的公开函数签名与语义；内容脚本消费的配置列表已由后台使用完整 tldts 规范化为可注册域名，写入站点规则也会经由后台权威再次规范化，本模块通过点对齐后缀匹配与主机名校验完成零额外数据表的 O(1) 判定。
 * 模块边界：通过构建插件替换内容脚本入口（content、youtubeEmbed、videoSubtitleFrame、supportedFrame、neteaseMailFrame）中的 domain.ts；Popup（src/app/popup/PopupApp.vue）与划词结果页（src/app/selection/page.ts）也显式复用本模块读取后台已归一化列表，以避免拉入 tldts/domain-parser 块；后台与其余设置/文档 UI 页面继续使用完整 tldts 实现。
 */

const SCHEME_PATTERN = /^[a-z][a-z\d+.-]*:/iu;
const HTTP_SCHEME_PATTERN = /^https?:/iu;
const HOST_PORT_PATTERN = /^(?:\[[^\]]+\]|[^/?#:@]+):\d+(?:[/?#]|$)/u;
const DNS_LABEL_PATTERN = /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/u;
const CLEAN_ASCII_HOSTNAME_PATTERN = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/u;
const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/u;

export interface AutoTranslatePageConfig {
    on: boolean;
    autoTranslate: boolean;
    alwaysTranslateDomains: readonly string[];
    disabledExtensionDomains?: readonly string[];
}

export interface InformationHighlightSiteConfig {
    on?: boolean;
    informationHighlight?: {enabled?: boolean};
    disabledExtensionDomains?: readonly string[];
    informationHighlightEnabledDomains?: readonly string[];
    informationHighlightDisabledDomains?: readonly string[];
}

export interface SiteTranslationDisplayConfig {
    display: number;
    translationOnlyDomains?: readonly string[];
}

/** 解析并规范化 http(s) URL 或裸域名，非法协议或无效格式返回 null。 */
function parseSiteUrl(input: string | URL): URL | null {
    // 步骤 1：URL 对象仅接受 http/https 协议。
    if (input instanceof URL) {
        return input.protocol === 'http:' || input.protocol === 'https:' ? input : null;
    }

    // 步骤 2：校验字符串非空并拒绝非 http(s) 协议（允许 host:port）。
    if (typeof input !== 'string') return null;
    const value = input.trim();
    if (!value) return null;
    let candidate: string;
    if (HTTP_SCHEME_PATTERN.test(value)) {
        candidate = value;
    } else if (SCHEME_PATTERN.test(value) && !HOST_PORT_PATTERN.test(value)) {
        return null;
    } else {
        candidate = `https://${value}`;
    }

    // 步骤 3：使用 URL 构造器完成最终解析。
    try {
        return new URL(candidate);
    } catch {
        return null;
    }
}

/** 判断规范化主机名是否为合法 IPv4 或方括号 IPv6 字面量。 */
function isIpHostname(hostname: string): boolean {
    if (hostname.startsWith('[') && hostname.endsWith(']')) return true;
    if (!IPV4_PATTERN.test(hostname)) return false;
    return hostname.split('.').every(part => Number(part) <= 255);
}

/** 校验 DNS 主机名总长度及各标签命名合规性。 */
function isValidDnsHostname(hostname: string): boolean {
    if (hostname.length > 253) return false;
    return hostname.split('.').every(label =>
        label.length > 0 && label.length <= 63 && DNS_LABEL_PATTERN.test(label));
}

/** 从 URL 或裸域名提取规范化小写主机名，排除通配符与非法地址。 */
function extractNormalizedHostname(input: string | URL): string | null {
    // 步骤 1：纯小写 ASCII 常规主机名直接命中正则快路径。
    if (typeof input === 'string' && input.length > 0 && input.length <= 253
        && CLEAN_ASCII_HOSTNAME_PATTERN.test(input)) {
        return input;
    }

    // 步骤 2：完整解析 URL 并校验 IP 或 DNS 主机名格式。
    const url = parseSiteUrl(input);
    if (!url) return null;
    const hostname = url.hostname.toLowerCase().replace(/\.+$/u, '');
    if (!hostname || hostname.includes('*')) return null;
    if (isIpHostname(hostname)) return hostname;
    return isValidDnsHostname(hostname) ? hostname : null;
}

/** 后台已通过完整 tldts 将名单规范化为可注册域名；子 frame 侧只提取规范主机名用于点对齐匹配。 */
export function getSiteBaseDomain(input: string | URL): string | null {
    return extractNormalizedHostname(input);
}

/** 将域名列表规范化并按首次出现顺序去重，供子 frame 轻量索引使用。 */
export function normalizeSiteDomains(value: unknown): string[] {
    // 步骤 1：拒绝非数组输入。
    if (!Array.isArray(value)) return [];

    // 步骤 2：逐项提取规范主机名并去重。
    const domains: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        if (typeof item !== 'string') continue;
        const domain = extractNormalizedHostname(item);
        if (!domain || seen.has(domain)) continue;
        seen.add(domain);
        domains.push(domain);
    }
    return domains;
}

export function normalizeAlwaysTranslateDomains(value: unknown): string[] {
    return normalizeSiteDomains(value);
}

export function normalizeDisabledExtensionDomains(value: unknown): string[] {
    return normalizeSiteDomains(value);
}

export function normalizeFloatingBallDisabledDomains(value: unknown): string[] {
    return normalizeSiteDomains(value);
}

/** 判断规范主机名是否精确等于目标域名或为其点对齐子域名（IP 地址仅允许精确匹配）。 */
function hostnameMatchesDomain(hostname: string, domain: string): boolean {
    if (hostname === domain) return true;
    if (isIpHostname(hostname) || isIpHostname(domain) || !domain.includes('.')) return false;
    return hostname.endsWith(`.${domain}`);
}

function isSiteInDomainList(input: string | URL, domains: unknown): boolean {
    return findMatchingSiteDomain(input, domains) !== null;
}

/**
 * 在后台已规范化的域名列表中按点对齐后缀查找命中项，返回命中的规范域名。
 * 供 Popup 只读打开时复用后台规范名单（如 `news.bbc.co.uk` 命中 `bbc.co.uk`），避免首屏加载 tldts。
 */
export function findMatchingSiteDomain(input: string | URL, domains: unknown): string | null {
    // 步骤 1：空名单或非法输入直接返回未命中。
    if (!Array.isArray(domains) || domains.length === 0) return null;
    const hostname = extractNormalizedHostname(input);
    if (!hostname) return null;

    // 步骤 2：逐项执行点对齐后缀匹配并返回首个命中域。
    for (const item of domains) {
        if (typeof item !== 'string') continue;
        const normalized = extractNormalizedHostname(item);
        if (normalized && hostnameMatchesDomain(hostname, normalized)) return normalized;
    }
    return null;
}

/** 与 domain.ts 保持 1:1 签名：判断站点是否位于「始终翻译」名单。 */
export function isAlwaysTranslateSite(input: string | URL, domains: unknown): boolean {
    return isSiteInDomainList(input, domains);
}

/** 与 domain.ts 保持 1:1 签名：判断站点是否位于「禁用扩展」名单。 */
export function isExtensionDisabledOnSite(input: string | URL, domains: unknown): boolean {
    return isSiteInDomainList(input, domains);
}

/** 与 domain.ts 保持 1:1 签名：判断站点是否位于「隐藏悬浮球」名单。 */
export function isFloatingBallDisabledOnSite(input: string | URL, domains: unknown): boolean {
    return isSiteInDomainList(input, domains);
}

/** 与 domain.ts 保持 1:1 签名：命中同源 iframe 关闭名单时跳过跟随全文翻译。 */
export function isSameOriginIframeDisabledOnSite(input: string | URL, domains: unknown): boolean {
    return isSiteInDomainList(input, domains);
}

/** 与 domain.ts 保持 1:1 签名：命中仅译文名单时覆盖全局显示模式为 0。 */
export function resolveSiteTranslationDisplay(config: SiteTranslationDisplayConfig, input: string | URL): number {
    return config.translationOnlyDomains?.length && isSiteInDomainList(input, config.translationOnlyDomains)
        ? 0 : config.display;
}

/**
 * 解析当前页面是否应自动开启智能高亮。
 * 优先级：扩展关闭/站点禁用扩展 > 站点自动关闭高亮 > 站点自动开启高亮 > 全局自动高亮。
 */
export function resolveSiteInformationHighlightAutoEnabled(
    input: string | URL,
    config: InformationHighlightSiteConfig,
): boolean {
    if (config.on === false) return false;
    if (isExtensionDisabledOnSite(input, config.disabledExtensionDomains)) return false;
    if (isSiteInDomainList(input, config.informationHighlightDisabledDomains)) return false;
    if (isSiteInDomainList(input, config.informationHighlightEnabledDomains)) return true;
    return config.informationHighlight?.enabled === true;
}

/** 与 domain.ts 保持 1:1 签名：判断当前页面是否应自动启动全文翻译。 */
export function shouldAutoTranslatePage(input: string | URL, config: AutoTranslatePageConfig): boolean {
    if (config.on !== true) return false;
    if (isExtensionDisabledOnSite(input, config.disabledExtensionDomains)) return false;
    if (config.autoTranslate === true) return true;
    return isAlwaysTranslateSite(input, config.alwaysTranslateDomains);
}

/** 创建不依赖 tldts 的轻量内容快照域名索引，支持点对齐父域逐级查询。 */
function createSubframeDomainIndex() {
    let entries: unknown[] = [];
    let domains = new Set<string>();
    return {
        update(value: unknown): void {
            // 步骤 1：对比数组快照，未变更时跳过重建。
            const next = Array.isArray(value) ? value : [];
            if (next.length === entries.length) {
                let unchanged = true;
                for (let index = 0; index < next.length; index += 1) {
                    if (next[index] !== entries[index]) { unchanged = false; break; }
                }
                if (unchanged) return;
            }
            // 步骤 2：拷贝快照并重建规范域名集合。
            entries = next.slice();
            domains = new Set(normalizeSiteDomains(next));
        },
        isEmpty: () => domains.size === 0,
        matches(hostname: string | null): boolean {
            // 步骤 1：空主机/空索引直接返回，精确命中时立即返回 true。
            if (!hostname || domains.size === 0) return false;
            if (domains.has(hostname)) return true;
            if (isIpHostname(hostname)) return false;

            // 步骤 2：逐级剥离最左标签执行点对齐后缀匹配（跳过单标签 TLD）。
            let dot = hostname.indexOf('.');
            while (dot >= 0) {
                const suffix = hostname.slice(dot + 1);
                if (!suffix.includes('.')) break;
                if (domains.has(suffix)) return true;
                dot = hostname.indexOf('.', dot + 1);
            }
            return false;
        },
    };
}

/** 创建内容脚本与 Popup 专用的轻量站点规则匹配器（与 domain.ts 行为 1:1 对齐）。 */
export function createSiteRuleMatcher(initialConfig: AutoTranslatePageConfig & InformationHighlightSiteConfig) {
    // 步骤 1：建立四组轻量域名索引并初始化单条地址缓存。
    const always = createSubframeDomainIndex();
    const disabled = createSubframeDomainIndex();
    const highlightEnabled = createSubframeDomainIndex();
    const highlightDisabled = createSubframeDomainIndex();
    let enabled = false;
    let automatic = false;
    let highlightGlobal = false;
    let lastInput: string | undefined;
    let lastHostname: string | null = null;
    const resolveHost = (input: string | URL): string | null => {
        const key = input instanceof URL ? input.href : input;
        if (key !== lastInput) { lastInput = key; lastHostname = extractNormalizedHostname(input); }
        return lastHostname;
    };

    // 步骤 2：定义配置刷新方法并应用初始配置。
    const update = (config: AutoTranslatePageConfig & InformationHighlightSiteConfig): void => {
        enabled = config.on === true;
        automatic = config.autoTranslate === true;
        highlightGlobal = config.informationHighlight?.enabled === true;
        always.update(config.alwaysTranslateDomains);
        disabled.update(config.disabledExtensionDomains);
        highlightEnabled.update(config.informationHighlightEnabledDomains);
        highlightDisabled.update(config.informationHighlightDisabledDomains);
    };
    const isExtensionDisabled = (input: string | URL): boolean => !disabled.isEmpty() && disabled.matches(resolveHost(input));
    update(initialConfig);

    // 步骤 3：返回与 domain.ts 相同的判定接口对象。
    return {
        update,
        isExtensionDisabled,
        shouldAutoTranslate: (input: string | URL): boolean => enabled && !isExtensionDisabled(input)
            && (automatic || (!always.isEmpty() && always.matches(resolveHost(input)))),
        shouldAutoEnableInformationHighlight: (input: string | URL): boolean => {
            if (!enabled || isExtensionDisabled(input)) return false;
            if (!highlightDisabled.isEmpty() && highlightDisabled.matches(resolveHost(input))) return false;
            if (!highlightEnabled.isEmpty() && highlightEnabled.matches(resolveHost(input))) return true;
            return highlightGlobal;
        },
    };
}
