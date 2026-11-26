import i18next, { init, t as i18t, changeLanguage } from 'i18next';
import { loadLanguageResources } from 'virtual:i18n';

export const APPLICATION_NAME =
  '\u0059\u006f\u0075\u0054\u0075\u0062\u0065\u0020\u004d\u0075\u0073\u0069\u0063';

export const loadI18n = async (language = 'en') =>
  await init({
    resources: await loadLanguageResources(language),
    lng: 'en',
    fallbackLng: 'en',
    interpolation: {
      escapeValue: false,
    },
  });

export const setLanguage = async (language: string) => {
  // Ensure the target language bundle is loaded (only 'en' + startup lng are)
  const resources = await loadLanguageResources(language);
  for (const [code, resource] of Object.entries(resources)) {
    i18next.addResourceBundle(
      code,
      'translation',
      resource.translation,
      true,
      true,
    );
  }
  await changeLanguage(language);
};

export const t = i18t.bind(i18next);
