/**
 * @file src/core/site-adaptation/subscriptionTypes.ts
 * 文件职责：集中声明多源站点规则订阅的信任层级、注册表限额、快照模型与变更结果契约类型。
 * 主要内容：导出 `SubscriptionTrustTier`、`SUBSCRIPTION_REGISTRY_LIMITS`、`SiteRuleSubscriptionSnapshot`、`SiteRuleSubscriptionSource`、`SiteRuleSubscriptionRegistry`、`RegisterSubscriptionInput`、`CommitSourceSnapshotInput`、`CommitVerifiedSourceSnapshotInput` 与 `SubscriptionMutationResult`。
 * 模块边界：位于 `src/core/site-adaptation` 纯类型与常量层，消除 `subscriptions.ts` 与 `subscriptionMerge.ts` 之间的类型反向引用，不包含运行时业务逻辑或副作用。
 */

import {COMMUNITY_SUBSCRIPTION_LIMITS} from './manifest';
import {SITE_RULE_LIMITS} from './schema';
import type {SiteRulePack} from './types';

export type SubscriptionTrustTier = 'official' | 'community';

export const SUBSCRIPTION_REGISTRY_LIMITS = Object.freeze({
    maxSources: COMMUNITY_SUBSCRIPTION_LIMITS.maxSources,
    maxOfficialBytes: SITE_RULE_LIMITS.bytes,
    maxCommunityBytes: COMMUNITY_SUBSCRIPTION_LIMITS.maxBytes,
});

export interface SiteRuleSubscriptionSnapshot {
    version: number;
    etag: string | null;
    sha256: string;
    pack: SiteRulePack;
    updatedAt: number;
    signatureKeyId?: string;
}

export interface SiteRuleSubscriptionSource {
    id: string;
    name: string;
    url: string;
    tier: SubscriptionTrustTier;
    enabled: boolean;
    priority: number;
    requireSignature?: boolean;
    active: SiteRuleSubscriptionSnapshot | null;
    previous: SiteRuleSubscriptionSnapshot | null;
    lastError: string | null;
    lastCheckedAt: number | null;
}

export interface SiteRuleSubscriptionRegistry {
    version: 1;
    sources: SiteRuleSubscriptionSource[];
}

export interface RegisterSubscriptionInput {
    id: string;
    name: string;
    url: string;
    tier: SubscriptionTrustTier;
    enabled?: boolean;
    priority?: number;
    requireSignature?: boolean;
}

export interface CommitSourceSnapshotInput {
    rawText: string;
    pack: SiteRulePack;
    version: number;
    etag?: string | null;
    expectedSha256?: string;
    now: number;
    protectedRuleIds?: ReadonlySet<string>;
    verifiedSignatureKeyId?: string;
}

export interface CommitVerifiedSourceSnapshotInput extends Omit<CommitSourceSnapshotInput, 'verifiedSignatureKeyId'> {
    signature?: string;
    keyId?: string;
    requireSignature?: boolean;
    trustedKeys?: Readonly<Record<string, string | CryptoKey>>;
    signingContext?: string;
    subtle?: SubtleCrypto | null;
}

export type SubscriptionMutationResult<T> =
    | {ok: true; value: T}
    | {ok: false; reason: string};
