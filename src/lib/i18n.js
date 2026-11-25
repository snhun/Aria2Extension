import { ext } from './ext.js';

export function t(key, substitutions) {
  try {
    return ext.i18n?.getMessage(key, substitutions) || key;
  } catch {
    return key;
  }
}

export function applyI18n(root = document) {
  try {
    const uiLang = ext.i18n?.getUILanguage?.();
    if (uiLang) document.documentElement.lang = uiLang;
  } catch {}

  for (const el of root.querySelectorAll('[data-i18n],[data-i18n-placeholder],[data-i18n-title]')) {
    const { i18n, i18nPlaceholder, i18nTitle } = el.dataset;
    if (i18n) el.textContent = t(i18n);
    if (i18nPlaceholder) el.placeholder = t(i18nPlaceholder);
    if (i18nTitle) el.title = t(i18nTitle);
  }
}
