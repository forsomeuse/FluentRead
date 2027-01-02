/**
 * @file src/core/site-adaptation/subscriptionMerge.ts
 * 文件职责：实现多源站点规则订阅的确定性分层合并引擎，处理 `user > official > community > builtin` 优先级与差分补丁叠加。
 * 主要内容：提供按 `(priority 升序, id 字典序)` 稳定的源排序、单包规则/模板增量合并（支持高层 `+`/`-` 选择器差分补丁优先继承低层最新规则）以及受保护规则隔离与停用剔除逻辑。
 * 模块边界：位于 `src/core/site-adaptation` 纯领域层，仅消费已解析规则包与注册表快照，不涉及注册表写操作、网络请求、存储或动态求值。
 */

import {resolveSiteRuleOverride} from './ruleOverride';
import type {SiteRuleSubscriptionRegistry, SiteRuleSubscriptionSnapshot, SiteRuleSubscriptionSource} from './subscriptionTypes';
import type {SiteRecipe, SiteRule, SiteRulePack} from './types';

export interface MergedSubscriptionPackInput {
    registry: SiteRuleSubscriptionRegistry;
    builtinPack?: SiteRulePack | null;
    userPack?: SiteRulePack | null;
    disabledRuleIds?: readonly string[];
    protectedRuleIds?: ReadonlySet<string>;
}

/** 在同一信任层级内按 priority 升序、再按源 ID 字典序确定性排列订阅源。 */
function compareSourcesDeterministically(left: SiteRuleSubscriptionSource, right: SiteRuleSubscriptionSource): number {
    if (left.priority !== right.priority) return left.priority - right.priority;
    return left.id.localeCompare(right.id);
}

/** 将单个规则包的模板与规则合入目标映射，带 `+`/`-` 前缀的高层规则优先基于低层最新规则执行差分补丁。 */
function applyPack(
    targetProfiles: Record<string, SiteRecipe>,
    targetRules: Map<string, SiteRule>,
    pack: SiteRulePack,
    blockedRuleIds?: ReadonlySet<string>,
): void {
    // 步骤 1：构造承载已合并模板的继承视图，先于模板覆盖解析差分补丁规则。
    const inherited: SiteRulePack = {version: 1, profiles: targetProfiles, rules: []};
    const accepted = pack.rules
        .filter((rule) => !blockedRuleIds?.has(rule.id))
        .map((rule) => resolveSiteRuleOverride(pack, rule, (id) => {
            const base = targetRules.get(id);
            return base && {pack: inherited, rule: base, isBuiltin: false};
        }));
    // 步骤 2：合并本层模板并按规则 ID 写入或替换最终规则映射。
    if (pack.profiles) {
        for (const [id, recipe] of Object.entries(pack.profiles)) {
            targetProfiles[id] = recipe;
        }
    }
    for (const rule of accepted) {
        targetRules.set(rule.id, rule);
    }
}

/**
 * 确定性多源站点规则合并引擎：
 * 优先级严格满足 `user > official > community`（可选 `builtinPack` 作为最低基线），
 * 同信任层级内按 `(priority 升序, id 字典序)` 稳定覆盖，最后移除 `disabledRuleIds`。
 */
export function mergeSubscriptionRulePacks(input: MergedSubscriptionPackInput): SiteRulePack {
    // 步骤 1：初始化合并映射并先加载最低优先级的内置基线规则包。
    const profiles: Record<string, SiteRecipe> = {};
    const rules = new Map<string, SiteRule>();
    const protectedIds = input.protectedRuleIds ?? new Set<string>();

    if (input.builtinPack) {
        applyPack(profiles, rules, input.builtinPack);
    }

    // 步骤 2：筛选已启用且已有快照的订阅源，依次叠加社区层（过滤受保护 ID）与官方层。
    const activeEnabled = input.registry.sources.filter(
        (source): source is SiteRuleSubscriptionSource & {active: SiteRuleSubscriptionSnapshot} =>
            source.enabled && source.active !== null,
    );

    const communitySources = activeEnabled
        .filter((source) => source.tier === 'community')
        .sort(compareSourcesDeterministically);
    for (const source of communitySources) {
        applyPack(profiles, rules, source.active.pack, protectedIds);
    }

    const officialSources = activeEnabled
        .filter((source) => source.tier === 'official')
        .sort(compareSourcesDeterministically);
    for (const source of officialSources) {
        applyPack(profiles, rules, source.active.pack);
    }

    // 步骤 3：叠加最高优先级的用户自定义规则包并剔除停用规则 ID。
    if (input.userPack) {
        applyPack(profiles, rules, input.userPack);
    }

    for (const disabledId of input.disabledRuleIds ?? []) {
        rules.delete(disabledId);
    }

    const mergedRules = [...rules.values()];
    return Object.keys(profiles).length > 0
        ? {version: 1, profiles, rules: mergedRules}
        : {version: 1, rules: mergedRules};
}
