/**
 * @file src/core/personal-corrections/materialId.ts
 * 文件职责：生成网页、文档与视频通用的规范个人校订材料标识（SHA-256 命名空间摘要），并从可信页面 URL 推导规范视频身份。
 * 主要内容：提供 `createMaterialId`（网页地址）、`createDocumentMaterialId`（文档指纹）、`createVideoMaterialId`（视频规范身份）三类 `material-<64hex>` 摘要构造器，以及剥离追踪参数、时间戳与登录凭据的 `canonicalVideoIdentityFromUrl`（覆盖 YouTube、Bilibili、X 与通用 HTTP/HTTPS 地址）。
 * 模块边界：位于 `src/core/personal-corrections` 纯算法子层，仅依赖 `sha256Hex` 与 `PersonalCorrectionError`，不访问浏览器全局对象、持久存储或网络。
 */
import {sha256Hex} from '@/src/shared/function/sha256';
import {PersonalCorrectionError} from './model';

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
const BILIBILI_HOSTS = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com']);
const X_HOSTS = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']);
const YOUTUBE_PATH_ID_RE = /^\/(?:shorts|embed|live)\/([^/]+)\/?$/u;
const YOUTUBE_ID_RE = /^[a-zA-Z0-9_-]{11}$/u;
const BILIBILI_VIDEO_RE = /^\/video\/(BV[0-9A-Za-z]{10}|av\d+)\/?$/iu;
const BILIBILI_PAGE_RE = /^[1-9]\d*$/u;
const BILIBILI_BANGUMI_RE = /^\/bangumi\/play\/((?:ep|ss)\d+)\/?$/iu;
const X_STATUS_RE = /^\/([a-zA-Z0-9_]{1,15})\/status\/(\d+)(\/video\/[1-9]\d*)?\/?$/u;

/** 根据网页或本地文件地址生成稳定的 SHA-256 材料标识，并剥离用户名与密码避免泄漏凭据。 */
export function createMaterialId(address: string): string {
    // 步骤 1：解析地址并限定为受支持的 http/https/file 协议。
    let url: URL;
    try {url = new URL(address);} catch {throw new PersonalCorrectionError('材料地址无效');}
    if (!['https:', 'http:', 'file:'].includes(url.protocol)) throw new PersonalCorrectionError('材料地址无效');
    // 步骤 2：清空凭据字段后计算完整 URL 的 SHA-256 摘要。
    url.username = ''; url.password = '';
    return `material-${sha256Hex(url.href)}`;
}

/** 文档材料标识基于内容指纹，使用 document: 命名空间隔离网页与视频摘要，同时保持既有 material-<64hex> 协议。 */
export function createDocumentMaterialId(fingerprint: string): string {
    if (typeof fingerprint !== 'string') throw new PersonalCorrectionError('文档材料标识无效');
    const normalized = fingerprint.trim();
    if (!normalized || normalized.length > 512) throw new PersonalCorrectionError('文档材料标识无效');
    return `material-${sha256Hex(`document:${normalized}`)}`;
}

/** 视频材料标识基于规范视频身份，使用 video: 命名空间避免与普通网页地址冲突，并与云同步正则完全兼容。 */
export function createVideoMaterialId(canonicalIdentity: string): string {
    if (typeof canonicalIdentity !== 'string') throw new PersonalCorrectionError('视频材料标识无效');
    const normalized = canonicalIdentity.trim();
    if (!normalized || normalized.length > 2048) throw new PersonalCorrectionError('视频材料标识无效');
    return `material-${sha256Hex(`video:${normalized}`)}`;
}

/** 从可信页面 URL 推导服务端与客户端一致的规范视频身份，剥离追踪参数、时间戳与登录凭据。 */
export function canonicalVideoIdentityFromUrl(address: string): string | null {
    // 步骤 1：解析 URL 并仅接受 http/https 协议，同时清空登录凭据。
    let url: URL;
    try {url = new URL(address);} catch {return null;}
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) {url.username = ''; url.password = '';}
    const host = url.hostname.toLowerCase();
    // 步骤 2：按主流视频站点（YouTube / Bilibili / X）提取稳定视频主键。
    if (host === 'youtu.be' || YOUTUBE_HOSTS.has(host)) {
        const id = host === 'youtu.be'
            ? url.pathname.slice(1).split('/')[0]
            : url.pathname === '/watch'
                ? url.searchParams.get('v')
                : YOUTUBE_PATH_ID_RE.exec(url.pathname)?.[1] ?? null;
        return id && YOUTUBE_ID_RE.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
    }
    if (BILIBILI_HOSTS.has(host)) {
        const videoMatch = BILIBILI_VIDEO_RE.exec(url.pathname);
        if (videoMatch) {
            const pageParam = url.searchParams.get('p');
            const part = pageParam && BILIBILI_PAGE_RE.test(pageParam) && pageParam !== '1' ? `?p=${pageParam}` : '';
            return `https://www.bilibili.com/video/${videoMatch[1]}${part}`;
        }
        const bangumiMatch = BILIBILI_BANGUMI_RE.exec(url.pathname);
        if (bangumiMatch) return `https://www.bilibili.com/bangumi/play/${bangumiMatch[1]}`;
        return null;
    }
    if (X_HOSTS.has(host)) {
        const status = X_STATUS_RE.exec(url.pathname);
        return status ? `https://x.com/${status[1]}/status/${status[2]}${status[3] ?? ''}` : null;
    }
    // 步骤 3：其余站点去除 hash 后保留规范化 href。
    url.hash = '';
    return url.href;
}
