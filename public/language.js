import { workspaceCopy } from './workspace-copy.js';

export const languages = {
  ar: {
    direction: 'rtl',
    title: 'الساعات المكتبية | جامعة كفر الشيخ',
    university: 'جامعة كفر الشيخ',
    faculty: 'كلية الحاسبات والمعلومات',
    heading: 'الساعات المكتبية',
    intro: 'إدارة الساعات المكتبية والمواعيد الحضورية بين الطلاب وأعضاء هيئة التدريس.',
    label: 'العربية',
    ...workspaceCopy.ar,
  },
  en: {
    direction: 'ltr',
    title: 'Office Hours | Kafrelsheikh University',
    university: 'Kafrelsheikh University',
    faculty: 'Faculty of Computers and Information',
    heading: 'Office Hours',
    intro: 'Manage office hours and in-person appointments between students and faculty.',
    label: 'English',
    ...workspaceCopy.en,
  },
};

export function translate(root, locale) {
  const copy = languages[locale];
  for (const element of root.querySelectorAll('[data-copy]')) {
    element.textContent = copy[element.dataset.copy];
  }
  for (const element of root.querySelectorAll('[data-local-en]')) {
    element.textContent = locale === 'ar' ? element.dataset.localAr : element.dataset.localEn;
  }
  for (const element of root.querySelectorAll('[data-copy-label]')) {
    element.setAttribute('aria-label', copy[element.dataset.copyLabel]);
  }
  const counts = root.querySelectorAll('[data-count]');
  if (counts.length) {
    const numbers = new Intl.NumberFormat(locale);
    for (const element of counts) element.textContent = numbers.format(BigInt(element.dataset.count));
  }
  const formats = new Map();
  for (const element of root.querySelectorAll('[data-instant]')) {
    const { instant, zone, format } = element.dataset;
    const key = `${zone}/${format}`;
    if (!formats.has(key)) {
      const options = { timeZone: zone, calendar: 'gregory' };
      if (format !== 'time') options.dateStyle = 'medium';
      if (format !== 'date') options.timeStyle = 'short';
      formats.set(key, new Intl.DateTimeFormat(locale, options));
    }
    element.textContent = formats.get(key).format(new Date(instant));
  }
}

export function mountLanguage(document, storage) {
  const button = document.querySelector('#language');
  const storageKey = 'kfs-office-hours-language';
  let current = 'ar';

  function render() {
    const copy = languages[current];
    const other = current === 'ar' ? 'en' : 'ar';
    document.documentElement.lang = current;
    document.documentElement.dir = copy.direction;
    document.title = copy.title;
    translate(document, current);
    button.lang = other;
    button.dir = languages[other].direction;
    button.textContent = languages[other].label;
  }

  try {
    if (storage()?.getItem(storageKey) === 'en') current = 'en';
  } catch {
    // The switcher still works when the browser disables storage.
  }
  button.addEventListener('click', () => {
    current = current === 'ar' ? 'en' : 'ar';
    try {
      storage()?.setItem(storageKey, current);
    } catch {
      // Keep the language change for this page.
    }
    render();
  });
  render();
  button.hidden = false;
}

if (typeof document !== 'undefined') {
  mountLanguage(document, () => globalThis.localStorage);
}
