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

  for (const el of root.querySelectorAll('[data-i18n]')) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    el.title = t(el.dataset.i18nTitle);
  }
}
