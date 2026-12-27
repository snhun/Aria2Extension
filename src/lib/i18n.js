/**
 * 国际化（i18n）薄封装。
 *
 * 【第一性原理】UI 文本的唯一真相源是 `_locales/<lang>/messages.json`。
 * 浏览器原生的 `i18n.getMessage(key, subs)` 对参数类型极其严格——传入数字
 * 就会抛异常并退化成空串；这里统一做字符串强转与降级，让调用方永远只需
 * 关心“显示哪条文案”。
 */
import { ext } from './ext.js';

/**
 * 读取本地化文案；找不到或运行时异常时回退为 key 本身，避免界面出现空白。
 */
export function t(key, substitutions) {
  try {
    // 浏览器 getMessage 只接受 string 或 string[]；若直接传数字（如错误码 9），
    // 会抛错导致翻译丢失，因此统一转为字符串。
    const subs = substitutions === undefined || substitutions === null
      ? undefined
      : (Array.isArray(substitutions) ? substitutions.map(String) : String(substitutions));
    return ext.i18n?.getMessage(key, subs) || key;
  } catch {
    return key;
  }
}

/**
 * 声明式翻译整棵 DOM 树上的 `data-i18n*` 属性，并同步 `<html lang>`。
 * 包括 `aria-label`，确保屏幕阅读器也使用用户当前的语言。
 */
export function applyI18n(root = document) {
  try {
    const uiLang = ext.i18n?.getUILanguage?.();
    if (uiLang) document.documentElement.lang = uiLang;
  } catch {}

  for (const el of root.querySelectorAll('[data-i18n],[data-i18n-placeholder],[data-i18n-title],[data-i18n-aria-label]')) {
    const { i18n, i18nPlaceholder, i18nTitle, i18nAriaLabel } = el.dataset;
    if (i18n) el.textContent = t(i18n);
    if (i18nPlaceholder) el.placeholder = t(i18nPlaceholder);
    if (i18nTitle) el.title = t(i18nTitle);
    if (i18nAriaLabel) el.setAttribute('aria-label', t(i18nAriaLabel));
  }
}
