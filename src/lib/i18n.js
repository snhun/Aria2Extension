import { ext } from './ext.js';

export function t(key, substitutions) {
  try {
    // `getMessage` accepts a string or an array of strings and throws on
    // anything else, so the most natural call for a code or a count
    // (`t('errCode', 9)`) would fall through to the raw key instead of the
    // message. Coerce instead of losing the translation.
    const subs = Array.isArray(substitutions)
      ? substitutions.map((s) => (typeof s === 'string' ? s : String(s)))
      : (typeof substitutions === 'string' ? substitutions : undefined);
    return ext.i18n?.getMessage(key, subs) || key;
  } catch {
    return key;
  }
}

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
    // An accessible name is localised too: a hardcoded `aria-label="URL"` left
    // a Chinese screen-reader user listening to English in an otherwise
    // translated page.
    if (i18nAriaLabel) el.setAttribute('aria-label', t(i18nAriaLabel));
  }
}
