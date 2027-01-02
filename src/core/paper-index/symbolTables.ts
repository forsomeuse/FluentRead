/**
 * @file src/core/paper-index/symbolTables.ts
 * 文件职责：保存学术论文数学符号格式化与归一化所需的 LaTeX/Unicode 映射表及基础转换函数。
 * 主要内容：提供希腊字母、花体、黑板粗体、重音组合符与 Unicode 上下标映射表，导出 replaceLatexCommands、mapScriptChars、formatPaperSymbolDisplay 与 stripMathFormatting，把裸 LaTeX 符号转换为可读排版文本或统一规范键。
 * 模块边界：位于 src/core/paper-index 叶子层，零运行时导入，不依赖 DOM、MathML 渲染器或外部数学库。
 */

const LATEX_GREEK_TO_UNICODE: Readonly<Record<string, string>> = {
    '\\alpha': 'α',
    '\\beta': 'β',
    '\\gamma': 'γ',
    '\\delta': 'δ',
    '\\epsilon': 'ε',
    '\\varepsilon': 'ε',
    '\\zeta': 'ζ',
    '\\eta': 'η',
    '\\theta': 'θ',
    '\\vartheta': 'θ',
    '\\iota': 'ι',
    '\\kappa': 'κ',
    '\\lambda': 'λ',
    '\\mu': 'μ',
    '\\nu': 'ν',
    '\\xi': 'ξ',
    '\\pi': 'π',
    '\\rho': 'ρ',
    '\\sigma': 'σ',
    '\\tau': 'τ',
    '\\phi': 'φ',
    '\\varphi': 'φ',
    '\\chi': 'χ',
    '\\psi': 'ψ',
    '\\omega': 'ω',
    '\\Gamma': 'Γ',
    '\\Delta': 'Δ',
    '\\Theta': 'Θ',
    '\\Lambda': 'Λ',
    '\\Xi': 'Ξ',
    '\\Pi': 'Π',
    '\\Sigma': 'Σ',
    '\\Phi': 'Φ',
    '\\Psi': 'Ψ',
    '\\Omega': 'Ω',
};

const LATEX_MATHCAL_TO_UNICODE: Readonly<Record<string, string>> = {
    A: '𝒜', B: 'ℬ', C: '𝒞', D: '𝒟', E: 'ℰ', F: 'ℱ', G: '𝒢', H: 'ℋ', I: 'ℐ',
    J: '𝒥', K: '𝒦', L: 'ℒ', M: 'ℳ', N: '𝒩', O: '𝒪', P: '𝒫', Q: '𝒬', R: 'ℛ',
    S: '𝒮', T: '𝒯', U: '𝒰', V: '𝒱', W: '𝒲', X: '𝒳', Y: '𝒴', Z: '𝒵',
};

const LATEX_MATHBB_TO_UNICODE: Readonly<Record<string, string>> = {
    C: 'ℂ', E: '𝔼', H: 'ℍ', I: '𝕀', N: 'ℕ', P: 'ℙ', Q: 'ℚ', R: 'ℝ', Z: 'ℤ',
};

const LATEX_MISC_TO_UNICODE: Readonly<Record<string, string>> = {
    '\\ell': 'ℓ',
    '\\infty': '∞',
    '\\prime': '′',
    '\\ast': '∗',
    '\\star': '⋆',
    '\\times': '×',
    '\\cdot': '·',
};

const LATEX_ACCENT_COMBINING: Readonly<Record<string, string>> = {
    hat: '\u0302',
    tilde: '\u0303',
    bar: '\u0304',
    overline: '\u0304',
    vec: '\u20D7',
};

const UNICODE_SUBSCRIPT_MAP: Readonly<Record<string, string>> = {
    '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
    '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
    a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ', r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
    β: 'ᵦ', γ: 'ᵧ', ρ: 'ᵨ', φ: 'ᵩ', χ: 'ᵪ',
};

const UNICODE_SUPERSCRIPT_MAP: Readonly<Record<string, string>> = {
    '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
    '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', "'": '′',
    a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ', g: 'ᵍ', h: 'ʰ', i: 'ⁱ', j: 'ʲ', k: 'ᵏ', l: 'ˡ', m: 'ᵐ', n: 'ⁿ', o: 'ᵒ', p: 'ᵖ', r: 'ʳ', s: 'ˢ', t: 'ᵗ', u: 'ᵘ', v: 'ᵛ', w: 'ʷ', x: 'ˣ', y: 'ʸ', z: 'ᶻ',
    H: 'ᴴ', I: 'ᴵ', K: 'ᴷ', L: 'ᴸ', M: 'ᴹ', N: 'ᴺ', P: 'ᴾ', R: 'ᴿ', T: 'ᵀ', V: 'ⱽ', W: 'ᵂ',
};

const MATH_DECORATION_PATTERN = /\\(?:mathcal|mathbb|mathbf|boldsymbol|mathrm|mathit|text|operatorname|hat|tilde|bar|vec|overline|underline)\{([^{}]+)\}/gu;
const DISPLAY_UNWRAP_PATTERN = /\\(?:mathbf|boldsymbol|mathrm|mathit|text|operatorname|underline)\{([^{}]+)\}/gu;

const LATEX_COMMAND_TO_UNICODE: Readonly<Record<string, string>> = {
    ...LATEX_GREEK_TO_UNICODE,
    ...LATEX_MISC_TO_UNICODE,
};

const LATEX_COMMAND_PATTERN = new RegExp(
    `\\\\(?:${Object.keys(LATEX_COMMAND_TO_UNICODE)
        .map(cmd => cmd.slice(1))
        .sort((a, b) => b.length - a.length)
        .join('|')})(?![A-Za-z])`,
    'gu',
);

/** 将支持的希腊字母与杂项 LaTeX 命令替换为对应 Unicode 字符。 */
export function replaceLatexCommands(input: string): string {
    if (!input.includes('\\')) return input;
    return input.replace(LATEX_COMMAND_PATTERN, match => LATEX_COMMAND_TO_UNICODE[match]!);
}

/** 将上下标内容逐字符映射为 Unicode 上下标字符，超出上限或存在未收录字符时返回 null。 */
export function mapScriptChars(content: string, table: Readonly<Record<string, string>>, maxLength: number): string | null {
    // 步骤 1：校验长度范围并按 Unicode 码点拆分字符。
    const chars = [...content];
    if (!chars.length || chars.length > maxLength) return null;

    // 步骤 2：逐字符查表拼接，任一缺失立即回退。
    let mapped = '';
    for (const ch of chars) {
        const glyph = table[ch];
        if (!glyph) return null;
        mapped += glyph;
    }
    return mapped;
}

/**
 * 将数学符号格式化为清晰优雅的可读排版文本（避免直接将裸 LaTeX 源码如 `\theta_t` 当主标题）。
 * 例如：`\theta_t` -> `θₜ`、`\mathcal{L}_{\text{cal}}` -> `ℒ_cal`、`W_Q^{(l)}` -> `W_Q⁽ˡ⁾`。
 */
export function formatPaperSymbolDisplay(displayText: string, displayLatex?: string): string {
    // 步骤 1：剥离外层美元符号并替换花体与黑板粗体字母。
    const raw = (displayLatex?.trim() || displayText.trim()).replace(/^\$+|\$+$/gu, '').trim();
    if (!raw) return '';
    let current = raw;
    current = current.replace(/\\mathcal\{([A-Z])\}/gu, (_, letter: string) => LATEX_MATHCAL_TO_UNICODE[letter]!);
    current = current.replace(/\\mathbb\{([A-Z])\}/gu, (_, letter: string) => LATEX_MATHBB_TO_UNICODE[letter] ?? letter);

    // 步骤 2：迭代剥离字体/文本修饰包装并将希腊与杂项命令转为 Unicode。
    let previous = '';
    while (current !== previous) {
        previous = current;
        current = current.replace(DISPLAY_UNWRAP_PATTERN, '$1');
    }
    current = replaceLatexCommands(current);
    current = current.replace(/\\(hat|tilde|bar|overline|vec)\{([^{}]+)\}/gu, (_, kind: string, inner: string) => {
        const mark = LATEX_ACCENT_COMBINING[kind]!;
        return `${inner.trim()}${mark}`;
    });

    // 步骤 3：转换短上下标为 Unicode 字形并清理残留花括号与空白。
    current = current.replace(/_(?:\{([^{}]+)\}|([A-Za-z0-9α-ωΑ-Ω]))/gu, (_, braced?: string, single?: string) => {
        const content = (braced ?? single)!.replace(/\s+/gu, '');
        return mapScriptChars(content, UNICODE_SUBSCRIPT_MAP, 4) ?? `_${content}`;
    });
    current = current.replace(/\^(?:\{([^{}]+)\}|([A-Za-z0-9*′']))/gu, (_, braced?: string, single?: string) => {
        const content = (braced ?? single)!.replace(/\s+/gu, '');
        return mapScriptChars(content, UNICODE_SUPERSCRIPT_MAP, 6) ?? `^${content}`;
    });
    return current.replace(/[{}]/gu, '').replace(/\s+/gu, '');
}

/** 剥离数学符号外层 LaTeX 修饰命令并转换为紧凑 Unicode 规范形式。 */
export function stripMathFormatting(raw: string): string {
    let current = raw.replace(/^\$+|\$+$/gu, '').trim();
    let previous = '';
    while (current !== previous) {
        previous = current;
        current = current.replace(MATH_DECORATION_PATTERN, '$1');
    }
    return replaceLatexCommands(current).replace(/\s+/gu, '');
}
