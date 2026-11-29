import { describe, expect, it } from 'vitest';
import { createInstance } from 'i18next';
import en from '@/i18n/locales/en';
import zhCN from '@/i18n/locales/zh-CN';
import zhTW from '@/i18n/locales/zh-TW';
import ja from '@/i18n/locales/ja';
import ko from '@/i18n/locales/ko';
import es from '@/i18n/locales/es';
import fr from '@/i18n/locales/fr';
import de from '@/i18n/locales/de';
import ptPT from '@/i18n/locales/pt-PT';
import ptBR from '@/i18n/locales/pt-BR';
import lzhHant from '@/i18n/locales/zh-Hant-x-lzh';
import lzhHans from '@/i18n/locales/zh-Hans-x-lzh';
import { SUPPORTED_LOCALES } from '@/i18n/locale';

const resources: Record<string, any> = { en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko, es, fr, de, 'pt-PT': ptPT, 'pt-BR': ptBR, 'zh-Hant-x-lzh': lzhHant, 'zh-Hans-x-lzh': lzhHans };

describe('local Agent catalog coverage', () => {
  it('supplies matching UI keys and clear text in every supported locale', async () => {
    expect(Object.keys(resources).sort()).toEqual([...SUPPORTED_LOCALES].sort());
    const english = resources.en.mobileAgent;
    for (const locale of SUPPORTED_LOCALES) {
      const catalog = resources[locale].mobileAgent;
      expect(Object.keys(catalog).sort()).toEqual(Object.keys(english).sort());
      const i18n = createInstance();
      await i18n.init({ lng: locale, fallbackLng: false, resources: { [locale]: { translation: resources[locale] } } });
      for (const key of ['title','settings','approvalHint','notice.cancelled','notice.runFailed','role.user']) {
        expect(i18n.exists(`mobileAgent.${key}`), `${locale}:${key}`).toBe(true);
        expect(i18n.t(`mobileAgent.${key}`)).not.toBe(`mobileAgent.${key}`);
      }
    }
  });
});
