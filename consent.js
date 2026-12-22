'use strict';
// Guardian consent text for swimmers under 18.
// The wording is a draft for the project owner to review and approve. It makes
// no claim of legal compliance. The retention period is configuration, not prose:
// change AQUAMATCH_RETENTION_MONTHS and every place that shows the text follows.

const CONSENT_VERSION = '2026-12-v5';
const MESSAGING_CONSENT_VERSIONS = ['2026-12-v4', CONSENT_VERSION];
const DEFAULT_RETENTION_MONTHS = 12;
// Approved by the project owner: this is the address guardians write to.
const DEFAULT_CONTACT = 'ali.ahmed.info11.2007@gmail.com';

function retentionMonths() {
  const raw = Number(process.env.AQUAMATCH_RETENTION_MONTHS || DEFAULT_RETENTION_MONTHS);
  return Number.isInteger(raw) && raw >= 1 && raw <= 120 ? raw : DEFAULT_RETENTION_MONTHS;
}

function privacyContact() {
  const value = String(process.env.AQUAMATCH_PRIVACY_CONTACT || '').trim();
  return value || DEFAULT_CONTACT;
}

function monthsLabel(months) {
  if (months === 1) return 'شهر واحد';
  if (months === 2) return 'شهرين';
  return `${months} شهور`;
}

function sections(months = retentionMonths(), contact = privacyContact()) {
  return [
    {
      title: 'إيه اللي بتوافق عليه',
      items: ['أقرّ إنني ولي أمر السباح المذكور في الحجز، وأوافق على تسجيل بياناته وحجزه في AquaMatch.']
    },
    {
      title: 'البيانات اللي بنسجلها',
      items: [
        'اسم السباح وتاريخ ميلاده — لحساب العمر وتطبيق الحد الأدنى 4 سنوات.',
        'اسمك ورقم تليفونك كولي أمر — لتسجيل الموافقة ولتواصل إدارة المنصة عند الحاجة.',
        'تفاصيل الحجز: المدرب والنادي والباقة وتواريخ الحصص والسعر.',
        'أي ملاحظات تكتبها في خانة ملاحظات الحجز، ورسائل الحجز بعد إخفاء أرقام التليفون والإيميلات والروابط وحسابات التواصل اللي يتعرف عليها الفلتر.',
        'مش بنسجل صور ولا بيانات دفع، ومفيش أي تحصيل فلوس في النسخة الحالية.'
      ]
    },
    {
      title: 'مين يقدر يشوف البيانات',
      items: [
        'حساب السباح نفسه — بيشوف حجوزاته وملفه.',
        'المدرب اللي اتحجز عنده بيشوف تفاصيل حصصه واسم السباح وسنه والملاحظات بعد الفلترة. رقم ولي الأمر مش بيظهر للمدرب، وبيانات تواصل المدرب مش بتظهر للسباح أو ولي الأمر.',
        'رسائل الحجز جوّه AquaMatch. بيشوفها حساب الحجز، والمدرب المسؤول، وولي الأمر من حسابه بعد ما الإدارة تتحقق منه وتربطه بالحجز. مفيش رسائل SMS أو إيميلات للتنبيه.',
        'إدارة المنصة تقدر تشوف كل الحجوزات ورسائلها للإدارة والدعم.',
        'تقدر تختار تنبيهات الجهاز من المتصفح لو كانت متاحة. خدمة التنبيهات تستقبل بيانات توصيل التنبيه، بدون الاسم أو رقم التليفون أو تفاصيل الحجز أو نص الرسالة.',
        'محدش غيرهم، والبيانات مش بتتباع ومش بتتشارك مع جهات تانية.'
      ]
    },
    {
      title: 'مدة الاحتفاظ',
      items: [
        `بنحتفظ بالبيانات ${monthsLabel(months)} من تاريخ تسجيل الحجز بالنسبة للحجز ورسائله، ومن آخر تحديث للملف الشخصي بالنسبة للملف.`,
        'لو طلبت الحذف قبل كده، بنحذفها على طول.'
      ]
    },
    {
      title: 'سحب الموافقة والحذف',
      items: [
        'تقدر تسحب الموافقة في أي وقت من صفحة «حسابي» بزر «حذف بياناتي» — بيمسح ملف السباح وكل حجوزاته ورسائلها فوراً.',
        `أو تبعت طلب على ${contact} وهننفذه.`,
        'أي حجز جديد لسباح قاصر يحتاج موافقة جديدة.'
      ]
    }
  ];
}

function plainText(months = retentionMonths(), contact = privacyContact()) {
  return sections(months, contact)
    .map((s) => `${s.title}\n${s.items.map((i) => `- ${i}`).join('\n')}`)
    .join('\n\n');
}

function payload() {
  const months = retentionMonths();
  const contact = privacyContact();
  return {
    version: CONSENT_VERSION,
    retentionMonths: months,
    retentionLabel: monthsLabel(months),
    contact,
    title: 'إقرار ولي الأمر — سباح أقل من 18 سنة',
    sections: sections(months, contact),
    text: plainText(months, contact)
  };
}

module.exports = {
  CONSENT_VERSION, MESSAGING_CONSENT_VERSIONS, DEFAULT_RETENTION_MONTHS, DEFAULT_CONTACT,
  retentionMonths, privacyContact, monthsLabel, sections, plainText, payload
};
