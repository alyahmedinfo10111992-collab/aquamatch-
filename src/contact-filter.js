'use strict';

const REMOVED = '[تم إخفاء بيانات التواصل]';
const stop = '[^\\s<>"\']';
const label = '[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]{0,61}[\\p{L}\\p{N}])?';
const domain = `(?:${label}[.]){1,15}(?:[\\p{L}]{2,63}|xn--[a-z0-9-]{2,59})`;
const matchers = [
  new RegExp(`(?:[a-z][a-z0-9+.-]*:\\/\\/|(?:mailto|tel|sms|whatsapp|tg):|www\\.)${stop}+`, 'giu'),
  /[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+\s*@\s*[\p{L}\p{N}-]+(?:\s*\.\s*[\p{L}\p{N}-]+)+/gu,
  new RegExp(`(?<![\\p{L}\\p{N}_-])${domain}(?::[0-9]{1,5})?(?:[/?#]${stop}*)?`, 'giu'),
  new RegExp(`(?<![0-9.])(?:[0-9]{1,3}\\.){3}[0-9]{1,3}(?::[0-9]{1,5})?(?:[/?#]${stop}*)?`, 'gu'),
  /(?:\b(?:instagram|insta|telegram|facebook|snapchat|tiktok|discord|signal|whats\s*app)\b|إنستجرام|انستجرام|إنستغرام|انستغرام|تيليجرام|تليجرام|سناب شات|واتساب|فيسبوك|تيك توك)\s*[:=]\s*@?[\p{L}\p{N}_.-]+/giu,
  /@\s*[\p{L}\p{N}_][\p{L}\p{N}_.-]*/gu,
  // Egyptian numbers, international numbers and common separators. Use a
  // conservative seven-digit threshold, but leave date strings like 19-12-2026.
  /\+?\(?\p{Nd}(?:[\s().,\p{Pd}/·]*\p{Nd}){6,}\)?/gu
];

function filterContacts(text) {
  if (!text) return '';
  // Fold fullwidth forms and common lookalike separators, remove hidden
  // direction/format characters, and compare Arabic/Persian digits as ASCII.
  let safe = text.normalize('NFKC')
    .replace(/[\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
    .replace(/[。｡．]/g, '.')
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (char) => String(char.codePointAt(0) % 16));
  for (const regex of matchers) {
    safe = safe.replace(regex, (match) => {
      if (regex === matchers.at(-1) && /^(?:\d{4}-\d{2}-\d{2}|\d{2}[-./]\d{2}[-./]\d{4})$/.test(match)) return match;
      return REMOVED;
    });
  }
  return safe;
}

module.exports = { filterContacts, REMOVED };
