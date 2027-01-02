/**
 * @file src/core/language/latinProseRules.ts
 * 文件职责：为统一语言识别提供规范化、独立拉丁语系句子检测、非引号包装剥离、显式外语语境反证与按句统计辅助工具。
 * 主要内容：集中维护 identify 管线共享的边界正则、角色词表、外语/祈使反证集，导出 normalizeLanguageEvidenceText、hasStandaloneLatinProse、peelNonQuoteWrapper、hasExplicitForeignContext、hasNearbyTechnicalAnchor、isNameHead、hasNonEnglishFunctionPhrase、isRunQuoted、buildSentenceInfos 与 splitRunEntries。
 * 模块边界：位于 src/core/language 内部层，仅单向依赖 scripts.ts、technicalTokens.ts 与 lexicon.ts；不执行缓存管理、CJK 分类或 franc 统计调用。
 */

import {type ScriptWord, type WritingScript} from './scripts';
import {
    classifyEmbeddedLatinWord,
    isAcronymWord,
    isMixedCaseName,
    isNameVariantWord,
    isTechnicalAbbreviation,
} from './technicalTokens';
import {ENGLISH_FUNCTION_WORDS, FUNCTION_WORDS, isLatinFunctionWord} from './lexicon';

export const CJK_SCRIPTS = new Set<WritingScript>(['Han', 'Kana', 'Hangul']);
export const NATIVE_NAME_MIN_LETTERS = 8;

export const SENTENCE_BOUNDARY_GAP = /[.!?。！？;；:：\u061F\u061B\u06D4\u0964\u0965\u037E\u0589\u104B\u17D4\u1362\n]/u;
export const NATIVE_SENTENCE_BOUNDARY = /[.!?。！？\n\u061F\u06D4\u0964\u0965\u0589\u104B\u17D4\u1362]/u;
const FOREIGN_CONTEXT_CLAUSE_BOUNDARY = /[,.!?。！？;；，\n\u061F\u061B\u06D4\u0964\u0965\u037E\u0589\u104B\u17D4\u1362]/u;
export const TECHNICAL_CLAUSE_BOUNDARY = /[,.!?。！？;；:：，\n]/u;

export const TECHNICAL_ROLE_BEFORE = /(?:降为|降為|设为|設為|设置为|設置為|切换为|切換為|级别为|級別為|提示为|提示為|生产|生產|构建|構建|运行|運行|执行|執行|安装|安裝|启用|啟用|加载|加載|导入|導入|导出|導出|兼容|适配|適配|无|無)$/u;
export const TECHNICAL_ROLE_AFTER = /^(?:只|仅|僅)?(?:构建|構建|脚本|腳本|插件|扩展|擴展|浏览器|瀏覽器|模式|级别|級別|格式|版本|组件|組件|控件|缓存|緩存|配置|参数|參數|服务|服務|接口|模型|环境|環境|内核|內核|引擎|协议|協議|文件|资源|資源|平台|项目|項目|模块|模組|检测|檢測|测试|測試|校验|校驗|日志|日誌|错误|錯誤|异常|異常|提示|验证|驗證)/u;
const EXPLICIT_FOREIGN_WORD_BEFORE = /(?:翻译|翻譯|解释|解釋|意思是|译作|譯作|翻译成|翻譯成|叫作|叫做|意为|意為|读作|讀作|写作|寫作|(?:英文|外语|外語)(?:标题|標題|短语|短語|提示|句子)?(?:列表)?|单词|單詞|词语|詞語)(?:一下|为|為|是|的)?$/u;
const EXPLICIT_FOREIGN_TEXT_CONTEXT = /(?:英文|英语|英語|外文|外语|外語)[\p{Script=Han}\s]{0,16}(?:标题|標題|题目|題目|短句|短语|短語|提示|句子|单词|單詞|词语|詞語)|(?:英語|外国語|外語)[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\s]{0,16}(?:タイトル|題名|見出し|単語|語句|文章|表現)|(?:영어|영문|외국어)[\p{Script=Hangul}\s]{0,16}(?:제목|문장|단어|구절|표현|안내|메시지)/u;
const EXPLICIT_FOREIGN_LABEL_BEFORE = /(?:(?:英文|英语|英語|外文|外语|外語)(?:[ \t]*(?:原文|本文|内容|內容|文本)){0,2}(?:[ \t]*(?:如下|以下|是|为|為))?|(?:英語|外国語|外語)(?:[ \t]*の?[ \t]*(?:原文|本文|内容|文章))?(?:[ \t]*(?:は[ \t]*)?(?:以下|次の(?:とおり|通り))(?:です)?)?|(?:영어|영문|외국어)(?:[ \t]*(?:원문|본문|내용))?(?:[ \t]*(?:은|는)?[ \t]*(?:다음|아래)(?:(?:과|와)[ \t]*같습니다|입니다)?)?)[ \t]*[:：]$/u;
const METALINGUISTIC_BEFORE = /(?:失败|失敗|错误|錯誤|报错|報錯)(?:信息|訊息|消息|提示)[ \t]*(?:是|为|為)?[ \t]*[:：]?$/u;
const METALINGUISTIC_AFTER = /^(?:的(?:含义|含義|意思|读音|讀音|发音|發音|拼写|拼寫|原文)|(?:这个|這個|该|該)?(?:词|詞|单词|單詞|短语|短語)?(?:仍|依然|仍然|还|還)?需要(?:完整)?(?:翻译|翻譯|解释|解釋)|(?:和|与|與|或|及)?其他(?:外语|外語|英文)(?:词|詞|短语|短語|内容|內容)|(?:是|为|為)[一两二三四五六七八九十几幾]?(?:个|個|句)?(?:英文|英语|英語|外文|外语|外語)(?:陈述|陳述|口号|口號|提示|标题|標題|短语|短語|词|詞))/u;
const CHINESE_FOREIGN_REFERENCE = /^(?:这|這|这些|這些|它|它们|它們|此|以上|上面|前述|原文|文本)?(?:都|均|全|全部|也)?(?:是|为|為|属于|屬於)$/u;
const JAPANESE_FOREIGN_REFERENCE = /^(?:は|が)(?:含まれ)?(?:すべて|全て|いずれも|どちらも|全部)?$/u;
const KOREAN_FOREIGN_REFERENCE = /^(?:은|는|이|가)(?:포함되어)?(?:모두|전부|각각)?$/u;

export const SHORT_UI_NAME_BEFORE = /^(?:继续使用|繼續使用|通过|通過|透过|透過|用|使用|绑定|綁定)$/u;
export const SHORT_UI_NAME_AFTER = /^(?:继续操作|繼續操作|登录|登入|账号|帳號)?$/u;
export const SHORT_TECHNICAL_ACTION = /^(?:请|請)?(?:[选選][择擇]|使用|[启啟]用|[关關][闭閉]|[开開][启啟]|安[装裝]|配置|[设設](?:置|定)|[连連]接|复制|複製)$/u;
export const SHORT_TECHNICAL_LABEL = /^(?:[设設](?:置|定)|配置|[连連]接|[启啟]用|安[装裝]|[上下][载載])(?:成功|完成|失[败敗]|中)?$/u;
export const CHINESE_TECHNICAL_CONTEXT = /(?:连接|連接|持槽|排队|排隊|阻塞|互锁|互鎖|挡住|擋住|重试|重試|并发|併發|同桶|峰值|元数据|元資料|只传|只傳|传递|傳遞|查询|查詢|字段|欄位|参数|參數|变量|變量|集合|状态|狀態|分支|调用|呼叫|入口|响应|回應|缓存|緩存|配置|用例|回归|回歸|所有权|所有權|计数|計數|计一次|計一次|恢复|恢復|安装|安裝|运行|運行|执行|執行|构建|構建|测试|測試|调度|調度|处理链|處理鏈|释放|釋放|占位|按实际选择|按實際選擇|字节|位元組|标准方案|標準方案|产物|產物|异步|異步|语法|語法|线程|線程|协程|協程|队列|佇列|超时|超時|切换|切換|主题|主題|模式|界面|端口|日志|日誌|报错|報錯|异常|異常|回调|回調|定时|定時|合并|合併|主干|主幹|拉取|仓库|倉庫|提交|校验|校驗|节流|節流|渲染|接口|代理|文件|列表|按钮|按鈕|页面|頁面|浏览器|瀏覽器|设备|設備|组件|組件|插件|扩展|擴展|打包|部署|版本|修复|修復|代码|代碼|前端|后端|後端|性能|优化|優化|项目|項目|开发|開發|打开|打開|关闭|關閉|启动|啟動|更新|加载|加載|系统|系統|设置|設置|支持|开启|開啟|请求|請求|排查|重构|重構|发布|發布|升级|升級|评审|評審|特性|内存|內存)/u;
const CHINESE_CODE_CONTEXT = /(?:字段|欄位|参数|參數|变量|變量|元数据|元資料|调用|呼叫|缓存|緩存|并发|併發|调度|調度|处理链|處理鏈|持槽|阻塞|互锁|互鎖|安装|安裝|回归|回歸)/u;
const CAPITALIZED_FIELD_CONTEXT = /^(?:字段|欄位|参数|參數|变量|變量|集合|状态|狀態)/u;

export const NAME_WORD_GAP = /^[ \t/、-]+$/u;
export const TECHNICAL_EXPRESSION_GAP = /^[ \t/、+→&|!-]+$/u;
export const TECHNICAL_ATOM_CONNECTION = /(?:\uFFFC[ \t]*[/、→]|[/、→][ \t]*\uFFFC)/u;
export const TECHNICAL_ATOM_PREFIX = /(?:\uFFFC[ \t]*[/、→][ \t]*)+$/u;
export const TECHNICAL_ATOM_SUFFIX = /^(?:[ \t]*[/、→][ \t]*\uFFFC)+/u;
const QUOTE_BEFORE = /["'“‘「『]$/u;
const QUOTE_AFTER = /^["'”’」』]/u;
export const ADJACENT_BEFORE_GAP = /^[ \t\p{Extended_Pictographic}\uFE0F\u200D]*$/u;
export const ADJACENT_AFTER_GAP = /^\+?[ \t\p{Extended_Pictographic}\uFE0F\u200D]*$/u;
export const CLAUSE_BEFORE_GAP = /^[ \t\p{Extended_Pictographic}\uFE0F\u200D]*[,，:：、/][ \t\p{Extended_Pictographic}\uFE0F\u200D]*$/u;
export const CLAUSE_AFTER_GAP = /^[ \t\p{Extended_Pictographic}\uFE0F\u200D]*[,，;；：][ \t\p{Extended_Pictographic}\uFE0F\u200D]*$/u;
export const TITLE_WORD_PATTERN = /^[A-Z][a-z]{1,23}(?:['’]s)?$/u;
export const LOWER_TERM_PATTERN = /^[a-z]{2,20}$/u;
export const GLOSS_NAME_PATTERN = /^[A-Z][a-z]{1,23}(?:-[A-Z][a-z]{1,23})?(?:[ \t]+[A-Z][a-z]{1,23}(?:-[A-Z][a-z]{1,23})?){0,2}$/u;
export const CHINESE_GLOSS_AFTER = /^[ \t]*(?:（[\p{Script=Han}]{2,24}）|\([\p{Script=Han}]{2,24}\))/u;
export const CHINESE_TERM_INTRODUCTION = /(?:用|(?:[使采採选選运運利]用|[称稱][作为為]|名[为為]|叫(?:做|作)?)(?:\p{Script=Han}{2,12})?)$/u;
export const SINGLE_UPPER_CODE_PATTERN = /^[A-HJ-Z]$/u;
export const ASCII_TERM_PATTERN = /^[A-Za-z]{1,24}$/u;
export const ABBREVIATIONS_BEFORE_DOT = new Set('e.g i.e vs dr mr mrs ms st'.split(' '));
const NON_QUOTE_WRAPPERS: ReadonlyArray<readonly [string, string]> = [
    ['(', ')'], ['（', '）'], ['[', ']'], ['【', '】'], ['《', '》'], ['**', '**'], ['`', '`'],
];

export const FOREIGN_PROSE_MARKERS = new Set('please hello welcome goodbye thanks sorry translate click retry open restart failed crashed broken unavailable denied expired cancel delete bonjour hola hallo ciao merci danke guardar cambios welt monde'.split(' '));
export const BOUNDARY_PROSE_MARKERS = new Set('error english unknown'.split(' '));
export const ALL_CAPS_PROSE_VETO = new Set('no not do stop now error help warning alert danger failed denied please click retry new free open close exit wait next back yes off end all bad low run buy get set try use add del five dollars feature access sale save money today big good best fast easy full only just send more less deal offer news note tips cancel delete hello thanks sorry welcome bonjour hola hallo ciao danke merci'.split(' '));
export const PROSE_IMPERATIVE_VETO = new Set('run fast work well save changes big sale submit form close window reset password stay safe good morning call help eat lunch go home sleep buy fresh apples account delete cancel money today try learn watch confirm continue sign login logout follow reply share send join happy great nice awesome tomorrow yesterday evening night weekend friends family everyone bye miss love hope wish need want'.split(' '));
export const SINGLE_LETTER_CODE_HEAD_VETO = new Set('press hold hit push tap cut make take see read copy paste edit view play skip check select choose enter leave start pause quit drop pick move turn put let ask pay say tell show give keep find'.split(' '));
export const SHORT_FOREIGN_GREETINGS = new Set('bonjour merci beaucoup hallo welt guardar cambios'.split(' '));
const NON_ENGLISH_LATIN_LEXICONS = Object.entries(FUNCTION_WORDS.Latin).filter(([lang]) => lang !== 'en').map(([, set]) => set);

export interface SentenceInfo {
    startWord: number;
    endWord: number;
    startOffset: number;
    endOffset: number;
    nativeGroup: string | undefined;
    nativeLetters: number;
    hanCount: number;
    techChainCredible: boolean;
}

/** 将韩文/假名/汉字归为同一 CJK 书写组，其余文字保留自身名称。 */
export function writingGroup(word: ScriptWord): string {
    return CJK_SCRIPTS.has(word.script) ? 'CJK' : word.script;
}

/** 识别只关心词和句子边界：合并行内空白，保留换行作为句子边界。 */
export function normalizeLanguageEvidenceText(value: string): string {
    // 步骤 1：空串直接返回，常规已规范字符串通过单遍 ASCII 检查跳过正则分配。
    const length = value.length;
    if (length === 0) return '';
    if (value.charCodeAt(0) > 0x20 && value.charCodeAt(length - 1) > 0x20) {
        let prevSpace = false;
        let prevNewline = false;
        let clean = true;
        for (let index = 0; index < length; index += 1) {
            const code = value.charCodeAt(index);
            if (code === 0x20) {
                if (prevSpace || prevNewline) { clean = false; break; }
                prevSpace = true;
                continue;
            }
            if (code === 0x0A) {
                if (prevSpace || prevNewline) { clean = false; break; }
                prevNewline = true;
                continue;
            }
            prevSpace = false;
            prevNewline = false;
            if (code < 0x20 || (code >= 0x80 && (code === 0xA0 || code === 0x3000 || code === 0xFEFF || (code >= 0x1680 && code <= 0x205F)))) {
                clean = false;
                break;
            }
        }
        if (clean) return value;
    }

    // 步骤 2：合并行内连续空白并清理换行周围空格。
    return value.replace(/[^\S\n]+/gu, ' ').replace(/ ?\n[\s]*/gu, '\n').trim();
}

const LATIN_RUN_PATTERN = /[\p{Script=Latin}\p{M}\p{N}\s'’.:/\-_&+;,!?()]+/gu;
const LATIN_WORD_PATTERN = /[\p{Script=Latin}\p{M}]+(?:[.'’\-][\p{Script=Latin}\p{M}\p{N}]+)*/gu;
const LATIN_PROSE_STRUCTURE_WORDS = new Set(('a an the is are was were be been being to of in on at for and or but not this that these those it its as by with from into '
    + 'can will do does did have has had you your we our please if then than when what which how why '
    + 'le la les des une un est sont pour dans avec sur pas qui que mais cette '
    + 'der die das den dem ein eine und oder ist sind mit von für über nicht einer einem durch wird '
    + 'el los las una por para con del pero como más también esta este '
    + 'sono della nella questo questa untuk dengan yang adalah tidak').split(' '));
const CLI_COMMAND_HEADS = new Set('npm pnpm yarn npx bun pip pip3 uv cargo git brew apt sudo docker kubectl curl wget python python3 node go make cmake chmod chown export set'.split(' '));
const NAME_CONNECTORS = new Set('and of the for de von van la le di da del den der dos das el al bin ibn abu y et'.split(' '));
const INLINE_URL_PATTERN = /\bhttps?:\/\/[^\s\p{Script=Han}]+/giu;

/**
 * 段落是否夹有独立的拉丁语系句子。剥离网址后审查各 Latin 连续段：出现两个及以上功能词、
 * 大写开头且以句末标点结束、大写词间夹小写正文词或非命令行中连续三词纯小写均视为独立外语正文。
 */
export function hasStandaloneLatinProse(text: string): boolean {
    // 步骤 1：剥离内联网址并初始化跨子句功能词去重集合。
    const cleaned = text.replace(INLINE_URL_PATTERN, ' ');
    const seenMarkers = new Set<string>();

    // 步骤 2：逐段检查拉丁功能词累计、完整句形、驼峰外正文词与连续小写词串。
    for (const run of cleaned.match(LATIN_RUN_PATTERN) ?? []) {
        if (!/\p{Script=Latin}/u.test(run)) continue;
        const words = run.match(LATIN_WORD_PATTERN)!;
        const isCliRun = CLI_COMMAND_HEADS.has(words[0]!.toLowerCase());
        if (!isCliRun) {
            for (const word of words) {
                const lower = word.toLowerCase();
                if (LATIN_PROSE_STRUCTURE_WORDS.has(lower)) seenMarkers.add(lower);
            }
            if (seenMarkers.size >= 2) return true;
        }
        if (words.length < 2) continue;
        const trimmed = run.trim();
        if (/^\p{Lu}/u.test(trimmed) && /[.!?]$/u.test(trimmed)) return true;
        for (let index = 1; index < words.length - 1; index += 1) {
            const word = words[index]!;
            if (/^\p{Ll}+$/u.test(word) && !NAME_CONNECTORS.has(word.toLowerCase())
                && /^\p{Lu}/u.test(words[index - 1]!) && /^\p{Lu}/u.test(words[index + 1]!)) return true;
        }
        if (!isCliRun) {
            let consecutiveLower = 0;
            for (const token of trimmed.split(/\s+/u)) {
                if (/^\p{Ll}{2,}$/u.test(token)) {
                    consecutiveLower += 1;
                    if (consecutiveLower >= 3) return true;
                } else {
                    consecutiveLower = 0;
                }
            }
        }
    }
    return false;
}

/** 剥离一层成对非引号包装（圆括号、方括号、书名号、Markdown 粗体），严禁触碰任何引号。 */
export function peelNonQuoteWrapper(copy: string, start: number, end: number): {start: number; end: number; wrapped: boolean} {
    // 步骤 1：跳过区间外侧紧邻的空格与制表符。
    let left = start;
    while (left > 0 && (copy[left - 1] === ' ' || copy[left - 1] === '\t')) left -= 1;
    let right = end;
    while (right < copy.length && (copy[right] === ' ' || copy[right] === '\t')) right += 1;

    // 步骤 2：匹配成对非引号包装符号并返回外扩边界。
    for (const [open, close] of NON_QUOTE_WRAPPERS) {
        if (left >= open.length && copy.slice(left - open.length, left) === open
            && copy.slice(right, right + close.length) === close) {
            return {start: left - open.length, end: right + close.length, wrapped: true};
        }
    }
    return {start, end, wrapped: false};
}

/** 有界同子句反证：冒号连接外语标签与正文，元语言提示同样否决名称规则。 */
export function hasExplicitForeignContext(copy: string, start: number, end: number): boolean {
    // 步骤 1：检查前导同子句中的外语标签、翻译指示词与报错元语言。
    const before = copy.slice(Math.max(0, start - 128), start).split(FOREIGN_CONTEXT_CLAUSE_BOUNDARY).at(-1)!.trimEnd();
    if (EXPLICIT_FOREIGN_LABEL_BEFORE.test(before)
        || EXPLICIT_FOREIGN_WORD_BEFORE.test(before.replace(/[:：]\s*$/u, ''))
        || EXPLICIT_FOREIGN_TEXT_CONTEXT.test(before)
        || METALINGUISTIC_BEFORE.test(before)) return true;

    // 步骤 2：检查后继同子句中的元语言解释与中日韩外语指代句式。
    const after = copy.slice(end, end + 128).split(FOREIGN_CONTEXT_CLAUSE_BOUNDARY)[0]!.trimStart().replace(/^\+(?=\p{L})/u, '');
    if (METALINGUISTIC_AFTER.test(after)) return true;
    const role = EXPLICIT_FOREIGN_TEXT_CONTEXT.exec(after);
    if (!role) return false;
    const reference = after.slice(0, role.index).replace(/\s+/gu, '');
    const ending = after.slice(role.index + role[0].length);
    return CHINESE_FOREIGN_REFERENCE.test(reference)
        || JAPANESE_FOREIGN_REFERENCE.test(reference) && /^(?:です|であり|である|であって|なので|だ|という)/u.test(ending)
        || KOREAN_FOREIGN_REFERENCE.test(reference) && /^(?:입니다|이다|이며|이고|인|이라는|로서)/u.test(ending);
}

/** 同句 ±128 字符窗口内是否存在已有通用技术缩写，直接复用既有切词数组。 */
export function hasNearbyTechnicalAnchor(words: readonly ScriptWord[], sentence: SentenceInfo, runStart: number, runEnd: number): boolean {
    const minStart = words[runStart]!.start - 128;
    const maxEnd = words[runEnd]!.end + 128;
    for (let index = sentence.startWord; index < sentence.endWord; index += 1) {
        if (index >= runStart && index <= runEnd) continue;
        const word = words[index]!;
        if (word.end < minStart) continue;
        if (word.start > maxEnd) break;
        if (word.script === 'Latin' && isTechnicalAbbreviation(word.text)) return true;
    }
    return false;
}

/** 判断词是否具备混合大小写、缩写或首字母大写的名称头词形态。 */
export function isNameHead(word: ScriptWord): boolean {
    return isMixedCaseName(word.text) || isAcronymWord(word.text) || TITLE_WORD_PATTERN.test(word.text);
}

/** 判断多词 Latin 片段是否携带明确的英文/非英文功能词反证，避免 33 语词表误伤单个缩写与产品变体。 */
export function hasNonEnglishFunctionPhrase(run: readonly ScriptWord[], headWord: ScriptWord): boolean {
    // 步骤 1：逐词检查非 ASCII 字母与非英语拉丁功能词命中次数。
    let nonEnHits = 0;
    for (let position = 0; position < run.length; position += 1) {
        const word = run[position]!;
        const lower = word.text.toLowerCase();
        if (isTechnicalAbbreviation(word.text) || classifyEmbeddedLatinWord(word.text).role === 'format') continue;
        if (position > 0 && isNameVariantWord(word.text) && isNameHead(headWord)) continue;
        if (/[^\x00-\x7F]/u.test(word.text)) return true;
        if (!ENGLISH_FUNCTION_WORDS.has(lower) && isLatinFunctionWord(lower)) {
            if (word.letters >= 4) return true;
            nonEnHits += 1;
        }
    }

    // 步骤 2：短功能词命中至少两次时确认是否同属某单一非英语词表。
    if (nonEnHits < 2) return false;
    return NON_ENGLISH_LATIN_LEXICONS.some(lexicon => {
        let count = 0;
        for (const word of run) {
            const lower = word.text.toLowerCase();
            if (!isNameVariantWord(lower) && lexicon.has(lower)) count += 1;
            if (count >= 2) return true;
        }
        return false;
    });
}

/** 判断片段内层或非引号包装外层是否紧邻单双引号或书名/角引号。 */
export function isRunQuoted(copy: string, rawStart: number, rawEnd: number, outerStart: number, outerEnd: number): boolean {
    // 步骤 1：检查原始片段两侧是否紧邻引号。
    const rawBefore = copy.slice(Math.max(0, rawStart - 8), rawStart).trimEnd();
    const rawAfter = copy.slice(rawEnd, rawEnd + 8).trimStart();
    if (QUOTE_BEFORE.test(rawBefore) || QUOTE_AFTER.test(rawAfter)) return true;

    // 步骤 2：存在非引号包装时再检查包装外侧引号。
    if (outerStart === rawStart && outerEnd === rawEnd) return false;
    const outerBefore = copy.slice(Math.max(0, outerStart - 8), outerStart).trimEnd();
    const outerAfter = copy.slice(outerEnd, outerEnd + 8).trimStart();
    return QUOTE_BEFORE.test(outerBefore) || QUOTE_AFTER.test(outerAfter);
}

/** 按既有切词数组建立每句及整块的非 Latin 字母统计，供统一内嵌词分类器复用。 */
export function buildSentenceInfos(copy: string, words: readonly ScriptWord[]): {
    sentences: SentenceInfo[];
    blockCounts: Map<string, number>;
    blockGroup: string | undefined;
    blockNativeLetters: number;
    totalHanCount: number;
} {
    const sentences: SentenceInfo[] = [];
    const blockCounts = new Map<string, number>();
    let totalHanCount = 0;
    let sentenceStart = 0;

    // 步骤 1：按句末标点分组并统计每句汉字数、本族文字分布与技术锚点证据。
    while (sentenceStart < words.length) {
        let sentenceEnd = sentenceStart + 1;
        while (sentenceEnd < words.length
            && !NATIVE_SENTENCE_BOUNDARY.test(copy.slice(words[sentenceEnd - 1]!.end, words[sentenceEnd]!.start))) {
            sentenceEnd += 1;
        }
        const counts = new Map<string, number>();
        let hanCount = 0;
        let hasUpperAnchor = false;
        let hasPairedOp = false;
        for (let index = sentenceStart; index < sentenceEnd; index += 1) {
            const word = words[index]!;
            if (word.script === 'Han') hanCount += word.letters;
            if (word.script !== 'Latin') {
                const group = writingGroup(word);
                counts.set(group, (counts.get(group) ?? 0) + word.letters);
                blockCounts.set(group, (blockCounts.get(group) ?? 0) + word.letters);
                continue;
            }
            if (!hasUpperAnchor && (isAcronymWord(word.text) || isMixedCaseName(word.text)
                || (/^[A-Z][a-z]{1,23}$/u.test(word.text) && CAPITALIZED_FIELD_CONTEXT.test(copy.slice(word.end, word.end + 12).trimStart())))) {
                hasUpperAnchor = true;
            }
            if (!hasPairedOp && index + 1 < sentenceEnd && words[index + 1]!.script === 'Latin'
                && /^[ \t]*[/、+→&|][ \t]*$/u.test(copy.slice(word.end, words[index + 1]!.start))) {
                hasPairedOp = true;
            }
        }
        totalHanCount += hanCount;
        let nativeGroup: string | undefined;
        let nativeLetters = 0;
        for (const [group, letters] of counts) {
            if (letters > nativeLetters) { nativeGroup = group; nativeLetters = letters; }
        }
        const startOffset = sentenceStart === 0 ? 0 : words[sentenceStart - 1]!.end;
        const endOffset = sentenceEnd === words.length ? copy.length : words[sentenceEnd]!.start;
        const sentenceSlice = copy.slice(startOffset, endOffset);
        const techChainCredible = hanCount >= 8 && (
            hasUpperAnchor
            || (CHINESE_CODE_CONTEXT.test(sentenceSlice) && (hasPairedOp || TECHNICAL_ATOM_CONNECTION.test(sentenceSlice)))
        );
        sentences.push({
            startWord: sentenceStart, endWord: sentenceEnd, startOffset, endOffset,
            nativeGroup, nativeLetters, hanCount, techChainCredible,
        });
        sentenceStart = sentenceEnd;
    }

    // 步骤 2：汇总整块主导非 Latin 书写组及其总字母数。
    let blockGroup: string | undefined;
    let blockNativeLetters = 0;
    for (const [group, letters] of blockCounts) {
        if (letters > blockNativeLetters) { blockGroup = group; blockNativeLetters = letters; }
    }
    return {sentences, blockCounts, blockGroup, blockNativeLetters, totalHanCount};
}

/** 将连续 Latin 词按顿号或斜杠切分成独立条目，复用已有 ScriptWord 切片而不重复切词。 */
export function splitRunEntries(copy: string, run: readonly ScriptWord[], separatorPattern: RegExp): ScriptWord[][] {
    const entries: ScriptWord[][] = [];
    let current: ScriptWord[] = [run[0]!];
    for (let index = 1; index < run.length; index += 1) {
        const gap = copy.slice(run[index - 1]!.end, run[index]!.start);
        if (separatorPattern.test(gap)) {
            entries.push(current);
            current = [run[index]!];
        } else {
            current.push(run[index]!);
        }
    }
    entries.push(current);
    return entries;
}
