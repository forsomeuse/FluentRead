/**
 * @file src/ui/i18n/elementPlusLocale.ts
 *
 * 文件职责：为扩展页面与设置弹窗提供轻量、可按需摇树的八语 Element Plus 组件语言包映射，避免整包引入厂商全量 locale 资源。
 * 主要内容：按 src/ 实际用到的 7 个 Element Plus 分区（colorpicker、inputNumber、select、pagination、dialog、drawer、messagebox）维护 zh-CN、zh-TW、en-US、ja-JP、ko-KR、fr-FR、ru-RU、es-ES 文案；导出 resolveElementPlusLocale 与 getElementPlusColorPickerClearLabel，并在目标语言包尚未注册时统一回退至 DEFAULT_UI_LANGUAGE（zh-CN），避免离线降级出现混语；同时修正厂商 ko-KR inputNumber 增减标签互换及 ja/ru/es 缺失的 dialog/drawer/inputNumber 词条。
 * 模块边界：仅依赖 Vue/core i18n 的语言判断与 element-plus/es/locale 纯类型声明，不导入任何 Element Plus 运行时脚本或全量 lang/*.mjs 文件，不读写配置 store，也不影响未消费 Element Plus 的 Popup/Document 冷启动体积。
 */

import type {Language} from 'element-plus/es/locale';
import {DEFAULT_UI_LANGUAGE, hasUiLanguageBundle, type UiLanguage} from '@/src/core/i18n';

interface ElementPlusColorPickerLocale {
    confirm: string;
    clear: string;
    defaultLabel: string;
    description: string;
    alphaLabel: string;
}

type ScopedElementPlusLanguage = Language & {
    el: {
        colorpicker: ElementPlusColorPickerLocale;
        inputNumber: {
            decrease: string;
            increase: string;
        };
        select: {
            loading: string;
            noMatch: string;
            noData: string;
            placeholder: string;
        };
        pagination: {
            goto: string;
            pagesize: string;
            total: string;
            pageClassifier: string;
            page: string;
            prev: string;
            next: string;
            currentPage: string;
            prevPages: string;
            nextPages: string;
        };
        dialog: {
            close: string;
        };
        drawer: {
            close: string;
        };
        messagebox: {
            title: string;
            confirm: string;
            cancel: string;
            error: string;
            close: string;
        };
    };
};

const ELEMENT_PLUS_LOCALES: Readonly<Record<UiLanguage, ScopedElementPlusLanguage>> = {
    'zh-CN': {
        name: 'zh-cn',
        el: {
            colorpicker: {
                confirm: '确定',
                clear: '清空',
                defaultLabel: '颜色选择器',
                description: '当前颜色 {color}，按 Enter 键选择新颜色',
                alphaLabel: '选择透明度的值',
            },
            inputNumber: {
                decrease: '减少数值',
                increase: '增加数值',
            },
            select: {
                loading: '加载中',
                noMatch: '无匹配数据',
                noData: '无数据',
                placeholder: '请选择',
            },
            pagination: {
                goto: '前往',
                pagesize: '条/页',
                total: '共 {total} 条',
                pageClassifier: '页',
                page: '页',
                prev: '上一页',
                next: '下一页',
                currentPage: '第 {pager} 页',
                prevPages: '向前 {pager} 页',
                nextPages: '向后 {pager} 页',
            },
            dialog: {close: '关闭此对话框'},
            drawer: {close: '关闭此对话框'},
            messagebox: {
                title: '提示',
                confirm: '确定',
                cancel: '取消',
                error: '输入的数据不合法!',
                close: '关闭此对话框',
            },
        },
    },
    'zh-TW': {
        name: 'zh-tw',
        el: {
            colorpicker: {
                confirm: '確認',
                clear: '清空',
                defaultLabel: '色彩選擇器',
                description: '目前色彩為 {color}。按一下 Enter 以選擇新色彩。',
                alphaLabel: '選擇透明度的值',
            },
            inputNumber: {
                decrease: '減少數值',
                increase: '增加數值',
            },
            select: {
                loading: '載入中',
                noMatch: '無相符資料',
                noData: '無資料',
                placeholder: '請選擇',
            },
            pagination: {
                goto: '前往',
                pagesize: '項/頁',
                total: '共 {total} 項',
                pageClassifier: '頁',
                page: '頁',
                prev: '上一頁',
                next: '下一頁',
                currentPage: '第 {pager} 頁',
                prevPages: '向前 {pager} 頁',
                nextPages: '向後 {pager} 頁',
            },
            dialog: {close: '關閉此對話框'},
            drawer: {close: '關閉此對話框'},
            messagebox: {
                title: '提示',
                confirm: '確定',
                cancel: '取消',
                error: '輸入的資料不符規定!',
                close: '關閉此對話框',
            },
        },
    },
    'en-US': {
        name: 'en',
        el: {
            colorpicker: {
                confirm: 'OK',
                clear: 'Clear',
                defaultLabel: 'color picker',
                description: 'current color is {color}. press enter to select a new color.',
                alphaLabel: 'pick alpha value',
            },
            inputNumber: {
                decrease: 'decrease number',
                increase: 'increase number',
            },
            select: {
                loading: 'Loading',
                noMatch: 'No matching data',
                noData: 'No data',
                placeholder: 'Select',
            },
            pagination: {
                goto: 'Go to',
                pagesize: '/page',
                total: 'Total {total}',
                pageClassifier: '',
                page: 'Page',
                prev: 'Go to previous page',
                next: 'Go to next page',
                currentPage: 'page {pager}',
                prevPages: 'Previous {pager} pages',
                nextPages: 'Next {pager} pages',
            },
            dialog: {close: 'Close this dialog'},
            drawer: {close: 'Close this dialog'},
            messagebox: {
                title: 'Message',
                confirm: 'OK',
                cancel: 'Cancel',
                error: 'Illegal input',
                close: 'Close this dialog',
            },
        },
    },
    'ja-JP': {
        name: 'ja',
        el: {
            colorpicker: {
                confirm: 'OK',
                clear: 'クリア',
                defaultLabel: 'カラーピッカー',
                description: '現在の色は {color} です。Enter キーを押して新しい色を選択します。',
                alphaLabel: '透明度を選択',
            },
            inputNumber: {
                decrease: '数値を減らす',
                increase: '数値を増やす',
            },
            select: {
                loading: 'ロード中',
                noMatch: 'データなし',
                noData: 'データなし',
                placeholder: '選択してください',
            },
            pagination: {
                goto: '',
                pagesize: '件/ページ',
                total: '総計 {total} 件',
                pageClassifier: 'ページ目へ',
                page: 'ページ',
                prev: '前のページへ',
                next: '次のページへ',
                currentPage: '{pager} ページ目',
                prevPages: '前の {pager} ページ',
                nextPages: '次の {pager} ページ',
            },
            dialog: {close: 'このダイアログを閉じる'},
            drawer: {close: 'このダイアログを閉じる'},
            messagebox: {
                title: 'メッセージ',
                confirm: 'OK',
                cancel: 'キャンセル',
                error: '正しくない入力',
                close: 'このダイアログを閉じる',
            },
        },
    },
    'ko-KR': {
        name: 'ko',
        el: {
            colorpicker: {
                confirm: '확인',
                clear: '초기화',
                defaultLabel: '색상 선택기',
                description: '현재 색상은 {color}입니다. Enter 키를 눌러 새 색상을 선택합니다.',
                alphaLabel: '투명도 선택',
            },
            // 修正 Element Plus 官方 ko 语言包中增减文案互换的问题。
            inputNumber: {
                decrease: '값 감소',
                increase: '값 증가',
            },
            select: {
                loading: '불러오는 중',
                noMatch: '검색된 데이터 없음',
                noData: '데이터 없음',
                placeholder: '선택',
            },
            pagination: {
                goto: '',
                pagesize: '건/페이지',
                total: '총 {total} 건',
                pageClassifier: '페이지로',
                page: '페이지',
                prev: '이전 페이지로 이동',
                next: '다음 페이지로 이동',
                currentPage: '페이지 {pager}',
                prevPages: '이전 {pager} 페이지',
                nextPages: '다음 {pager} 페이지',
            },
            dialog: {close: '대화 상자 닫기'},
            drawer: {close: '대화 상자 닫기'},
            messagebox: {
                title: '메시지',
                confirm: '확인',
                cancel: '취소',
                error: '올바르지 않은 입력',
                close: '대화 상자 닫기',
            },
        },
    },
    'fr-FR': {
        name: 'fr',
        el: {
            colorpicker: {
                confirm: 'OK',
                clear: 'Effacer',
                defaultLabel: 'sélecteur de couleur',
                description: 'La couleur actuelle est {color}. Appuyez sur Entrée pour sélectionner une nouvelle couleur.',
                alphaLabel: 'choisir la transparence',
            },
            inputNumber: {
                decrease: 'décrémenter',
                increase: 'incrémenter',
            },
            select: {
                loading: 'Chargement',
                noMatch: 'Aucune correspondance',
                noData: 'Aucune donnée',
                placeholder: 'Choisir',
            },
            pagination: {
                goto: 'Aller à',
                pagesize: '/page',
                total: 'Total {total}',
                pageClassifier: '',
                page: 'Page',
                prev: 'Aller à la page précédente',
                next: 'Aller à la page suivante',
                currentPage: 'page {pager}',
                prevPages: '{pager} pages précédentes',
                nextPages: '{pager} pages suivantes',
            },
            dialog: {close: 'Fermer la boîte de dialogue'},
            drawer: {close: 'Fermer la boîte de dialogue'},
            messagebox: {
                title: 'Message',
                confirm: 'Confirmer',
                cancel: 'Annuler',
                error: 'Erreur',
                close: 'Fermer la boîte de dialogue',
            },
        },
    },
    'ru-RU': {
        name: 'ru',
        el: {
            colorpicker: {
                confirm: 'OK',
                clear: 'Очистить',
                defaultLabel: 'выбор цвета',
                description: 'Текущий цвет: {color}. Нажмите Enter, чтобы выбрать новый цвет.',
                alphaLabel: 'выбрать прозрачность',
            },
            inputNumber: {
                decrease: 'уменьшить значение',
                increase: 'увеличить значение',
            },
            select: {
                loading: 'Загрузка',
                noMatch: 'Совпадений не найдено',
                noData: 'Нет данных',
                placeholder: 'Выбрать',
            },
            pagination: {
                goto: 'Перейти',
                pagesize: ' на странице',
                total: 'Всего {total}',
                pageClassifier: '',
                page: 'Страница',
                prev: 'Перейти на предыдущую страницу',
                next: 'Перейти на следующую страницу',
                currentPage: 'страница {pager}',
                prevPages: 'Предыдущие {pager} страниц',
                nextPages: 'Следующие {pager} страниц',
            },
            dialog: {close: 'Закрыть диалог'},
            drawer: {close: 'Закрыть диалог'},
            messagebox: {
                title: 'Сообщение',
                confirm: 'OK',
                cancel: 'Отмена',
                error: 'Недопустимый ввод данных',
                close: 'Закрыть диалог',
            },
        },
    },
    'es-ES': {
        name: 'es',
        el: {
            colorpicker: {
                confirm: 'Confirmar',
                clear: 'Despejar',
                defaultLabel: 'selector de color',
                description: 'El color actual es {color}. Pulsa Enter para seleccionar un nuevo color.',
                alphaLabel: 'elegir transparencia',
            },
            inputNumber: {
                decrease: 'disminuir valor',
                increase: 'aumentar valor',
            },
            select: {
                loading: 'Cargando',
                noMatch: 'No hay datos que coincidan',
                noData: 'Sin datos',
                placeholder: 'Seleccionar',
            },
            pagination: {
                goto: 'Ir a',
                pagesize: '/página',
                total: 'Total {total}',
                pageClassifier: '',
                page: 'Página',
                prev: 'Ir a la página anterior',
                next: 'Ir a la página siguiente',
                currentPage: 'página {pager}',
                prevPages: '{pager} páginas anteriores',
                nextPages: '{pager} páginas siguientes',
            },
            dialog: {close: 'Cerrar este diálogo'},
            drawer: {close: 'Cerrar este diálogo'},
            messagebox: {
                title: 'Mensaje',
                confirm: 'Aceptar',
                cancel: 'Cancelar',
                error: 'Entrada inválida',
                close: 'Cerrar este diálogo',
            },
        },
    },
};

function resolveEffectiveUiLanguage(language: UiLanguage): UiLanguage {
    return hasUiLanguageBundle(language) ? language : DEFAULT_UI_LANGUAGE;
}

/** 返回与当前已注册语言包一致的轻量 Element Plus locale；资源未就绪时回退 zh-CN。 */
export function resolveElementPlusLocale(language: UiLanguage): Language {
    return ELEMENT_PLUS_LOCALES[resolveEffectiveUiLanguage(language)];
}

/** 供局部取色器复用统一的清空按钮译文，保持与父级回退语言策略一致。 */
export function getElementPlusColorPickerClearLabel(language: UiLanguage): string {
    return ELEMENT_PLUS_LOCALES[resolveEffectiveUiLanguage(language)].el.colorpicker.clear;
}
