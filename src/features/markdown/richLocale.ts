import { shallowRef } from 'vue';
import { getLocale, subscribeLocale } from '../../shared/i18n/locale';
import { translate, type Translator } from '../../shared/i18n/messages';

// Crepe's Vue components read these labels without rebuilding the editor.
const locale = shallowRef(getLocale());
subscribeLocale(() => {
  locale.value = getLocale();
});

export const richText: Translator = (key, params) => translate(locale.value, key, params);
