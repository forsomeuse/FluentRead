/**
 * @file src/core/tts/speechProgress.ts
 * 文件职责：把真实音频播放位置和可用句段时间映射成安全的跟读文字范围。
 * 主要内容：校验跨上下文句段、进度和媒体时钟，保留原始字符索引；统一完整词边界与稳定文字片段，没有词时间戳时按句段时长与音节/标点停顿权重估算；允许调用方复用同一文本的分词，避免每个媒体事件重复正则扫描；跳转按实际音频时间限制在首尾范围内。
 * 模块边界：纯计算，不操作 DOM、不生成音频、不推断墙钟播放进度。
 */
export interface SpeechCue {startChar: number; endChar: number; startTime: number; endTime: number}
export interface SpeechProgress {start: number; end: number; fraction: number; estimated: boolean}
export interface SpeechPlaybackPosition {currentTime: number; duration: number}
export interface SpeechTextToken {text: string; start: number; end: number; word: boolean}

/** 连续覆盖原文；空白、标点和 emoji 不参与高亮，英文缩写保持完整。 */
export function speechTextTokens(text: string): SpeechTextToken[] {
    // 步骤 1：按 CJK 单字与连续非标点词匹配，同时补齐间隙中的空白/标点片段。
    const tokens: SpeechTextToken[] = [];
    let cursor = 0;
    for (const match of text.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[^\s\p{P}\p{S}\p{C}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+(?:['’][^\s\p{P}\p{S}\p{C}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)*/gu)) {
        if (match.index > cursor) tokens.push({text: text.slice(cursor, match.index), start: cursor, end: match.index, word: false});
        cursor = match.index + match[0].length;
        tokens.push({text: match[0], start: match.index, end: cursor, word: true});
    }
    // 步骤 2：追加末尾未覆盖的标点或空白字符片段。
    if (cursor < text.length) tokens.push({text: text.slice(cursor), start: cursor, end: text.length, word: false});
    return tokens;
}

/** 校验并钳制音频播放位置与总时长。 */
export function parseSpeechPlaybackPosition(value: unknown): SpeechPlaybackPosition | null {
    if (!value || typeof value !== 'object') return null;
    const {currentTime, duration} = value as SpeechPlaybackPosition;
    if (!Number.isFinite(currentTime) || currentTime < 0 || !Number.isFinite(duration) || duration <= 0) return null;
    return {currentTime: Math.min(currentTime, duration), duration};
}

/** 在 `[0, duration]` 范围内安全计算相对偏移后的跳转时间。 */
export function seekSpeechTime(currentTime: number, duration: number, offsetSeconds: number): number | null {
    const position = parseSpeechPlaybackPosition({currentTime, duration});
    if (!position || !Number.isFinite(offsetSeconds)) return null;
    return Math.max(0, Math.min(duration, position.currentTime + offsetSeconds));
}

/** 校验跨上下文传入的句段时间戳数组，确保字符与时间均单调递增。 */
export function parseSpeechCues(value: unknown): SpeechCue[] {
    // 步骤 1：拒绝非数组或超出安全上限的句段列表。
    if (!Array.isArray(value) || value.length > 2048) return [];
    let previousChar = 0, previousTime = 0;
    const cues: SpeechCue[] = [];
    // 步骤 2：逐条验证字符区间与时间区间合法且不倒退。
    for (const item of value) {
        if (!item || typeof item !== 'object') return [];
        const {startChar, endChar, startTime, endTime} = item;
        if (![startChar,endChar].every(Number.isSafeInteger) || startChar < previousChar || endChar <= startChar
            || ![startTime,endTime].every(Number.isFinite) || startTime < previousTime || endTime <= startTime) return [];
        cues.push({startChar,endChar,startTime,endTime}); previousChar=endChar; previousTime=endTime;
    }
    return cues;
}

/** 校验跨上下文传递的跟读进度对象字段合法性。 */
export function parseSpeechProgress(value: unknown): SpeechProgress | null {
    if (!value || typeof value !== 'object') return null;
    const p = value as SpeechProgress;
    if (!Number.isSafeInteger(p.start) || !Number.isSafeInteger(p.end) || p.start < 0 || p.end <= p.start
        || !Number.isFinite(p.fraction) || p.fraction < 0 || p.fraction > 1 || typeof p.estimated !== 'boolean') return null;
    return {start:p.start,end:p.end,fraction:p.fraction,estimated:p.estimated};
}

/** 二分查找首个结束偏移大于指定字符位置的词元下标。 */
function findFirstTokenEndingAfter(tokens: readonly SpeechTextToken[], offset: number): number {
    let low = 0;
    let high = tokens.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (tokens[mid]!.end <= offset) low = mid + 1;
        else high = mid;
    }
    return low;
}

/** 二分查找指定播放时刻对应的句段（间隙保持上一句段）。 */
function findCueAtTime(cues: readonly SpeechCue[], time: number): SpeechCue | undefined {
    // 步骤 1：空列表直接返回 undefined。
    const length = cues.length;
    if (length === 0) return undefined;
    // 步骤 2：二分定位首个 startTime > time 的句段，取其前一项作为活跃句段。
    let low = 0;
    let high = length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (cues[mid]!.startTime <= time) low = mid + 1;
        else high = mid;
    }
    return low > 0 ? cues[low - 1] : cues[0];
}

/** 根据音频播放时刻、总时长与可选句段时间戳估算当前高亮词范围（标记 `estimated: true`）。 */
export function audioSpeechProgress(text: string, time: number, duration: number, cues: readonly SpeechCue[] = [], tokens?: readonly SpeechTextToken[]): SpeechProgress | null {
    // 步骤 1：校验输入并定位当前时间所属句段及字符比例。
    if (!text || !Number.isFinite(time) || !Number.isFinite(duration) || time < 0 || duration <= 0) return null;
    // 句段间隙保持上一个句段，结束后保持最后一个词，避免进度跳回整篇文字。
    const cue = findCueAtTime(cues, time);
    const start = cue?.startChar ?? 0, end = Math.min(text.length, cue?.endChar ?? text.length);
    const begin = cue?.startTime ?? 0, finish = cue?.endTime ?? duration;
    if (start >= end) return null;
    const fraction = Math.min(1,Math.max(0,(time-begin)/(finish-begin)));
    const reached = start + (end-start)*fraction;
    // 步骤 2：在分词结果中二分定位到达的完整词（前向未命中时回退最近词）。
    // 汉字按字推进，其他文字按词推进；标点与空白保持原样。时间仍是估算，不能当作词时间戳。
    const list = tokens ?? speechTextTokens(text);
    const pivot = findFirstTokenEndingAfter(list, reached);
    let word: SpeechTextToken | undefined;
    for (let i = pivot; i < list.length && list[i]!.start < end; i += 1) {
        if (list[i]!.word) { word = list[i]; break; }
    }
    if (!word) {
        for (let i = pivot - 1; i >= 0 && list[i]!.end > start; i -= 1) {
            if (list[i]!.word && list[i]!.start < end) { word = list[i]; break; }
        }
    }
    if (!word) return {start,end,fraction,estimated:true};
    const wordStart = word.start, wordEnd = word.end;
    return {start:wordStart,end:wordEnd,fraction:Math.min(1,Math.max(0,(reached-wordStart)/(wordEnd-wordStart))),estimated:true};
}

/** 将浏览器原生语音 boundary 事件的字符偏移锁定为完整词高亮范围。 */
export function boundarySpeechProgress(text: string, start: number, _length: number, tokens?: readonly SpeechTextToken[]): SpeechProgress | null {
    if (!Number.isSafeInteger(start) || start < 0 || start >= text.length) return null;
    // 某些声音只报告词的一部分或整句长度，显示仍锁定 charIndex 所在的完整词。
    const list = tokens ?? speechTextTokens(text);
    for (let i = findFirstTokenEndingAfter(list, start); i < list.length; i += 1) {
        const token = list[i]!;
        if (token.word) return {start: token.start, end: token.end, fraction: 1, estimated: false};
    }
    return null;
}

const CJK_SINGLE_CHAR_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u;
const LATIN_WORD_RE = /[A-Za-z]/u;
const VOWEL_CLUSTER_RE = /[aeiouy]+/giu;
const SENTENCE_PAUSE_RE = /[.!?。！？]/u;
const CLAUSE_PAUSE_RE = /[;:；：]/u;
const DASH_PAUSE_RE = /[—–\-…]/u;
const COMMA_PAUSE_RE = /[,，、]/u;

export interface WeightedSpeechTokenSpan {
    readonly token: SpeechTextToken;
    readonly startFraction: number;
    readonly endFraction: number;
    readonly weight: number;
}

/** 估算单个词元或标点片段的相对发声/停顿时长权重。 */
function estimateTokenWeight(token: SpeechTextToken): number {
    // 步骤 1：词类型按 CJK 单字、英文音节簇与长度加成计算权重。
    if (token.word) {
        if (CJK_SINGLE_CHAR_RE.test(token.text)) return 1;
        if (LATIN_WORD_RE.test(token.text)) {
            const syllables = token.text.match(VOWEL_CLUSTER_RE)?.length ?? 1;
            const lengthBonus = token.text.length >= 7 ? 0.35 : token.text.length >= 4 ? 0.15 : 0;
            return syllables + lengthBonus;
        }
        return Math.max(1, Math.min(4, token.text.length * 0.6));
    }
    // 步骤 2：非词标点按句末、分句、破折号、逗号等级赋予停顿权重。
    if (SENTENCE_PAUSE_RE.test(token.text)) return 0.85;
    if (CLAUSE_PAUSE_RE.test(token.text)) return 0.7;
    if (DASH_PAUSE_RE.test(token.text)) return 0.6;
    if (COMMA_PAUSE_RE.test(token.text)) return 0.45;
    return 0.05;
}

/** 按英文音节簇、中文单字与标点停顿拍数计算归一化词/标点时长占比；供听读同步平滑估算使用。 */
export function weightedTokenDurations(tokens: readonly SpeechTextToken[], phonemes?: string): WeightedSpeechTokenSpan[] {
    // 步骤 1：计算可选音素密度系数与各词元原始权重。
    if (tokens.length === 0) return [];
    const phonemeBoost = typeof phonemes === 'string' && phonemes.length > 0
        ? Math.min(1.15, Math.max(0.85, phonemes.length / Math.max(1, tokens.length * 3)))
        : 1;
    const rawWeights = tokens.map(token => {
        const base = estimateTokenWeight(token);
        return token.word ? base * phonemeBoost : base;
    });
    // 步骤 2：归一化生成首尾连续覆盖 `[0, 1]` 的区间序列。
    const total = rawWeights.reduce((sum, item) => sum + item, 0);
    let cursor = 0;
    return tokens.map((token, index) => {
        const normalized = rawWeights[index]! / total;
        const startFraction = cursor;
        cursor = index === tokens.length - 1 ? 1 : cursor + normalized;
        return {token, startFraction, endFraction: cursor, weight: normalized};
    });
}

/** 使用音节与标点停顿加权模型计算词级跟读进度，仍诚实标记 `estimated: true`。 */
export function weightedAudioSpeechProgress(
    text: string,
    time: number,
    duration: number,
    cues: readonly SpeechCue[] = [],
    tokens?: readonly SpeechTextToken[],
    phonemes?: string,
): SpeechProgress | null {
    // 步骤 1：校验播放时间并定位活跃句段与归一化时间比例。
    if (!text || !Number.isFinite(time) || !Number.isFinite(duration) || time < 0 || duration <= 0) return null;
    const cue = findCueAtTime(cues, time);
    const start = cue?.startChar ?? 0;
    const end = Math.min(text.length, cue?.endChar ?? text.length);
    const begin = cue?.startTime ?? 0;
    const finish = cue?.endTime ?? duration;
    if (start >= end) return null;
    const fraction = Math.min(1, Math.max(0, (time - begin) / (finish - begin)));
    // 步骤 2：计算句段内加权词元时长占比并定位当前高亮词或停顿前的最近词。
    const scoped = (tokens ?? speechTextTokens(text)).filter(token => token.end > start && token.start < end);
    const weighted = weightedTokenDurations(scoped, phonemes);
    const wordSpans = weighted.filter(span => span.token.word);
    if (wordSpans.length === 0) return {start, end, fraction, estimated: true};
    const active = weighted.find(span => fraction < span.endFraction) ?? weighted.at(-1)!;
    if (active.token.word) {
        const spanLength = Math.max(1e-6, active.endFraction - active.startFraction);
        const wordFraction = Math.min(1, Math.max(0, (fraction - active.startFraction) / spanLength));
        return {start: active.token.start, end: active.token.end, fraction: wordFraction, estimated: true};
    }
    const precedingWord = wordSpans.findLast(span => span.endFraction <= active.startFraction);
    if (precedingWord) {
        return {start: precedingWord.token.start, end: precedingWord.token.end, fraction: 1, estimated: true};
    }
    const firstWord = wordSpans[0]!;
    return {start: firstWord.token.start, end: firstWord.token.end, fraction: 0, estimated: true};
}
