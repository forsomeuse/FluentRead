/**
 * @file src/core/hotkey/matching.ts
 * 文件职责：实现键盘事件的逻辑键归一化、按住键位跟踪、位掩码组合匹配、纯修饰键匹配以及系统快捷键冲突诊断。
 * 主要内容：导出 normalizeHotkeyEventKey、addPressedHotkeyEventKey、deletePressedHotkeyEventKey、matchesHotkeyParts、matchesHotkey、resolveConfiguredHotkey、matchesModifierOnlyHotkey 与 validateHotkeyConflicts，兼容欧洲 AltGr 布局与非 QWERTY 按键回退。
 * 模块边界：位于 src/core/hotkey 中间层，仅单向依赖同目录 constants.ts；不维护解析缓存、不读取扩展存储、不挂载 DOM 监听或 UI 组件。
 */

import {
  COMMON_HOTKEY_CONFLICTS,
  HOTKEY_CTRL_ALT_MASK,
  HOTKEY_MODIFIER_BITS,
  HOTKEY_SPECIAL_KEY_MAPPINGS,
  MODIFIER_ONLY_HOTKEYS,
  PRESSED_NAMED_KEYS,
  REGULAR_CODE_KEYS,
  REGULAR_KEYS,
  type ParsedHotkey,
} from './constants';

/** 将物理键盘 code 映射为统一的逻辑按键名称，未识别时返回空串。 */
function normalizeHotkeyEventCode(code: string | undefined): string {
  const normalizedCode = typeof code === 'string' ? code.toLowerCase() : '';
  if (normalizedCode.startsWith('key')) return normalizedCode.slice(3);
  if (normalizedCode.startsWith('digit')) return normalizedCode.slice(5);
  if (Object.hasOwn(REGULAR_CODE_KEYS, normalizedCode)) return REGULAR_CODE_KEYS[normalizedCode];
  if (Object.hasOwn(REGULAR_KEYS, normalizedCode)) return normalizedCode;
  return '';
}

/**
 * 将键盘事件收敛为录制器与运行时共享的逻辑按键。支持的可打印字符优先使用
 * `event.key`，因此非 QWERTY 布局会执行用户实际录下的字符；当 Option 等
 * 修饰键把字符变成不可配置字形时，则回退到稳定的物理 `code`。
 * 页面事件的字段在运行时可能缺失或不是字符串；这类字段按空串处理，仍可回退有效 code。
 */
export function normalizeHotkeyEventKey(event: Pick<KeyboardEvent, 'key' | 'code'>): string {
  // 步骤 1：优先归一化修饰键与空格键别名。
  const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
  if (key === 'control' || key === 'ctrl') return 'ctrl';
  if (key === 'alt' || key === 'option') return 'alt';
  if (key === 'shift') return 'shift';
  if (key === 'meta' || key === 'command') return 'meta';
  if (key === ' ' || key === 'spacebar') return 'space';

  // 步骤 2：可打印单字符直接查表，被修饰键改变时回退到物理 code。
  if (key.length === 1) {
    if (Object.hasOwn(REGULAR_KEYS, key)) return key;
    return normalizeHotkeyEventCode(event.code) || key;
  }

  // 步骤 3：过滤未识别/输入法合成占位键，其余命名键原样保留。
  if (key && key !== 'unidentified' && key !== 'dead' && key !== 'process') return key;
  return normalizeHotkeyEventCode(event.code) || key;
}

/** 修饰键由事件标志维护，CapsLock、AltGraph 等不可配置键不进入组合，避免改变既有匹配范围。 */
function pressedHotkeyEventKey(event: Pick<KeyboardEvent, 'key' | 'code'>): string {
  const key = normalizeHotkeyEventKey(event);
  return key.length === 1 || /^f\d+$/u.test(key) || PRESSED_NAMED_KEYS.has(key) ? key : '';
}

/**
 * 记录按住组合中的非修饰键。页面运行时必须与录制器使用同一逻辑按键，并按物理 code
 * 记住按下时的结果：先松开 Shift 或 Option 会改变同一物理键 keyup 的 event.key。
 */
export function addPressedHotkeyEventKey(
  event: Pick<KeyboardEvent, 'key' | 'code'>,
  pressed: Set<string>,
  keyByCode: Map<string, string>,
): void {
  const key = pressedHotkeyEventKey(event);
  if (!key) return;
  pressed.add(key);
  if (typeof event.code === 'string' && event.code) keyByCode.set(event.code, key);
}

/** 按物理 code 移除按下时记录的逻辑键；缺少记录时退回当前事件的归一化结果。 */
export function deletePressedHotkeyEventKey(
  event: Pick<KeyboardEvent, 'key' | 'code'>,
  pressed: Set<string>,
  keyByCode: Map<string, string>,
): void {
  const code = typeof event.code === 'string' ? event.code : '';
  const key = (code && keyByCode.get(code)) || pressedHotkeyEventKey(event);
  if (code) keyByCode.delete(code);
  if (key) pressed.delete(key);
}

/** 按预计算的修饰键位掩码和普通键匹配键盘事件，排除欧洲键盘 AltGr 伪 Ctrl+Alt。 */
export function matchesHotkeyParts(
  event: KeyboardEvent,
  requiredMask: number,
  key: string,
  specialMatches: readonly string[] | undefined,
): boolean {
  // 步骤 1：构造事件当前 4-bit 修饰键掩码并要求精确相等。
  const actualMask =
    (event.ctrlKey ? 1 : 0)
    | (event.altKey ? 2 : 0)
    | (event.shiftKey ? 4 : 0)
    | (event.metaKey ? 8 : 0);
  if (requiredMask !== actualMask) return false;

  // 步骤 2：欧洲键盘布局的 AltGr 在浏览器中会同时置位 ctrlKey 与 altKey，避免误判为 Ctrl+Alt 组合键。
  if (
    (requiredMask & HOTKEY_CTRL_ALT_MASK) === HOTKEY_CTRL_ALT_MASK
    && typeof event.getModifierState === 'function'
    && event.getModifierState('AltGraph')
  ) {
    return false;
  }

  // 步骤 3：归一化并匹配普通键或特殊键别名列表。
  const eventKey = normalizeHotkeyEventKey(event);
  return specialMatches ? specialMatches.includes(eventKey) : eventKey === key;
}

/**
 * 检查事件是否匹配指定的快捷键
 * @param event 键盘事件
 * @param parsedHotkey 解析后的快捷键
 * @returns 是否匹配
 */
export function matchesHotkey(event: KeyboardEvent, parsedHotkey: ParsedHotkey): boolean {
  // 步骤 1：拒绝无效解析结果并计算修饰键位掩码。
  if (!parsedHotkey.isValid) return false;
  let requiredMask = 0;
  for (const modifier of parsedHotkey.modifiers) {
    const bit = HOTKEY_MODIFIER_BITS[modifier];
    if (!bit) return false;
    requiredMask |= bit;
  }

  // 步骤 2：查找特殊键别名映射并委托底层位掩码匹配。
  const specialMatches = Object.hasOwn(HOTKEY_SPECIAL_KEY_MAPPINGS, parsedHotkey.key)
    ? HOTKEY_SPECIAL_KEY_MAPPINGS[parsedHotkey.key]
    : undefined;
  return matchesHotkeyParts(event, requiredMask, parsedHotkey.key, specialMatches);
}

export type HotkeyModifierState = Pick<KeyboardEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'> & {
  key?: string;
};

/** 将预设或自定义配置解析为 runtime 使用的快捷键字符串。 */
export function resolveConfiguredHotkey(configuredHotkey: string | undefined, customHotkey: string | undefined): string {
  const configured = typeof configuredHotkey === 'string' ? configuredHotkey.trim() : '';
  if (configured === 'custom') return typeof customHotkey === 'string' ? customHotkey.trim() : '';
  return configured;
}

/** 匹配仅含 Ctrl/Alt/Shift、用作划词修饰键的快捷键。 */
export function matchesModifierOnlyHotkey(event: HotkeyModifierState, hotkey: string): boolean {
  // 步骤 1：校验预设纯修饰键名称与事件 key 匹配。
  const definition = Object.hasOwn(MODIFIER_ONLY_HOTKEYS, hotkey) ? MODIFIER_ONLY_HOTKEYS[hotkey] : undefined;
  if (!definition || typeof event.key !== 'string' || event.key.toLowerCase() !== definition.eventKey) return false;

  // 步骤 2：确保没有其他多余修饰键同时按下。
  const actualMask =
    (event.ctrlKey ? 1 : 0)
    | (event.altKey ? 2 : 0)
    | (event.shiftKey ? 4 : 0)
    | (event.metaKey ? 8 : 0);
  return actualMask === definition.bit;
}

/**
 * 验证快捷键是否与系统快捷键冲突
 * @param parsedHotkey 解析后的快捷键
 * @returns 冲突信息
 */
export function validateHotkeyConflicts(parsedHotkey: ParsedHotkey): {
  hasConflict: boolean;
  conflictDescription?: string
} {
  // 步骤 1：忽略无效快捷键并按普通键查找冲突桶。
  if (!parsedHotkey.isValid) {
    return { hasConflict: false };
  }
  const keyBucket = COMMON_HOTKEY_CONFLICTS.get(parsedHotkey.key);
  if (!keyBucket) {
    return { hasConflict: false };
  }

  // 步骤 2：计算修饰键签名并命中系统快捷键描述。
  let mask = 0;
  for (const mod of parsedHotkey.modifiers) mask |= HOTKEY_MODIFIER_BITS[mod];
  const conflictDesc = keyBucket.get((parsedHotkey.modifiers.length << 4) | mask);
  if (conflictDesc) {
    return {
      hasConflict: true,
      conflictDescription: `与系统快捷键冲突: ${conflictDesc}`,
    };
  }

  return { hasConflict: false };
}
