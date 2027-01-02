/**
 * @file src/core/site-adaptation/officialRelease.ts
 * 文件职责：验证官方网站规则发布的签名、扩展版本门槛及规则数据结构。
 * 主要内容：按既有站点规则包格式解析已验证的载荷，限制信封与载荷大小并返回发布序号。
 * 模块边界：不发起下载、不选择更新来源、不读取存储。调用方提供受信公钥及当前扩展版本。
 */
import {parseSiteRulePack, SITE_RULE_LIMITS} from './schema';
import type {SiteRulePack} from './types';

const OFFICIAL_SITE_RULE_RELEASE_FORMAT = 1;
export const OFFICIAL_SITE_RULE_ENVELOPE_MAX_BYTES = SITE_RULE_LIMITS.bytes * 2 + 512;
const SIGNING_CONTEXT = 'FluentRead official site rules v1\n';

export interface OfficialSiteRuleRelease {
    revision: number;
    minimumVersion: string;
    pack: SiteRulePack;
}

/** 解析 JSON 字符串并要求顶层值为非数组对象，失败返回 null。 */
function readRecord(json: string): Record<string, unknown> | null {
    try {
        const value: unknown = JSON.parse(json);
        return value && typeof value === 'object' && !Array.isArray(value)
            ? value as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

/** 严格解码规范 Base64 字符串（拒绝非规范重编码）并限制输入长度。 */
function readBase64(value: unknown, maxLength: number): Uint8Array<ArrayBuffer> | null {
    if (typeof value !== 'string' || !value.length || value.length > maxLength
        || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) return null;
    const decoded = atob(value);
    // 拒绝不同编码指向相同字节的非规范表示。
    return btoa(decoded) === value ? Uint8Array.from(decoded, character => character.charCodeAt(0)) : null;
}

/** 比较四段式扩展版本号，确认当前版本不低于发布要求的最低版本。 */
function isCompatibleVersion(current: string, minimum: string): boolean {
    // 步骤 1：校验版本号格式均为 2–4 段纯数字。
    const versionPattern = /^\d{1,5}(?:\.\d{1,5}){1,3}$/u;
    if (!versionPattern.test(current) || !versionPattern.test(minimum)) return false;
    // 步骤 2：按段比较数值差异直至找到首个不等位。
    const running = current.split('.').map(Number);
    const required = minimum.split('.').map(Number);
    for (let index = 0; index < 4; index++) {
        const difference = (running[index] ?? 0) - (required[index] ?? 0);
        if (difference !== 0) return difference > 0;
    }
    return true;
}

/** 解析已验签官方发布载荷，校验字段数量、修订号、扩展版本门槛及规则包 Schema。 */
function readRelease(payload: string, extensionVersion: string): OfficialSiteRuleRelease | null {
    // 步骤 1：验证恰好包含 revision、minimumVersion、pack 三字段及版本号合法性。
    const release = readRecord(payload);
    if (!release || Object.keys(release).length !== 3) return null;
    const {revision, minimumVersion, pack} = release;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1
        || typeof minimumVersion !== 'string' || !isCompatibleVersion(extensionVersion, minimumVersion)) return null;
    // 步骤 2：复用站点规则解析器校验 pack 结构。
    const parsed = parseSiteRulePack(pack);
    return parsed.ok ? {revision, minimumVersion, pack: parsed.pack} : null;
}

/** 先验证原始载荷，再将数据交给已有站点规则解析器。任一校验失败时调用方保留原有规则。 */
export async function verifyOfficialSiteRuleRelease(
    envelope: string,
    trustedPublicKey: string,
    extensionVersion: string,
    subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle,
): Promise<OfficialSiteRuleRelease | null> {
    // 步骤 1：校验 WebCrypto、信封大小上限与三字段信封格式。
    if (!subtle || !trustedPublicKey || envelope.length > OFFICIAL_SITE_RULE_ENVELOPE_MAX_BYTES) return null;
    const encoder = new TextEncoder();
    if (encoder.encode(envelope).byteLength > OFFICIAL_SITE_RULE_ENVELOPE_MAX_BYTES) return null;
    const fields = readRecord(envelope);
    if (!fields || Object.keys(fields).length !== 3 || fields.format !== OFFICIAL_SITE_RULE_RELEASE_FORMAT
        || typeof fields.payload !== 'string' || fields.payload.length > SITE_RULE_LIMITS.bytes
        || encoder.encode(fields.payload).byteLength > SITE_RULE_LIMITS.bytes) return null;
    // 步骤 2：规范解码签名与 SPKI 公钥并执行 ECDSA P-256 验签，通过后再解析载荷。
    const signature = readBase64(fields.signature, 88);
    const publicKey = readBase64(trustedPublicKey, 256);
    if (signature?.byteLength !== 64 || !publicKey) return null;
    try {
        const key = await subtle.importKey('spki', publicKey, {name: 'ECDSA', namedCurve: 'P-256'}, false, ['verify']);
        const verified = await subtle.verify({name: 'ECDSA', hash: 'SHA-256'}, key, signature, encoder.encode(SIGNING_CONTEXT + fields.payload));
        return verified ? readRelease(fields.payload, extensionVersion) : null;
    } catch {
        return null;
    }
}
