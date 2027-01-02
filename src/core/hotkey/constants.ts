/**
 * @file src/core/hotkey/constants.ts
 * 文件职责：集中维护 FluentRead 快捷键系统的修饰键目录、普通键目录、指针手势常量、位掩码与常见系统快捷键冲突表。
 * 主要内容：导出 MODIFIER_KEYS、POINTER_GESTURE_SHORTCUTS、REGULAR_KEYS、ParsedHotkey、MODIFIER_ALIAS_TO_KEY、REGULAR_CODE_KEYS、PRESSED_NAMED_KEYS、HOTKEY_MODIFIER_BITS、HOTKEY_SPECIAL_KEY_MAPPINGS、MODIFIER_ONLY_HOTKEYS 与 COMMON_HOTKEY_CONFLICTS。
 * 模块边界：位于 src/core/hotkey 叶子数据层，零运行时导入与副作用，供同目录 matching.ts 与 index.ts 单向复用，严禁依赖存储、网络或浏览器 UI。
 */

// 支持的修饰键目录
export const MODIFIER_KEYS: Record<string, string[]> = {
  ctrl: ['control', 'ctrl'],
  alt: ['alt', 'option'],
  shift: ['shift'],
  meta: ['meta', 'cmd', 'command']
};

/** 悬浮翻译与全文翻译共用的鼠标指针手势标识，不进入键盘组合键解析。 */
export const POINTER_GESTURE_SHORTCUTS = ['DoubleClick', 'LongPress', 'MiddleClick'] as const;
export type PointerGestureShortcut = (typeof POINTER_GESTURE_SHORTCUTS)[number];

// 支持的普通按键目录
export const REGULAR_KEYS = {
  // 字母
  a: 'a', b: 'b', c: 'c', d: 'd', e: 'e', f: 'f', g: 'g', h: 'h', i: 'i', j: 'j',
  k: 'k', l: 'l', m: 'm', n: 'n', o: 'o', p: 'p', q: 'q', r: 'r', s: 's', t: 't',
  u: 'u', v: 'v', w: 'w', x: 'x', y: 'y', z: 'z',
  // 数字
  '0': '0', '1': '1', '2': '2', '3': '3', '4': '4', '5': '5', '6': '6', '7': '7', '8': '8', '9': '9',
  // 功能键
  f1: 'f1', f2: 'f2', f3: 'f3', f4: 'f4', f5: 'f5', f6: 'f6',
  f7: 'f7', f8: 'f8', f9: 'f9', f10: 'f10', f11: 'f11', f12: 'f12',
  // 特殊键
  space: 'space',
  enter: 'enter',
  escape: 'escape',
  tab: 'tab',
  backspace: 'backspace',
  delete: 'delete',
  insert: 'insert',
  home: 'home',
  end: 'end',
  pageup: 'pageup',
  pagedown: 'pagedown',
  arrowup: 'arrowup',
  arrowdown: 'arrowdown',
  arrowleft: 'arrowleft',
  arrowright: 'arrowright',
  // 符号键
  '`': '`', '~': '~',
  '-': '-', '_': '_',
  '=': '=', '+': '+',
  '[': '[', '{': '{',
  ']': ']', '}': '}',
  '\\': '\\', '|': '|',
  ';': ';', ':': ':',
  "'": "'", '"': '"',
  ',': ',', '<': '<',
  '.': '.', '>': '>',
  '/': '/', '?': '?',
} as const;

/** 快捷键解析结果接口。 */
export interface ParsedHotkey {
  modifiers: string[];
  key: string;
  isValid: boolean;
  displayName: string;
  errorMessage?: string;
}

export const MODIFIER_ALIAS_TO_KEY: ReadonlyMap<string, string> = new Map(
  Object.entries(MODIFIER_KEYS).flatMap(([modifierKey, aliases]) => aliases.map((alias) => [alias, modifierKey] as const)),
);

export const REGULAR_CODE_KEYS: Readonly<Record<string, keyof typeof REGULAR_KEYS>> = {
  backquote: '`',
  minus: '-',
  equal: '=',
  bracketleft: '[',
  bracketright: ']',
  backslash: '\\',
  intlbackslash: '\\',
  semicolon: ';',
  quote: "'",
  comma: ',',
  period: '.',
  slash: '/',
};

export const PRESSED_NAMED_KEYS: ReadonlySet<string> = new Set([
  'escape', 'enter', 'space', 'tab', 'backspace', 'delete', 'insert',
  'home', 'end', 'pageup', 'pagedown', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
]);

export const HOTKEY_MODIFIER_BITS: Readonly<Record<string, number>> = Object.assign(Object.create(null), {
  ctrl: 1,
  alt: 2,
  shift: 4,
  meta: 8,
});

export const HOTKEY_CTRL_ALT_MASK = 3;

export const HOTKEY_SPECIAL_KEY_MAPPINGS: Readonly<Record<string, readonly string[]>> = {
  space: [' ', 'space'],
  enter: ['enter', 'return'],
  escape: ['escape', 'esc'],
  backspace: ['backspace'],
  delete: ['delete', 'del'],
  tab: ['tab'],
  arrowup: ['arrowup', 'up'],
  arrowdown: ['arrowdown', 'down'],
  arrowleft: ['arrowleft', 'left'],
  arrowright: ['arrowright', 'right'],
};

export const MODIFIER_ONLY_HOTKEYS: Readonly<Record<string, { eventKey: string; bit: number }>> = {
  Control: { eventKey: 'control', bit: 1 },
  Alt: { eventKey: 'alt', bit: 2 },
  Shift: { eventKey: 'shift', bit: 4 },
};

export const COMMON_HOTKEY_CONFLICTS: ReadonlyMap<string, ReadonlyMap<number, string>> = (() => {
  const byKey = new Map<string, Map<number, string>>();
  const entries = [
    // Windows/Linux 系统快捷键
    [['ctrl'], 'c', '复制'],
    [['ctrl'], 'v', '粘贴'],
    [['ctrl'], 'x', '剪切'],
    [['ctrl'], 'z', '撤销'],
    [['ctrl'], 'y', '重做'],
    [['ctrl'], 'a', '全选'],
    [['ctrl'], 's', '保存'],
    [['ctrl'], 'o', '打开'],
    [['ctrl'], 'n', '新建'],
    [['ctrl'], 'w', '关闭标签页'],
    [['ctrl'], 't', '新建标签页'],
    [['ctrl'], 'r', '刷新页面'],
    [['ctrl'], 'f', '查找'],
    [['ctrl'], 'h', '历史记录'],
    [['ctrl'], 'd', '添加书签'],
    [['alt'], 'f4', '关闭程序'],
    [['ctrl', 'shift'], 't', '重新打开关闭的标签页'],
    [['ctrl', 'shift'], 'n', '无痕模式'],
    [['ctrl', 'shift'], 'delete', '清除浏览数据'],
    // macOS 系统快捷键（兼容手动构造的 meta 组合检测）
    [['meta'], 'c', '复制'],
    [['meta'], 'v', '粘贴'],
    [['meta'], 'x', '剪切'],
    [['meta'], 'z', '撤销'],
    [['meta'], 'a', '全选'],
    [['meta'], 's', '保存'],
    [['meta'], 'o', '打开'],
    [['meta'], 'n', '新建'],
    [['meta'], 'w', '关闭标签页'],
    [['meta'], 't', '新建标签页'],
    [['meta'], 'r', '刷新页面'],
    [['meta'], 'f', '查找'],
    [['meta'], 'q', '退出程序'],
    [['meta'], 'space', 'Spotlight搜索'],
  ] as const;
  for (const [mods, key, desc] of entries) {
    let mask = 0;
    for (const mod of mods) mask |= HOTKEY_MODIFIER_BITS[mod];
    const sig = (mods.length << 4) | mask;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = new Map<number, string>();
      byKey.set(key, bucket);
    }
    bucket.set(sig, desc);
  }
  return byKey;
})();
