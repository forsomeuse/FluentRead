/**
 * @file src/core/hotkey/index.ts
 * 文件职责：解析、规范化并匹配 FluentRead 的组合快捷键与鼠标指针手势，作为划词、悬浮和其他触发器共享的键盘规则门面。
 * 主要内容：维护平台无关与平台相关有界解析缓存，解析自定义快捷键字符串并生成规范串与显示名；同时重导出 constants.ts 与 matching.ts 的全部公开符号以保持 100% 兼容出口。
 * 模块边界：本文件属于 core 领域层，仅单向依赖同目录 constants.ts 与 matching.ts；不直接读写浏览器存储、不发起网络请求、不挂载 Vue/WXT 入口。
 */

import {
  HOTKEY_MODIFIER_BITS,
  HOTKEY_SPECIAL_KEY_MAPPINGS,
  MODIFIER_ALIAS_TO_KEY,
  MODIFIER_KEYS,
  MODIFIER_ONLY_HOTKEYS,
  POINTER_GESTURE_SHORTCUTS,
  REGULAR_KEYS,
  type ParsedHotkey,
  type PointerGestureShortcut,
} from './constants';
import {
  addPressedHotkeyEventKey,
  deletePressedHotkeyEventKey,
  matchesHotkey,
  matchesHotkeyParts,
  matchesModifierOnlyHotkey,
  normalizeHotkeyEventKey,
  resolveConfiguredHotkey,
  validateHotkeyConflicts,
} from './matching';

export {
  MODIFIER_KEYS,
  POINTER_GESTURE_SHORTCUTS,
  REGULAR_KEYS,
  addPressedHotkeyEventKey,
  deletePressedHotkeyEventKey,
  matchesHotkey,
  matchesModifierOnlyHotkey,
  normalizeHotkeyEventKey,
  resolveConfiguredHotkey,
  validateHotkeyConflicts,
  type ParsedHotkey,
  type PointerGestureShortcut,
};

/** 判断配置项是否为受支持的鼠标指针手势（双击、长按或滚轮单击）。 */
export function isPointerGestureShortcut(value: unknown): value is PointerGestureShortcut {
  return typeof value === 'string' && (POINTER_GESTURE_SHORTCUTS as readonly string[]).includes(value.trim());
}

interface CachedHotkeyEntry {
  readonly parsed: ParsedHotkey;
  readonly requiredMask: number;
  readonly specialMatches: readonly string[] | undefined;
  readonly canonical: string;
}

const macHotkeyCache = new Map<string, CachedHotkeyEntry>();
const otherHotkeyCache = new Map<string, CachedHotkeyEntry>();
const MAX_PARSED_HOTKEY_CACHE = 128;

const MAC_PLATFORM_PATTERN = /Mac|iPod|iPhone|iPad/;
const FUNCTION_KEY_PATTERN = /^f\d+$/u;
const SINGLE_LETTER_PATTERN = /^[a-z]$/;
let cachedPlatform: string | undefined;
let cachedIsMac = false;

/** 判断当前运行平台是否为 Apple 系，并缓存 navigator.platform 检测结果。 */
function isMacPlatform(): boolean {
  const platform = typeof navigator !== 'undefined' ? navigator.platform : '';
  if (platform !== cachedPlatform) {
    cachedPlatform = platform;
    cachedIsMac = MAC_PLATFORM_PATTERN.test(platform);
  }
  return cachedIsMac;
}

const CANONICAL_MODIFIER_ORDER: ReadonlyArray<readonly [string, string]> = [
  ['ctrl', 'Ctrl'],
  ['alt', 'Alt'],
  ['shift', 'Shift'],
];

/** 按固定修饰键顺序（Ctrl → Alt → Shift）构建平台无关的规范快捷键串。 */
function buildCanonicalHotkey(parsed: ParsedHotkey): string {
  // 步骤 1：无效快捷键直接返回空串，按固定顺序收集修饰键显示标签。
  if (!parsed.isValid) return '';
  const orderedModifiers: string[] = [];
  for (const [modifier, label] of CANONICAL_MODIFIER_ORDER) {
    if (parsed.modifiers.includes(modifier)) orderedModifiers.push(label);
  }

  // 步骤 2：统一普通键大小写格式并拼接最终规范字符串。
  const key = FUNCTION_KEY_PATTERN.test(parsed.key)
    ? parsed.key.toUpperCase()
    : parsed.key.length === 1
      ? parsed.key.toUpperCase()
      : `${parsed.key.charAt(0).toUpperCase()}${parsed.key.slice(1)}`;
  return orderedModifiers.length > 0 ? `${orderedModifiers.join('+')}+${key}` : key;
}

/** 读取或构建指定平台对应的快捷键解析缓存条目（超限清空防无界增长）。 */
function getCachedHotkeyEntry(hotkeyString: string, isMac: boolean): CachedHotkeyEntry {
  // 步骤 1：命中对应平台缓存时直接复用。
  const cache = isMac ? macHotkeyCache : otherHotkeyCache;
  const cached = cache.get(hotkeyString);
  if (cached) return cached;

  // 步骤 2：解析并预计算修饰键掩码、特殊键映射与规范字符串。
  const parsed = parseNonEmptyHotkey(hotkeyString, isMac);
  let requiredMask = 0;
  if (parsed.isValid) {
    for (const modifier of parsed.modifiers) requiredMask |= HOTKEY_MODIFIER_BITS[modifier];
  }
  const entry: CachedHotkeyEntry = {
    parsed,
    requiredMask,
    specialMatches: parsed.isValid && Object.hasOwn(HOTKEY_SPECIAL_KEY_MAPPINGS, parsed.key)
      ? HOTKEY_SPECIAL_KEY_MAPPINGS[parsed.key]
      : undefined,
    canonical: buildCanonicalHotkey(parsed),
  };

  // 步骤 3：写入有界缓存并返回结果。
  if (cache.size >= MAX_PARSED_HOTKEY_CACHE) cache.clear();
  cache.set(hotkeyString, entry);
  return entry;
}

/**
 * 解析快捷键字符串
 * @param hotkeyString 快捷键字符串，如 "Ctrl+Alt+T"
 * @returns 解析结果
 */
export function parseHotkey(hotkeyString: string): ParsedHotkey {
  if (!hotkeyString || hotkeyString.trim() === '') {
    return {
      modifiers: [],
      key: '',
      isValid: false,
      displayName: '',
      errorMessage: '快捷键不能为空'
    };
  }
  const parsed = getCachedHotkeyEntry(hotkeyString, isMacPlatform()).parsed;
  return {...parsed, modifiers: [...parsed.modifiers]};
}

/** 解析非空快捷键字符串并校验修饰键、单字母限制与 Meta 禁用规则。 */
function parseNonEmptyHotkey(hotkeyString: string, isMac: boolean): ParsedHotkey {
  // 步骤 1：按加号拆分并兼容以 `+` 本身作为普通键的尾部双空段格式。
  const parts = hotkeyString.toLowerCase().split('+').map(part => part.trim());
  if (parts.length >= 2 && parts.at(-1) === '' && parts.at(-2) === '') {
    parts.splice(-2, 2, '+');
  }

  const modifiers: string[] = [];
  let key = '';

  // 步骤 2：逐段校验修饰键别名与末尾普通按键合法性。
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];

    if (i === parts.length - 1) {
      if (Object.hasOwn(REGULAR_KEYS, part)) {
        key = part;
      } else {
        return {
          modifiers,
          key: part,
          isValid: false,
          displayName: '',
          errorMessage: `不支持的按键: ${part}`
        };
      }
    } else {
      const modifierKey = MODIFIER_ALIAS_TO_KEY.get(part);
      if (modifierKey) {
        if (!modifiers.includes(modifierKey)) {
          modifiers.push(modifierKey);
        }
      } else {
        return {
          modifiers,
          key,
          isValid: false,
          displayName: '',
          errorMessage: `不支持的修饰键: ${part}`
        };
      }
    }
  }

  // 步骤 3：拒绝无修饰键的单字母与被禁用的 CMD/Meta 组合键。
  if (modifiers.length === 0 && SINGLE_LETTER_PATTERN.test(key)) {
    return {
      modifiers,
      key,
      isValid: false,
      displayName: '',
      errorMessage: '单个字母键需要与修饰键组合使用'
    };
  }
  if (modifiers.includes('meta')) {
    return {
      modifiers,
      key,
      isValid: false,
      displayName: '',
      errorMessage: 'CMD 键已被禁用，请使用其他修饰键组合'
    };
  }

  // 步骤 4：生成平台相关显示名称并返回有效结果。
  const displayName = generateDisplayName(modifiers, key, isMac);
  return {
    modifiers,
    key,
    isValid: true,
    displayName,
  };
}

const MAC_MODIFIER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  ctrl: 'Control',
  alt: 'Option',
  shift: 'Shift',
  meta: 'Cmd',
};

const OTHER_MODIFIER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  ctrl: 'Ctrl',
  alt: 'Alt',
  shift: 'Shift',
  meta: 'Win',
};

/**
 * 生成快捷键显示名称
 * @param modifiers 修饰键数组
 * @param key 普通按键
 * @returns 显示名称
 */
function generateDisplayName(modifiers: string[], key: string, isMac: boolean): string {
  const modifierDisplayNames = isMac ? MAC_MODIFIER_DISPLAY_NAMES : OTHER_MODIFIER_DISPLAY_NAMES;
  const keyDisplayName = key.charAt(0).toUpperCase() + key.slice(1);
  const modifierNames = modifiers.map(mod => modifierDisplayNames[mod]);

  return [...modifierNames, keyDisplayName].join('+');
}

/**
 * 把可用快捷键收敛为与平台无关的稳定字符串，便于持久化、去重和跨设备导入。
 * Option 等别名统一保存为 Alt，修饰键顺序固定为 Ctrl → Alt → Shift。
 */
export function canonicalizeHotkey(hotkeyString: string): string {
  if (!hotkeyString || hotkeyString.trim() === '') return '';
  return getCachedHotkeyEntry(hotkeyString, false).canonical;
}

/** 匹配划词快捷键，包括预设的纯修饰键和自定义组合键。 */
export function matchesConfiguredHotkey(event: KeyboardEvent, configuredHotkey: string | undefined, customHotkey = ''): boolean {
  const resolvedHotkey = resolveConfiguredHotkey(configuredHotkey, customHotkey);
  if (!resolvedHotkey || resolvedHotkey === 'none') return false;
  if (Object.hasOwn(MODIFIER_ONLY_HOTKEYS, resolvedHotkey)) {
    return matchesModifierOnlyHotkey(event, resolvedHotkey);
  }
  const entry = getCachedHotkeyEntry(resolvedHotkey, false);
  return entry.parsed.isValid && matchesHotkeyParts(event, entry.requiredMask, entry.parsed.key, entry.specialMatches);
}

/**
 * 仅在低成本按键匹配成功后占用已配置的快捷键。延迟执行的候选检查可能读取选区布局并
 * 检测语言，因此无关的键盘输入绝不能触发该检查。
 */
export function shouldClaimConfiguredHotkey(
  event: KeyboardEvent,
  configuredHotkey: string | undefined,
  customHotkey: string,
  hasCandidate: () => boolean,
): boolean {
  return matchesConfiguredHotkey(event, configuredHotkey, customHotkey) && hasCandidate();
}
