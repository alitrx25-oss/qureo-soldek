/* ==========================================================================
   QUREO SOLVER · v3 frontend
   Same backend contract as before. Frontend only:
     - public page  : free solver wizard + live progress + language switching
     - /vip0101     : VIP workspace + admin sections (session cookie + CSRF)
   Same-origin only. Browser PoW verification was removed by the owner, so the
   old challenge/sha256 code is gone. No inline JS (CSP: script-src 'self').
   ========================================================================== */
'use strict';

const API_BASE = '';
const BROWSER_HEADERS = { 'X-Qureo-Browser': '1' };

/* ---------- fetch with timeout (works without AbortSignal.timeout) ---------- */
async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  if (typeof AbortController === 'undefined') return fetch(url, options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- storage that survives blocked/private storage ---------- */
const volatileStorage = new Map();
function createSafeStorage(area) {
  const prefix = area + ':';
  return {
    getItem(key) {
      try {
        const value = window[area].getItem(key);
        return value === null ? (volatileStorage.get(prefix + key) ?? null) : value;
      } catch { return volatileStorage.get(prefix + key) ?? null; }
    },
    setItem(key, value) {
      volatileStorage.set(prefix + key, String(value));
      try { window[area].setItem(key, String(value)); } catch {}
    },
    removeItem(key) {
      volatileStorage.delete(prefix + key);
      try { window[area].removeItem(key); } catch {}
    },
  };
}
const storageLocal = createSafeStorage('localStorage');
const storageSession = createSafeStorage('sessionStorage');
/* legacy overrides are deliberately unsupported */
storageLocal.removeItem('qureoAdmin');
storageLocal.removeItem('qureoApiBase');
storageSession.removeItem('vip0101Key');
storageSession.removeItem('vip0101AccountId');

/* ---------- shared API response handling (Cloudflare aware) ---------- */
function reloadForChallenge() {
  const last = Number(storageSession.getItem('qureoCfReload') || '0');
  if (Date.now() - last < 15000) return false; // never a reload loop
  storageSession.setItem('qureoCfReload', String(Date.now()));
  window.location.reload();
  return true;
}

async function readApiJson(response, fallback = 'تعذر بدء الحل.') {
  const body = await response.text();
  const cloudflareRateLimit = /error\s*1015|you are being rate limited/i.test(body)
    || (response.status === 429 && /^\s*</.test(body));
  if (cloudflareRateLimit) {
    const error = new Error('انت بتضغط بسرعة ، استني 10-20 ثانية وجرب تاني');
    error.code = 'RATE_LIMITED';
    throw error;
  }
  // Cloudflare managed challenge intercepted the XHR: reload once so the
  // challenge renders at document level, then the student continues normally.
  const cfChallenge = (response.status === 403 || response.status === 503)
    && /_cf_chl_opt|challenges\.cloudflare\.com|just a moment/i.test(body);
  if (cfChallenge && reloadForChallenge()) {
    const error = new Error('جارٍ تحديث الصفحة لإعادة التحقق...');
    error.code = 'CF_CHALLENGE';
    throw error;
  }
  try {
    return body ? JSON.parse(body) : {};
  } catch {
    const error = new Error(fallback);
    error.code = 'INVALID_RESPONSE';
    throw error;
  }
}

/* ---------- clipboard ---------- */
function copyText(text, done) {
  const finish = typeof done === 'function' ? done : () => {};
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(finish, finish);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch {}
  document.body.removeChild(ta);
  finish();
}

/* ---------- toasts (non-blocking feedback) ---------- */
function toast(text, kind = '') {
  if (!text) return;
  let stack = document.querySelector('.toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'toast-stack';
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
  const item = document.createElement('div');
  item.className = 'toast' + (kind ? ' ' + kind : '');
  item.textContent = text;
  stack.appendChild(item);
  setTimeout(() => { item.style.opacity = '0'; setTimeout(() => item.remove(), 250); }, 4200);
}

const VIP_MODE = /^\/vip0101\/?$/.test(location.pathname);
if (VIP_MODE) {
  initVip0101();
} else if (document.querySelector('#solve-form')) {
  initFreeSolver();
}

/* ==========================================================================
   PUBLIC · free solver
   ========================================================================== */
function initFreeSolver() {
  const $ = (selector) => document.querySelector(selector);

  let currentUser = storageLocal.getItem('qureoUserKey') || '';
  let progressToken = storageLocal.getItem('qureoProgressToken') || '';
  let deviceFp = storageLocal.getItem('qureoFp');
  if (!deviceFp) {
    deviceFp = 'fp-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
    storageLocal.setItem('qureoFp', deviceFp);
  }

  const form = $('#solve-form');
  const button = $('#start-button');
  const statusBox = $('#status');
  const chaptersBox = $('#chapters');
  const activityBox = $('#activity');
  const activityCount = $('#activity-count');
  const runningBadge = $('#running-badge');
  const courseCards = $('#course-cards');
  const stepIndicator = $('#step-indicator');
  const btnNext = $('#btn-next');
  const btnBack = $('#btn-back');
  const joinModal = $('#join-modal');
  const categoryModal = $('#category-modal');
  const yearModal = $('#year-modal');
  const mismatchModal = $('#mismatch-modal');
  const credentialsModal = $('#credentials-modal');
  const credentialCode = $('#credential-code');
  const credentialPassword = $('#credential-password');
  const credentialError = $('#credential-error');
  const credentialRetry = $('#credential-retry');
  const selectionPill = $('#selection-pill');
  const confirmNote = $('#confirm-note');
  const joinedButton = $('#joined-button');

  let refreshing = false;
  let progressFailures = 0;
  let lastQueued = false;
  let activitySignature = '';
  let chaptersSignature = '';
  let selectedTrack = storageSession.getItem('qureoTrack') || '';
  let selectedYear = storageSession.getItem('qureoYear') || '';
  let selectedCourse = '';
  let step = 1;
  let solveJustStarted = false;
  let uiLanguage = 'ar';
  let mismatchHandled = '';
  let lastActivity = [];
  let lastChapters = [];
  let solveActivityBaseline = '[]';
  let credentialsTrack = '';
  let startingSolve = false;
  let solveInProgress = false;
  let rateLimitedUntil = 0;
  let freeSolvingOpen = true;

  const COURSES_BY_TRACK = {
    government: {
      one: [
        { key: 'js_fast_42', label: 'JavaScript', labelAr: 'جافاسكربت', desc: '42 chapters · Government schools', descAr: '42 فصل · مدارس حكومي' },
      ],
      two: [
        { key: 'js_fast', label: 'JavaScript', labelAr: 'جافاسكربت', desc: '54 chapters · Government schools', descAr: '54 فصل · مدارس حكومي' },
        { key: 'pylangs_fast', label: 'Python', labelAr: 'بايثون', desc: 'Complete course · Government schools', descAr: 'الكورس كامل · مدارس حكومي' },
        { key: 'fin', label: 'Financial Literacy', labelAr: 'ثقافة مالية', desc: 'Complete course · Government schools', descAr: 'الكورس كامل · مدارس حكومي' },
      ],
    },
    language: {
      one: [
        { key: 'jslangs_fast_42', label: 'JavaScript — Language Schools', desc: '42 chapters · First year' },
      ],
      two: [
        { key: 'jslangs_fast', label: 'JavaScript — Language Schools', desc: '54 chapters · Second year' },
        { key: 'pylangs', label: 'Python — Language Schools', desc: 'Complete course · Second year' },
        { key: 'sakafa_langs', label: 'Financial Literacy — Language Schools', desc: 'English course · 134 items' },
      ],
    },
  };

  /* [english, arabic] — language schools get a 100% English UI */
  const TEXT = {
    brandName: ['QUREO', 'حل كيريو'],
    brandSub: ['SOLVER', 'QUREO'],
    brandFooter: ['QUREO SOLVER', 'حل كيريو'],
    joinKicker: ['ONE QUICK STEP', 'خطوة واحدة سريعة'],
    joinTitle: ['Stay in the loop', 'تابع كل جديد'],
    joinBody: ['Get solver updates and new course releases on Telegram, then continue to the platform.', 'تابع تحديثات الحل والكورسات الجديدة على تيليجرام، وبعدها كمل للمنصة.'],
    joinOpen: ['Open Telegram', 'فتح تيليجرام'],
    joinedButton: ['I’ve joined — continue', 'انضمت — متابعة'],
    categoryKicker: ['MOST IMPORTANT STEP', 'أهم خطوة — ظبطها صح'],
    categoryTitle: ['Is your QUREO account in Arabic or English?', 'حسابك على كيريو بالعربي ولا بالإنجليزي؟'],
    categoryIntro: ['Pick Government for an Arabic portal, Language Schools for an English one. A wrong pick stops the solve instantly.', 'دي أهم خطوة! لو حسابك بالعربي اختار «حكومي»، ولو بالإنجليزي اختار «لغات». الاختيار الغلط بيخلي الحل يقف من أوله.'],
    govCard: ['Government', 'حكومي'],
    govCardDesc: ['Arabic QUREO portal · Year 1 & Year 2', 'حساب كيريو بالعربي — أولى وتانية بكالوريا'],
    langCard: ['Language Schools', 'لغات'],
    langCardDesc: ['English QUREO portal · JavaScript, Python & Financial Literacy', 'حساب كيريو بالإنجليزي — جافاسكربت وبايثون وثقافة مالية'],
    yearTitle: ['Choose your year', 'اختار سنتك'],
    yearBack: ['Back to school type', 'رجوع لنوع المدرسة'],
    yearKickerGov: ['GOVERNMENT SCHOOLS', 'مدارس حكومي'],
    yearKickerLang: ['LANGUAGE SCHOOLS', 'مدارس لغات'],
    yearBodyGov: ['Your year sets the right government course and chapter range.', 'سنتك بتحدد الكورس الحكومي وعدد الفصول الصحيح.'],
    yearBodyLang: ['Your year sets the right language-schools course and chapter range.', 'سنتك بتحدد كورس اللغات وعدد الفصول الصحيح.'],
    yearOne: ['First Year', 'أولى بكالوريا'],
    yearTwo: ['Second Year', 'تانية بكالوريا'],
    yearOneGovDesc: ['JavaScript · 42 chapters · Government', 'جافاسكربت · 42 فصل'],
    yearTwoGovDesc: ['JavaScript (54) · Python · Financial Literacy', 'جافاسكربت (54 فصل) · بايثون · ثقافة مالية'],
    yearOneLangDesc: ['JavaScript · 42 chapters · Language Schools', 'JavaScript · 42 فصل · لغات'],
    yearTwoLangDesc: ['JavaScript (54) · Python · Financial · Language Schools', 'JavaScript (54) وPython وFinancial · لغات'],
    trackGov: ['Government', 'حكومي'],
    trackLang: ['Language Schools', 'لغات'],
    yearShortOne: ['Year 1', 'أولى'],
    yearShortTwo: ['Year 2', 'تانية'],
    pickTrack: ['Pick school type & year ✎', 'اختار نوع مدرستك وسنتك ✎'],
    confirmNote: ['Final check — you are solving: {course} · {track} · {year}', 'تأكيد أخير — هتحل: {course} · {track} · {year}'],
    mismatchKicker: ['WRONG COURSE', 'اختيار غير صحيح'],
    mismatchTitleGov: ['You’re Language Schools but picked Government 😅', 'انت لغات لكن مختار حكومي 😅'],
    mismatchTitleLang: ['You’re Government but picked Language Schools 😅', 'انت حكومي لكن مختار لغات 😅'],
    mismatchBodyGov: ['Your QUREO account is on the English portal (Language Schools), but you picked Government. Hit "Edit selection" and choose Language Schools to start the right solve.', 'حسابك على كيريو بالإنجليزي (لغات)، بس انت اخترت «حكومي». دوس «تعديل الاختيار» واختار «لغات» عشان يبدأ الحل الصح.'],
    mismatchBodyLang: ['Your QUREO account is on the Arabic portal (Government), but you picked Language Schools. Hit "Edit selection" and choose Government to start the right solve.', 'حسابك على كيريو بالعربي (حكومي)، بس انت اخترت «لغات». دوس «تعديل الاختيار» واختار «حكومي» عشان يبدأ الحل الصح.'],
    mismatchRetry: ['Edit selection', 'تعديل الاختيار'],
    mismatchClose: ['Dismiss', 'إغلاق'],
    mismatchStatusGov: ['You’re Language Schools but picked Government — hit Edit selection and choose Language Schools.', 'انت لغات لكن مختار حكومي — دوس «تعديل الاختيار» واختار «لغات».'],
    mismatchStatusLang: ['You’re Government but picked Language Schools — hit Edit selection and choose Government.', 'انت حكومي لكن مختار لغات — دوس «تعديل الاختيار» واختار «حكومي».'],
    heroKicker: ['ONE PLATFORM. EVERY COURSE.', 'منصة واحدة. كل الكورسات.'],
    heroLine1: ['Choose it. Solve it.', 'اختارها. حلها.'],
    heroLine2: ['Move forward.', 'وتقدّم للأمام.'],
    heroBody: ['Fast, accurate course completion with a private live feed for every session. No clutter—just the courses that belong to your year.', 'حل سريع ودقيق للكورسات مع نشاط مباشر خاص بكل جلسة. من غير زحمة—بس الكورسات المناسبة لسنتك.'],
    tagActive: ['30 active solvers', '30 حل نشط'],
    tagQueue: ['Smart queue', 'طابور ذكي'],
    tagProgress: ['Live progress', 'تقدم مباشر'],
    startTitle: ['Start a new solve', 'ابدأ حل جديد'],
    startSubtitle: ['Four quick steps. We handle the rest.', 'أربع خطوات سريعة. والباقي علينا.'],
    courseLabel: ['Choose your course', 'اختار الكورس'],
    courseDesc: ['Only courses for your year are shown. Tap the pill above to change school type or year.', 'هتظهر بس الكورسات المناسبة لسنتك. دوس على البطاقة اللي فوق لو عايز تغيّر نوع المدرسة أو السنة.'],
    phoneLabel: ['Phone number', 'رقم الموبايل'],
    phonePlaceholder: ['01xxxxxxxxx', '01xxxxxxxxx'],
    phoneHint: ['Used only if we need to contact you about your session.', 'هنستخدمه بس لو احتجنا نتواصل معاك بخصوص جلستك.'],
    codeLabel: ['Student ID', 'كود الطالب'],
    codePlaceholder: ['Enter your QUREO student ID', 'اكتب كود الطالب بتاع كيريو'],
    codeHint: ['The student ID assigned to your QUREO account.', 'كود الطالب المخصص لحسابك على كيريو.'],
    passwordLabel: ['Password', 'كلمة السر'],
    passwordPlaceholder: ['Enter your QUREO password', 'اكتب كلمة سر كيريو'],
    passwordHint: ['Your credentials are used only to complete your selected course.', 'بياناتك بتتستخدم بس لإكمال الكورس اللي اخترته.'],
    backButton: ['Back', 'رجوع'],
    nextButton: ['Next', 'التالي'],
    startButton: ['Start solving', 'ابدأ الحل'],
    readyStatus: ['Ready when you are.', 'جاهزين لما تكون جاهز.'],
    privacyNote: ['One active solve per device', 'حل واحد نشط لكل جهاز'],
    progressTitle: ['Live progress', 'التقدم المباشر'],
    progressSubtitle: ['Updates from your current session only.', 'تحديثات من جلستك الحالية بس.'],
    idle: ['Idle', 'متوقف'],
    completedItems: ['Completed items', 'عناصر مكتملة'],
    latestChapter: ['Latest chapter', 'آخر فصل'],
    solverStatus: ['Solver status', 'حالة الحل'],
    activityTitle: ['Activity feed', 'النشاط المباشر'],
    chaptersTitle: ['Chapters', 'الفصول'],
    sessionOnly: ['Your session only', 'جلستك بس'],
    emptyActivity: ['Your session activity will appear here.', 'نشاط جلستك هيظهر هنا.'],
    emptyChapters: ['No progress for this account yet.', 'لسه مفيش تقدم للحساب ده.'],
    footerTagline: ['Less waiting. More learning.', 'انتظار أقل. تعلم أكتر.'],
    stepOf: ['Step {step} of 4', 'الخطوة {step} من 4'],
    courseSelected: ['{course} selected. Click Next to continue.', 'تم اختيار {course}. دوس التالي عشان تكمل.'],
    chooseCourse: ['Choose a course to continue.', 'اختار كورس عشان تكمل.'],
    phoneRequired: ['Enter your phone number first.', 'اكتب رقم موبايلك الأول.'],
    codeRequired: ['Enter your student ID first.', 'اكتب كود الطالب الأول.'],
    passwordRequired: ['Enter your password first.', 'اكتب كلمة السر الأول.'],
    goBackCourse: ['Go back and choose a course first.', 'ارجع واختار الكورس الأول.'],
    joinedSuccess: ['You’re all set. Continue below.', 'تم التفعيل. كمل من تحت.'],
    starting: ['Starting your solve…', 'جارٍ بدء الحل…'],
    started: ['Your solve has started. Watch the live activity below.', 'بدأ الحل. تابع النشاط المباشر تحت.'],
    queueFirst: ['You are number 1 in queue — your solve starts as soon as any request finishes.', 'انت دورك رقم: 1 — هيبدأ الحل أول ما أي طلب يخلص.'],
    queueLater: ['You are number {position} in queue — your solve starts after {remaining} requests.', 'انت دورك رقم: {position} — هيبدأ الحل بعد {remaining} طلبات قبلك.'],
    queueStatus: ['Queue #{position}', 'دورك رقم {position}'],
    solvingNow: ['Solving now', 'يعمل الآن'],
    invalidCredentials: ['Invalid login credentials.', 'بيانات الدخول غير صحيحة.'],
    credentialsTitle: ['Your details are incorrect. Enter the correct ID:', 'معلوماتك غلط! اكتب الكود صح:'],
    credentialCode: ['ID', 'الكود'],
    credentialPassword: ['Password', 'الباسورد'],
    credentialsTrack: ['Are you sure about Government or Language Schools?', 'متاكد حكومي او لغات؟'],
    credentialRetry: ['Start solving now (no queue)', 'أبدا الحل مباشرة (بدون طابور)'],
    rateLimited: ['You’re clicking too quickly — wait 10–20 seconds and try again.', 'انت بتضغط بسرعة ، استني 10-20 ثانية وجرب تاني'],
    connectionSlow: ['Connection is slow — retrying automatically.', 'الاتصال بطيء — بنعيد المحاولة تلقائيًا.'],
    readProgressError: ['Unable to read progress.', 'تعذر قراءة التقدم.'],
    startError: ['Unable to start the solve.', 'تعذر بدء الحل.'],
    serverBusy: ['The server is busy — please try again in a few seconds.', 'السيرفر مشغول — حاول تاني بعد ثواني.'],
    events: ['events', 'أحداث'],
    chapter: ['Chapter', 'الفصل'],
    solved: ['solved', 'تم حله'],
  };

  function t(key, values = {}) {
    let value = TEXT[key]?.[uiLanguage === 'en' ? 0 : 1] ?? key;
    for (const [name, replacement] of Object.entries(values)) value = value.replaceAll(`{${name}}`, replacement);
    return value;
  }

  function applyLanguage(forceLang) {
    uiLanguage = forceLang || (selectedTrack === 'language' ? 'en' : 'ar');
    document.documentElement.lang = uiLanguage;
    document.documentElement.dir = uiLanguage === 'ar' ? 'rtl' : 'ltr';
    document.querySelectorAll('[data-i18n]').forEach((element) => {
      element.textContent = t(element.dataset.i18n);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((element) => {
      element.placeholder = t(element.dataset.i18nPlaceholder);
    });
    activitySignature = '';
    chaptersSignature = '';
    renderActivity(lastActivity);
    renderChapters(lastChapters);
    updatePill();
    updateConfirm();
  }

  const hasValidSelection = () => Boolean(COURSES_BY_TRACK[selectedTrack]?.[selectedYear]);
  function setStatus(message, type = '') {
    statusBox.textContent = message;
    statusBox.className = `status ${type}`;
  }
  const trackLabel = () => t(selectedTrack === 'language' ? 'trackLang' : 'trackGov');
  const yearLabel = () => t(selectedYear === 'one' ? 'yearShortOne' : 'yearShortTwo');

  function updatePill() {
    selectionPill.textContent = hasValidSelection()
      ? `${trackLabel()} · ${yearLabel()} ✎`
      : t('pickTrack');
  }

  function courseLabelOf(key) {
    for (const track of Object.values(COURSES_BY_TRACK)) {
      for (const year of Object.values(track)) {
        const found = year.find((c) => c.key === key);
        if (found) return found.label;
      }
    }
    return key;
  }

  function updateConfirm() {
    confirmNote.textContent = (hasValidSelection() && selectedCourse)
      ? t('confirmNote', { course: courseLabelOf(selectedCourse), track: trackLabel(), year: yearLabel() })
      : '';
  }

  function showStep(n) {
    step = Math.min(Math.max(n, 1), 4);
    document.querySelectorAll('.wizard-step').forEach((el) => {
      el.classList.toggle('active', Number(el.dataset.step) === step);
    });
    document.querySelectorAll('.wizard-dot').forEach((el) => {
      const index = Number(el.dataset.dot);
      el.classList.toggle('done', index < step);
      el.classList.toggle('now', index === step);
    });
    stepIndicator.textContent = t('stepOf', { step });
    btnBack.style.display = step === 1 ? 'none' : '';
    btnNext.style.display = step === 4 ? 'none' : '';
    button.style.display = step === 4 ? '' : 'none';
    updateConfirm();
  }

  function courseIcon(key) {
    if (uiLanguage === 'ar') {
      if (key.startsWith('js')) return 'ج';
      if (key.startsWith('py')) return 'ب';
      return 'ث';
    }
    if (key.startsWith('js')) return 'JS';
    if (key.startsWith('py')) return 'PY';
    return 'FI';
  }

  function renderCourses() {
    const list = COURSES_BY_TRACK[selectedTrack]?.[selectedYear] || [];
    courseCards.replaceChildren();
    selectedCourse = '';
    for (const course of list) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'course-card';
      card.dataset.course = course.key;
      const icon = document.createElement('span');
      icon.className = 'course-icon';
      icon.textContent = courseIcon(course.key);
      const text = document.createElement('span');
      const title = document.createElement('strong');
      title.textContent = uiLanguage === 'ar' ? (course.labelAr || course.label) : course.label;
      const desc = document.createElement('small');
      desc.textContent = uiLanguage === 'ar' ? (course.descAr || course.desc) : course.desc;
      text.append(title, desc);
      card.append(icon, text);
      card.addEventListener('click', () => {
        courseCards.querySelectorAll('.course-card').forEach((c) => c.classList.remove('selected'));
        card.classList.add('selected');
        selectedCourse = course.key;
        setStatus(t('courseSelected', { course: course.label }), 'success');
        updateConfirm();
      });
      courseCards.appendChild(card);
    }
    updateConfirm();
  }

  function configureYearModal() {
    const gov = selectedTrack === 'government';
    $('#year-kicker').textContent = t(gov ? 'yearKickerGov' : 'yearKickerLang');
    $('#year-body').textContent = t(gov ? 'yearBodyGov' : 'yearBodyLang');
    $('#year-one-title').textContent = t('yearOne');
    $('#year-two-title').textContent = t('yearTwo');
    $('#year-one-desc').textContent = t(gov ? 'yearOneGovDesc' : 'yearOneLangDesc');
    $('#year-two-desc').textContent = t(gov ? 'yearTwoGovDesc' : 'yearTwoLangDesc');
  }

  function showSelection() {
    applyLanguage();
    if (hasValidSelection()) {
      categoryModal.classList.add('hidden');
      yearModal.classList.add('hidden');
      renderCourses();
    } else if (!selectedTrack) {
      yearModal.classList.add('hidden');
      categoryModal.classList.remove('hidden');
    } else {
      categoryModal.classList.add('hidden');
      configureYearModal();
      yearModal.classList.remove('hidden');
    }
    updatePill();
    updateConfirm();
  }

  function persistSelection() {
    storageSession.setItem('qureoTrack', selectedTrack);
    storageSession.setItem('qureoYear', selectedYear);
  }

  function chooseCategory(track) {
    selectedTrack = track;
    selectedYear = '';
    selectedCourse = '';
    persistSelection();
    showSelection();
  }

  function chooseYear(year) {
    selectedYear = year;
    selectedCourse = '';
    persistSelection();
    showSelection();
    showStep(1);
  }

  $('#category-government').addEventListener('click', () => chooseCategory('government'));
  $('#category-language').addEventListener('click', () => chooseCategory('language'));
  $('#year-one').addEventListener('click', () => chooseYear('one'));
  $('#year-two').addEventListener('click', () => chooseYear('two'));
  $('#year-back').addEventListener('click', () => {
    selectedTrack = '';
    selectedYear = '';
    persistSelection();
    showSelection();
  });
  selectionPill.addEventListener('click', () => categoryModal.classList.remove('hidden'));

  btnNext.addEventListener('click', () => {
    if (step === 1) {
      if (!selectedCourse) return setStatus(t('chooseCourse'), 'error');
    } else if (step === 2) {
      if (!$('#phone').value.trim()) return setStatus(t('phoneRequired'), 'error');
    } else if (step === 3) {
      if (!$('#code').value.trim()) return setStatus(t('codeRequired'), 'error');
    }
    setStatus('');
    showStep(step + 1);
  });
  btnBack.addEventListener('click', () => showStep(step - 1));

  /* ---------- Telegram join gate ---------- */
  let joinCompleted = storageSession.getItem('qureoJoined') === 'true';
  if (joinCompleted) {
    joinModal.classList.add('hidden');
    syncStartButton();
    showSelection();
  } else {
    applyLanguage();
  }
  function completeJoin() {
    joinCompleted = true;
    storageSession.setItem('qureoJoined', 'true');
    joinModal.classList.add('hidden');
    syncStartButton();
    try {
      showSelection();
    } catch {
      categoryModal.classList.remove('hidden');
      yearModal.classList.add('hidden');
    }
    setStatus(t('joinedSuccess'), 'success');
  }
  joinedButton.addEventListener('click', completeJoin);

  /* ---------- activity + chapters ---------- */
  function localizeActivityText(rawText) {
    if (uiLanguage !== 'ar') return rawText.replaceAll('المعلومات خاطئة', 'Invalid login credentials');
    let text = rawText.replaceAll('المعلومات خاطئة', 'بيانات الدخول غير صحيحة').replaceAll('Invalid login credentials', 'بيانات الدخول غير صحيحة');
    text = text.replace(/You are number (\d+) in queue — your solve starts after (\d+) requests/, 'انت دورك رقم: $1 — هيبدأ الحل بعد $2 طلبات قبلك');
    text = text.replace('You are number 1 in queue — your solve starts as soon as any request finishes', 'انت دورك رقم: 1 — هيبدأ الحل أول ما أي طلب يخلص');
    return text;
  }

  function localizeError(message) {
    if (uiLanguage !== 'ar') return message;
    if (message.includes('already have a solve in progress')) return 'عندك حل شغال بالفعل، استنى لما يخلص.';
    if (message.includes('This account already has a solve in progress')) return 'الحساب ده عنده حل شغال بالفعل.';
    if (message.includes('Unable to start')) return t('startError');
    if (message.includes('required')) return 'بيانات ناقصة أو غير صحيحة.';
    if (message.includes('Too many') || message.includes('rate limit')) return 'عدد الطلبات كبير. انتظر قليلًا ثم أعد المحاولة.';
    if (message.includes('browser verification') || message.includes('browser request')) return 'فشل التحقق من المتصفح. أعد المحاولة.';
    if (!/[؀-ۿ]/.test(message)) return 'حصل خطأ غير متوقع أثناء الاتصال بالسيرفر. حاول مرة أخرى.';
    return message;
  }

  function renderActivity(lines) {
    const signature = JSON.stringify(lines);
    activityCount.textContent = `${lines.length} ${t('events')}`;
    if (signature === activitySignature) return;
    const stickToBottom = !activitySignature || activityBox.scrollHeight - activityBox.scrollTop - activityBox.clientHeight < 45;
    activitySignature = signature;
    activityBox.replaceChildren();
    if (!lines.length) {
      const empty = document.createElement('div');
      empty.className = 'empty compact';
      empty.textContent = t('emptyActivity');
      activityBox.appendChild(empty);
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const rawText of lines) {
      const text = localizeActivityText(rawText);
      const row = document.createElement('div');
      const lower = text.toLowerCase();
      row.className = 'activity-line';
      if (/done|answered|completed|clear|perfect/.test(lower)) row.classList.add('success');
      if (/error|failed|skipped|exception|traceback|خطأ|خاطئة/.test(lower)) row.classList.add('error');
      if (/^(lesson|chapter|course|review)/.test(lower)) row.classList.add('current');
      row.textContent = text;
      fragment.appendChild(row);
    }
    activityBox.appendChild(fragment);
    if (stickToBottom) activityBox.scrollTop = activityBox.scrollHeight;
  }

  function renderChapters(chapters) {
    const signature = JSON.stringify(chapters);
    if (signature === chaptersSignature) return;
    chaptersSignature = signature;
    chaptersBox.replaceChildren();
    if (!chapters.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = t('emptyChapters');
      chaptersBox.appendChild(empty);
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const item of chapters) {
      const card = document.createElement('div');
      card.className = 'chapter';
      const text = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = `${t('chapter')} ${item.chapter}`;
      const detail = document.createElement('small');
      detail.textContent = item.lessons.join(' · ');
      detail.title = item.lessons.join(' · ');
      text.append(title, detail);
      const count = document.createElement('span');
      count.textContent = `${item.lessons.length} ${t('solved')}`;
      card.append(text, count);
      fragment.appendChild(card);
    }
    chaptersBox.appendChild(fragment);
  }

  /* ---------- wrong course / wrong credentials detection ---------- */
  function detectCourseMismatch(activity) {
    const start = Math.max(0, activity.length - 60);
    for (let i = activity.length - 1; i >= start; i--) {
      const line = String(activity[i] || '');
      if (line.includes('COURSE_MISMATCH') || line.includes("reading 'id'") || line.includes('basic_section') || line.includes('course fetch failed')) {
        if (mismatchHandled === line) return;
        mismatchHandled = line;
        solveJustStarted = false;
        const gov = selectedTrack !== 'language';
        $('#mismatch-title').textContent = t(gov ? 'mismatchTitleGov' : 'mismatchTitleLang');
        $('#mismatch-body').textContent = t(gov ? 'mismatchBodyGov' : 'mismatchBodyLang');
        mismatchModal.classList.remove('hidden');
        setStatus(t(gov ? 'mismatchStatusGov' : 'mismatchStatusLang'), 'error');
        return;
      }
    }
  }

  $('#mismatch-retry').addEventListener('click', () => {
    mismatchModal.classList.add('hidden');
    mismatchHandled = '';
    currentUser = '';
    progressToken = '';
    solveInProgress = false;
    syncStartButton();
    storageLocal.removeItem('qureoUserKey');
    storageLocal.removeItem('qureoProgressToken');
    activitySignature = '';
    chaptersSignature = '';
    selectedCourse = '';
    selectedTrack = '';
    selectedYear = '';
    persistSelection();
    setStatus('');
    showStep(1);
    showSelection();
    refreshProgress();
  });
  $('#mismatch-close').addEventListener('click', () => mismatchModal.classList.add('hidden'));

  function updateCredentialsTrack() {
    document.querySelectorAll('[data-credential-track]').forEach((option) => {
      const selected = option.dataset.credentialTrack === credentialsTrack;
      option.classList.toggle('selected', selected);
      option.setAttribute('aria-pressed', String(selected));
    });
  }

  function equivalentCourseForTrack(track) {
    const kind = selectedCourse.startsWith('js') ? 'js' : selectedCourse.startsWith('py') ? 'py' : 'fin';
    if (kind === 'js') return `${track === 'language' ? 'jslangs' : 'js'}_fast${selectedYear === 'one' ? '_42' : ''}`;
    if (kind === 'py') return track === 'language' ? 'pylangs' : 'pylangs_fast';
    return track === 'language' ? 'sakafa_langs' : 'fin';
  }

  function showInvalidCredentials() {
    solveJustStarted = false;
    credentialsTrack = selectedTrack || 'government';
    credentialCode.value = $('#code').value;
    credentialPassword.value = $('#password').value;
    credentialError.textContent = '';
    updateCredentialsTrack();
    setStatus('');
    credentialsModal.classList.remove('hidden');
    requestAnimationFrame(() => {
      credentialCode.focus();
      credentialCode.select();
    });
  }

  function detectInvalidCredentials(activity) {
    if (!solveJustStarted || JSON.stringify(activity) === solveActivityBaseline) return;
    const start = Math.max(0, activity.length - 60);
    for (let i = activity.length - 1; i >= start; i--) {
      const line = String(activity[i] || '');
      if (/المعلومات\s+(?:خاطئة|خطأ)|invalid credentials|login rejected/i.test(line)) {
        showInvalidCredentials();
        return;
      }
    }
  }

  function showCredentialError(message) {
    credentialError.textContent = message;
    credentialError.className = 'status error';
  }

  document.querySelectorAll('[data-credential-track]').forEach((option) => {
    option.addEventListener('click', () => {
      if (startingSolve) return;
      credentialsTrack = option.dataset.credentialTrack;
      updateCredentialsTrack();
    });
  });

  $('#credentials-close').addEventListener('click', () => {
    if (startingSolve) return;
    credentialsModal.classList.add('hidden');
    credentialError.textContent = '';
  });

  $('#credentials-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (startingSolve) return;
    const code = credentialCode.value.trim();
    const password = credentialPassword.value;
    if (!code) return showCredentialError(t('codeRequired'));
    if (!password) return showCredentialError(t('passwordRequired'));
    $('#code').value = code;
    $('#password').value = password;
    if (credentialsTrack !== selectedTrack) {
      const nextCourse = equivalentCourseForTrack(credentialsTrack);
      selectedTrack = credentialsTrack;
      selectedCourse = nextCourse;
      persistSelection();
      applyLanguage();
      renderCourses();
      selectedCourse = nextCourse;
      const card = [...courseCards.querySelectorAll('.course-card')].find((item) => item.dataset.course === nextCourse);
      if (card) card.classList.add('selected');
      updateConfirm();
    }
    void startSolve();
  });

  function syncStartButton() {
    button.disabled = startingSolve || solveInProgress || !joinCompleted;
    credentialRetry.disabled = startingSolve || solveInProgress;
  }

  /* ---------- live progress ---------- */
  async function refreshProgress() {
    if (refreshing) return;
    if (!currentUser) {
      solveInProgress = false;
      syncStartButton();
      $('#completed-count').textContent = '0';
      $('#last-chapter').textContent = '—';
      $('#running').textContent = t('idle');
      runningBadge.textContent = t('idle');
      runningBadge.classList.remove('active');
      lastActivity = [];
      lastChapters = [];
      renderActivity(lastActivity);
      renderChapters(lastChapters);
      return;
    }
    refreshing = true;
    try {
      const response = await fetchWithTimeout(`${API_BASE}/api/progress?user=${encodeURIComponent(currentUser)}`, {
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { ...BROWSER_HEADERS, 'X-Progress-Token': progressToken },
      });
      const data = await readApiJson(response, t('readProgressError'));
      if (response.status === 401) {
        currentUser = '';
        progressToken = '';
        solveInProgress = false;
        syncStartButton();
        storageLocal.removeItem('qureoUserKey');
        storageLocal.removeItem('qureoProgressToken');
        throw new Error(uiLanguage === 'ar' ? 'انتهت جلسة المتابعة. ابدأ الحل مرة أخرى.' : 'Your progress session expired. Start the solve again.');
      }
      if (!response.ok) throw new Error(data.error || t('readProgressError'));
      if (progressFailures >= 10 || rateLimitedUntil) setStatus('');
      progressFailures = 0;
      rateLimitedUntil = 0;
      $('#completed-count').textContent = data.completed_count;
      $('#last-chapter').textContent = data.last_chapter || '—';
      const queued = Boolean(data.queued);
      if (data.free_disabled) {
        applyFreeSolving(false);
        setStatus(uiLanguage === 'ar' ? 'الحل المجاني مغلق مؤقتا — الطابور متوقف. هتكمل تلقائي بمجرد إعادة الفتح.' : 'Free solving is temporarily closed — the queue is paused.', 'error');
      }
      solveInProgress = queued || Boolean(data.running);
      syncStartButton();
      lastQueued = queued;
      const queuePosition = data.queue_position || 0;
      $('#running').textContent = queued ? t('queueStatus', { position: queuePosition }) : data.running ? t('solvingNow') : t('idle');
      runningBadge.textContent = queued ? t('queueStatus', { position: queuePosition }) : data.running ? (uiLanguage === 'ar' ? 'مباشر' : 'Live') : t('idle');
      runningBadge.classList.toggle('active', data.running || queued);
      const activity = Array.isArray(data.activity) ? data.activity : [];
      lastActivity = activity;
      lastChapters = Array.isArray(data.chapters) ? data.chapters : [];
      renderActivity(activity);
      detectInvalidCredentials(activity);
      detectCourseMismatch(activity);
      renderChapters(lastChapters);
    } catch (error) {
      if (error.code === 'RATE_LIMITED') {
        progressFailures = 0;
        rateLimitedUntil = Date.now() + 20000;
        setStatus(t('rateLimited'), 'error');
      } else {
        progressFailures += 1;
        if (progressFailures >= 10) setStatus(t('connectionSlow'), 'error');
      }
    } finally {
      refreshing = false;
    }
  }

  /* ---------- free-solver closed notice (owner toggle) ---------- */
  function applyFreeSolving(open) {
    freeSolvingOpen = open;
    const existing = document.getElementById('free-closed-notice');
    if (existing) existing.remove();
    if (open) {
      form.style.display = '';
      return;
    }
    form.style.display = 'none';
    const notice = document.createElement('div');
    notice.id = 'free-closed-notice';
    notice.className = 'free-closed-notice';
    const title = document.createElement('h3');
    title.textContent = 'الحل المجاني مغلق مؤقتا';
    const text = document.createElement('p');
    text.textContent = 'انضم الي التيليجرام لمعرفة التفاصيل';
    const link = document.createElement('a');
    link.className = 'free-closed-link';
    link.href = 'https://t.me/qureosolver';
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'اضغط هنا للانضمام (t.me/qureosolver)';
    const brand = document.createElement('small');
    brand.textContent = 'QUREO SOLVER';
    notice.append(title, text, link, brand);
    form.parentNode.insertBefore(notice, form.nextSibling);
  }

  async function checkFreeSolving() {
    try {
      const response = await fetchWithTimeout(`${API_BASE}/api/health`, { credentials: 'same-origin', cache: 'no-store' });
      const data = await readApiJson(response);
      if (data && typeof data.free_solving === 'boolean') applyFreeSolving(data.free_solving);
    } catch { /* best effort - the solve POST itself also guards */ }
  }
  setInterval(() => { void checkFreeSolving(); }, 30000);

  /* ---------- start ---------- */
  async function postSolve(payload) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetchWithTimeout(`${API_BASE}/api/solve`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', ...BROWSER_HEADERS },
          body: JSON.stringify(payload),
        });
        const data = await readApiJson(response, t('startError'));
        if ((response.status === 409 || response.status === 429) && data.user_key) {
          return { data, already: true };
        }
        if (data && data.code === 'FREE_DISABLED') {
          applyFreeSolving(false);
          throw new Error(data.error || 'الحل المجاني مغلق مؤقتا.');
        }
        if (!response.ok) throw new Error(data.error || t('startError'));
        return { data, already: false };
      } catch (error) {
        if (error.code === 'RATE_LIMITED') throw error;
        lastError = error;
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 750));
      }
    }
    throw lastError;
  }

  async function startSolve() {
    if (startingSolve || solveInProgress) return;
    if (!freeSolvingOpen) return setStatus('الحل المجاني مغلق مؤقتا.', 'error');
    if (!selectedCourse) return setStatus(t('goBackCourse'), 'error');
    if (!$('#password').value) return setStatus(t('passwordRequired'), 'error');
    startingSolve = true;
    button.disabled = true;
    credentialRetry.disabled = true;
    setStatus(t('starting'));
    if (!credentialsModal.classList.contains('hidden')) {
      credentialError.textContent = t('starting');
      credentialError.className = 'status';
    }
    const payload = {
      phone: $('#phone').value.trim(),
      code: $('#code').value.trim(),
      password: $('#password').value,
      course: selectedCourse,
      chapter: null,
      fingerprint: deviceFp,
    };
    try {
      const { data, already } = await postSolve(payload);
      currentUser = data.user_key;
      progressToken = String(data.progress_token || '');
      if (!currentUser || !progressToken) throw new Error(t('startError'));
      solveInProgress = true;
      syncStartButton();
      storageLocal.setItem('qureoUserKey', currentUser);
      storageLocal.setItem('qureoProgressToken', progressToken);
      activitySignature = '';
      mismatchHandled = '';
      mismatchModal.classList.add('hidden');
      credentialsModal.classList.add('hidden');
      credentialError.textContent = '';
      solveActivityBaseline = JSON.stringify(lastActivity);
      solveJustStarted = true;
      lastQueued = Boolean(data.queued);
      $('#running').textContent = lastQueued ? t('queueStatus', { position: data.queue_position || 1 }) : t('solvingNow');
      runningBadge.textContent = lastQueued ? t('queueStatus', { position: data.queue_position || 1 }) : (uiLanguage === 'ar' ? 'مباشر' : 'Live');
      runningBadge.classList.add('active');
      if (already) {
        setStatus(uiLanguage === 'ar' ? 'عندك حل شغال بالفعل — بنتابع نفس الجلسة.' : 'A solve is already running — following the same session.', 'success');
      } else if (data.queued) {
        setStatus(data.queue_position > 1 ? t('queueLater', { position: data.queue_position, remaining: data.queue_position - 1 }) : t('queueFirst'), 'success');
      } else {
        setStatus(t('started'), 'success');
      }
      toast(uiLanguage === 'ar' ? 'الحل اتسجل ✓ تابع النشاط تحت.' : 'Solve registered — watch the live feed.', 'ok');
      void refreshProgress();
    } catch (error) {
      const message = error.name === 'AbortError' ? t('serverBusy') : localizeError(error.message);
      if (error.code === 'RATE_LIMITED') rateLimitedUntil = Date.now() + 20000;
      setStatus(message, 'error');
      if (!credentialsModal.classList.contains('hidden')) showCredentialError(message);
      solveInProgress = false;
      syncStartButton();
    } finally {
      startingSolve = false;
      syncStartButton();
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void startSolve();
  });

  async function progressLoop() {
    await refreshProgress();
    const normalDelay = lastQueued ? 10000 : 5000;
    setTimeout(progressLoop, Math.max(normalDelay, rateLimitedUntil - Date.now()));
  }

  showStep(1);
  void progressLoop();
  void checkFreeSolving();
}

/* ==========================================================================
   /vip0101 · VIP workspace + admin
   ========================================================================== */
function initVip0101() {
  document.title = 'QUREO VIP · لوحة الحل الخاصة';
  const $ = (selector) => document.querySelector(selector);
  const gate = $('#vip-gate');
  const dashboard = $('#vip-dashboard');
  const loginButton = $('#vip-login-button');
  const startButton = $('#vip-start-button');
  const solveMessage = $('#vip-solve-message');
  const accountMessage = $('#vip-account-message');

  const courses = {
    gov: [
      ['gov_js1', 'جافاسكربت أولى — 42 فصل'],
      ['gov_js2', 'جافاسكربت تانية — الكورس كامل'],
      ['gov_py', 'بايثون — حكومي'],
      ['gov_fin', 'ثقافة مالية — حكومي'],
      ['gov_all', '⚡ الكل: ثقافة + بايثون + جافاسكربت'],
    ],
    lang: [
      ['lang_js1', 'جافاسكربت أولى لغات — 42 فصل'],
      ['lang_js2', 'جافاسكربت تانية لغات — الكورس كامل'],
      ['lang_py', 'بايثون — لغات'],
      ['lang_fin', 'ثقافة مالية — لغات'],
      ['lang_all', '⚡ الكل: ثقافة + بايثون + جافاسكربت'],
    ],
  };

  const state = { csrf: '', account: null, track: 'gov', runs: [], selectedRun: '', refreshing: false, starting: false };
  const admin = {
    tab: 'orders', filter: 'all', orders: [], lastLoad: 0, loading: false, freeSolving: null,
    accounts: [], orderQuery: '', orderPage: 1, orderPageSize: 10,
    accountQuery: '', accountPage: 1, accountPageSize: 10, finishedAccounts: 0,
    smsQuery: '', smsChannel: '',
  };
  let adminWired = false;

  /* every call: session cookie + CSRF + same-origin browser header */
  async function api(action, payload) {
    const response = await fetchWithTimeout(`${API_BASE}/api/vip0101/${action}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...BROWSER_HEADERS,
        ...(state.csrf ? { 'X-CSRF-Token': state.csrf } : {}),
      },
      body: JSON.stringify(payload || {}),
      cache: 'no-store',
    });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { ok: false, error: 'رد غير صالح من السيرفر' }; }
    return { status: response.status, data };
  }

  async function restoreSession() {
    try {
      const response = await fetchWithTimeout(`${API_BASE}/api/vip0101/session`, {
        credentials: 'same-origin',
        headers: BROWSER_HEADERS,
        cache: 'no-store',
      });
      const text = await response.text();
      const data = text ? JSON.parse(text) : {};
      if (!response.ok || !data.ok) return clearSession();
      state.csrf = data.csrf;
      showWorkspace(data.account);
      await refresh();
    } catch {
      clearSession('تعذر استعادة الجلسة. ادخل مرة أخرى.');
    }
  }

  function message(element, text = '', isError = false) {
    if (!element) return;
    element.textContent = text;
    element.classList.toggle('vip-error', isError);
  }

  function friendlyError(error) {
    const text = String(error || 'حصل خطأ، حاول تاني.');
    if (text.includes('running limit reached')) {
      const match = text.match(/\((\d+)/);
      return `وصلت للحد المسموح: ${match ? match[1] : ''} حلول في نفس الوقت. استنى واحدة تخلص.`;
    }
    if (text.includes('already running')) return 'الحساب والكورس دول عندهم حل شغال بالفعل.';
    if (text.includes('wrong password')) return 'كلمة سر حساب VIP غير صحيحة.';
    if (text.includes('already in use')) return 'كلمة السر دي مستخدمة في حساب VIP تاني.';
    if (text.includes('max_running')) return 'أقصى تشغيل لازم يكون رقم من 1 إلى 60.';
    if (text.includes('running jobs before deleting')) return 'مينفعش تمسح الحساب وهو عنده حلول شغالة.';
    if (!/[؀-ۿ]/.test(text)) return 'حصل خطأ أثناء الاتصال بالسيرفر. حاول مرة أخرى.';
    return text;
  }

  function updateFreeToggle(open) {
    admin.freeSolving = open;
    const btn = $('#vip-free-toggle');
    btn.textContent = open ? 'الحل المجاني: مفتوح ✓' : 'الحل المجاني: مغلق ⛔';
    btn.classList.toggle('button-danger', !open);
  }

  /* ---------- formatting helpers ---------- */
  function adminTime(ts) {
    if (!ts) return '—';
    const d = new Date(ts * 1000);
    return d.toLocaleDateString('ar-EG', { day: '2-digit', month: '2-digit' }) + ' ' +
      d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
  }
  function adminAge(ts) {
    if (!ts) return '';
    return ' (' + Math.max(0, Math.round((Date.now() / 1000 - ts) / 60)) + ' د)';
  }
  function adminCopy(text, button) {
    copyText(text, () => {
      const old = button.textContent;
      button.textContent = 'اتنسخ ✓';
      setTimeout(() => { button.textContent = old; }, 1300);
    });
  }
  function cell(parent, text, cls) {
    const td = document.createElement('td');
    if (cls) td.className = cls;
    td.textContent = text;
    parent.appendChild(td);
    return td;
  }
  function pageSlice(list, page, size) {
    const pages = Math.max(1, Math.ceil(list.length / size));
    const current = Math.min(Math.max(1, page), pages);
    return { rows: list.slice((current - 1) * size, current * size), page: current, pages };
  }
  function renderPager(box, total, page, pages, onPage) {
    if (!box) return;
    box.replaceChildren();
    if (!total) return;
    const label = document.createElement('span');
    label.textContent = pages > 1 ? `صفحة ${page} من ${pages} · ${total} عنصر` : `${total} عنصر`;
    const actions = document.createElement('div');
    actions.className = 'vip-pager-actions';
    const prev = document.createElement('button');
    prev.type = 'button';
    prev.className = 'vip-small-button';
    prev.textContent = '‹ السابق';
    prev.disabled = page <= 1;
    prev.addEventListener('click', () => onPage(page - 1));
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'vip-small-button';
    next.textContent = 'التالي ›';
    next.disabled = page >= pages;
    next.addEventListener('click', () => onPage(page + 1));
    actions.append(prev, next);
    box.append(label, actions);
  }
  const orderMatchesQuery = (order, query) => !query || [
    order.code || '', order.phone || '', order.label || '', order.plan || '', String(order.price ?? ''),
  ].join(' ').toLowerCase().includes(query);
  const accountMatchesQuery = (account, query) => !query
    || `${account.name || ''} ${account.id || ''}`.toLowerCase().includes(query);

  /* ---------- admin data ---------- */
  async function loadAdminTab(force = false) {
    if (!state.account || !state.account.admin || admin.loading) return;
    if (admin.tab === 'accounts') return; // fed by the regular status() refresh
    if (!force && Date.now() - admin.lastLoad < 9000) return;
    admin.loading = true;
    admin.lastLoad = Date.now();
    try {
      const body = { tab: admin.tab };
      if (admin.tab === 'sms') { body.number = admin.smsQuery; body.channel = admin.smsChannel; }
      const { status, data } = await api('admin-data', body);
      if (status === 401) { clearSession('انتهت الجلسة. ادخل تاني.'); return; }
      if (!data.ok) throw new Error(data.error || 'تعذر تحميل القسم.');
      const freeState = typeof data.free_solving === 'boolean'
        ? data.free_solving
        : (data.stats && typeof data.stats.free_solving === 'boolean' ? data.stats.free_solving : null);
      if (freeState !== null) updateFreeToggle(freeState);
      if (admin.tab === 'orders') { renderOverviewChips(data.stats || data); renderOrders(data.orders || []); }
      else if (admin.tab === 'sms') {
        // live typing raced ahead: this response is for an old query, drop it
        if (body.number !== admin.smsQuery || body.channel !== admin.smsChannel) return;
        renderAdminSms(data);
      } else if (admin.tab === 'runs') renderAdminRuns(data);
    } catch (error) {
      message(accountMessage, friendlyError(error.message || 'مشكلة اتصال بالسيرفر.'), true);
    } finally {
      admin.loading = false;
    }
  }

  async function adminAct(payload, doneMsg) {
    const { status, data } = await api('admin-act', payload);
    if (status === 401) { clearSession('انتهت الجلسة. ادخل تاني.'); return; }
    if (!data.ok) { message(accountMessage, friendlyError(data.error || 'حصل خطأ.'), true); return; }
    if (doneMsg) { message(accountMessage, doneMsg); toast(doneMsg, 'ok'); }
    admin.lastLoad = 0;
    void loadAdminTab(true);
  }

  function renderOverviewChips(data) {
    const box = $('#vip-overview-chips');
    box.replaceChildren();
    const running = (data.runs?.quick_running || 0) + (data.runs?.vip_running || 0) + (data.runs?.free_running || 0);
    const cap = (data.runs?.quick_capacity || 0) + (data.runs?.vip_capacity || 0);
    const chips = [
      ['الحل المجاني', data.free_solving === false ? 'مغلق' : 'مفتوح'],
      ['طلبات معلّقة', data.orders?.pending ?? '—'],
      ['طلبات متأكدة', data.orders?.approved ?? '—'],
      ['دخل متأكد', Math.round(data.revenue || 0) + ' ج'],
      ['حسابات VIP', data.vips?.total ?? '—'],
      ['حلول جارية', running + ' / ' + cap],
      ['طابور مجاني', data.queue?.free_solver_queue ?? 0],
      ['SMS غير مطابقة', data.sms?.unmatched ?? 0],
      ['محفظة الدفع', data.wallet || '—'],
    ];
    for (const [label, value] of chips) {
      const chip = document.createElement('div');
      chip.className = 'vip-chip';
      const small = document.createElement('span');
      small.textContent = label;
      const strong = document.createElement('b');
      strong.textContent = value;
      chip.append(small, strong);
      box.appendChild(chip);
    }
  }

  function orderChannel(order) {
    if (order.manual) return { text: 'يدوي ✍️', cls: '' };
    const notify = String(order.payment_id || '').startsWith('notif:');
    const created = Number(order.created || 0);
    const approved = Number(order.approved_at || 0);
    const late = created > 0 && approved > 0 && approved - created > 45 * 60;
    const text = (notify ? 'إشعار أنا فودافون 📱' : 'SMS 💬') + (late ? ' · متأخر ⏱' : '');
    return { text, cls: (notify ? ' is-notify' : '') + (late ? ' is-late' : '') };
  }

  function renderOrders(orders) {
    if (Array.isArray(orders)) admin.orders = orders;
    const body = $('#vip-orders-body');
    body.replaceChildren();
    const query = admin.orderQuery.trim().toLowerCase();
    const rows = admin.orders.filter(
      (o) => (admin.filter === 'all' || o.status === admin.filter) && orderMatchesQuery(o, query),
    );
    const slice = pageSlice(rows, admin.orderPage, admin.orderPageSize);
    admin.orderPage = slice.page;
    $('#vip-orders-empty').style.display = slice.rows.length ? 'none' : 'block';
    for (const order of slice.rows) {
      const tr = document.createElement('tr');
      const codeCell = document.createElement('td');
      const code = document.createElement('code');
      code.textContent = order.code || '—';
      codeCell.appendChild(code);
      tr.appendChild(codeCell);
      cell(tr, order.label || order.plan || '—');
      cell(tr, (order.price || 0) + ' ج');
      cell(tr, order.phone || '—', 'vip-mono');
      const statusCell = document.createElement('td');
      const badge = document.createElement('span');
      badge.className = 'vip-status ' + (order.status === 'approved' ? 'vip-done' : order.status === 'pending' ? 'vip-wait' : 'vip-failed');
      badge.textContent = order.status === 'approved' ? 'متأكد ✓' : order.status === 'pending' ? 'معلّق' : (order.void_reason ? 'ملغي' : 'منتهي');
      statusCell.appendChild(badge);
      if (order.status === 'approved') {
        const ch = orderChannel(order);
        const chLabel = document.createElement('small');
        chLabel.className = 'vip-channel' + ch.cls;
        chLabel.textContent = ch.text;
        statusCell.appendChild(chLabel);
      }
      tr.appendChild(statusCell);
      cell(tr, adminTime(order.created) + adminAge(order.created), 'vip-time');
      cell(tr, String(order.runs || 0));
      const actCell = document.createElement('td');
      const acts = document.createElement('div');
      acts.className = 'vip-act-row';
      if (order.status === 'pending') {
        const approve = document.createElement('button');
        approve.type = 'button';
        approve.className = 'vip-small-button';
        approve.textContent = 'تأكيد ✓';
        approve.addEventListener('click', () => adminAct({ do: 'order/approve', code: order.code }, `اتأكد الطلب ${order.code} ✓`));
        acts.appendChild(approve);
      }
      if (order.status === 'pending' || order.status === 'approved') {
        const voidBtn = document.createElement('button');
        voidBtn.type = 'button';
        voidBtn.className = 'vip-small-button vip-danger';
        voidBtn.textContent = 'إلغاء';
        voidBtn.addEventListener('click', () => adminAct({ do: 'order/void', code: order.code, reason: 'admin' }, `اتلغى الطلب ${order.code}`));
        acts.appendChild(voidBtn);
      }
      if (order.vip_password) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'vip-small-button';
        copyBtn.textContent = 'كلمة السر 📋';
        copyBtn.addEventListener('click', () => adminCopy(order.vip_password, copyBtn));
        acts.appendChild(copyBtn);
      }
      actCell.appendChild(acts);
      tr.appendChild(actCell);
      body.appendChild(tr);
    }
    renderPager($('#vip-orders-pager'), rows.length, slice.page, slice.pages, (page) => {
      admin.orderPage = page;
      renderOrders();
    });
  }

  /* ---------- transfer ledger ---------- */
  function smsLogDate(ts) {
    const d = new Date((Number(ts) || 0) * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return `تاريخ العملية : ${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} -- الساعة : ${d.getHours()}:${p(d.getMinutes())}`;
  }
  function smsReasonText(entry) {
    if (entry.matched) return `✓ فعّل الطلب ${entry.matched}`;
    const map = {
      'no sender/amount': 'مفيش رقم/مبلغ في الرسالة',
      'no matching pending order': 'مفيش طلب مستني التحويل ده',
      'payment already used': 'التحويل ده اتعمل بيه طلب قبل كده',
      duplicate: 'تكرار — نفس التحويل اتبعت قبل كده',
      orphan: 'وصلت قبل طلبها — محفوظة لو الطلب جه بعدها',
      reported: 'وصلت من غير نتيجة معروفة',
      ok: '✓',
    };
    return map[entry.reason] || entry.reason || 'من غير طلب مطابق';
  }

  function renderAdminSms(data) {
    const logBox = $('#vip-sms-log');
    const logEmpty = $('#vip-sms-log-empty');
    const logCount = $('#vip-sms-count');
    const rows = Array.isArray(data.log) ? data.log : [];
    logBox.replaceChildren();
    logEmpty.style.display = rows.length ? 'none' : 'block';
    logEmpty.textContent = admin.smsQuery || admin.smsChannel
      ? 'مفيش عمليات للفلتر ده — جرب رقم تاني أو امسح الفلتر.'
      : 'مفيش عمليات مسجلة لسه.';
    const parts = [`إجمالي المسجل: ${data.total ?? rows.length}`, `المعروض: ${rows.length}`];
    if (admin.smsQuery) parts.push(`بحث: ${admin.smsQuery}`);
    if (admin.smsChannel) parts.push(admin.smsChannel === 'sms' ? 'قناة: SMS' : 'قناة: إشعارات');
    logCount.textContent = parts.join(' · ');
    for (const entry of rows) {
      const card = document.createElement('div');
      card.className = 'vip-sms-card ' + (
        entry.matched ? 'vip-sms-ok'
          : (entry.reason === 'duplicate' || entry.reason === 'payment already used') ? 'vip-sms-dup'
            : 'vip-sms-miss'
      );
      const line = document.createElement('div');
      line.className = 'vip-sms-line';
      const amounts = (entry.amounts || []).join(' / ') || '—';
      const who = entry.channel === 'notify' ? 'NOTIFICATION' : 'SMS';
      line.textContent = `${smsLogDate(entry.time)} / المبلغ : ${amounts} / الرقم : ${entry.sender || '—'} / ${who}: ${entry.body || ''}`;
      card.appendChild(line);
      const meta = document.createElement('div');
      meta.className = 'vip-sms-meta';
      meta.textContent = `${who === 'NOTIFICATION' ? 'إشعار أنا فودافون 📱' : 'SMS 💬'} · ${smsReasonText(entry)}`;
      card.appendChild(meta);
      logBox.appendChild(card);
    }

    const hits = Array.isArray(data.hits) ? data.hits : [];
    const body = $('#vip-sms-hits');
    body.replaceChildren();
    $('#vip-sms-hits-empty').style.display = hits.length ? 'none' : 'block';
    for (const hit of hits.slice().reverse()) {
      const tr = document.createElement('tr');
      cell(tr, adminTime(hit.time), 'vip-time');
      cell(tr, (hit.ua || '—').slice(0, 24), 'vip-mono');
      const ok = document.createElement('span');
      ok.className = 'vip-status ' + (hit.token_ok ? 'vip-done' : 'vip-failed');
      ok.textContent = hit.token_ok ? 'صح' : 'غلط';
      const okCell = document.createElement('td');
      okCell.appendChild(ok);
      tr.appendChild(okCell);
      const textCell = document.createElement('td');
      const pre = document.createElement('div');
      pre.className = 'vip-pre';
      pre.textContent = hit.body || '(فاضي)';
      textCell.appendChild(pre);
      tr.appendChild(textCell);
      body.appendChild(tr);
    }

    const reasons = {
      'no sender/amount': 'مفيش رقم/مبلغ في الرسالة',
      'no matching pending order': 'مفيش طلب مستني التحويل ده',
      'payment already used': 'التحويل ده اتعمل بيه طلب قبل كده',
    };
    const unmatched = Array.isArray(data.unmatched) ? data.unmatched : [];
    const ubody = $('#vip-sms-unmatched');
    ubody.replaceChildren();
    $('#vip-sms-unmatched-empty').style.display = unmatched.length ? 'none' : 'block';
    for (const miss of unmatched.slice().reverse()) {
      const tr = document.createElement('tr');
      cell(tr, adminTime(miss.time), 'vip-time');
      cell(tr, miss.sender || (miss.raw && miss.raw.sender) || '—', 'vip-mono');
      const amounts = miss.amounts || (miss.raw && miss.raw.amounts) || [];
      cell(tr, amounts.join(' / ') || '—', 'vip-mono');
      let reason = reasons[miss.reason] || miss.reason || '—';
      if (miss.code) reason += ' (' + miss.code + ')';
      cell(tr, reason);
      ubody.appendChild(tr);
    }
  }

  function renderAdminRuns(data) {
    const quick = Array.isArray(data.quick) ? data.quick : [];
    const qbody = $('#vip-admin-quick-runs');
    qbody.replaceChildren();
    $('#vip-admin-quick-empty').style.display = quick.length ? 'none' : 'block';
    for (const run of quick) {
      const tr = document.createElement('tr');
      const codeCell = document.createElement('td');
      const code = document.createElement('code');
      code.textContent = run.code;
      codeCell.appendChild(code);
      tr.appendChild(codeCell);
      cell(tr, run.course || '—');
      cell(tr, run.student || '—', 'vip-mono');
      const statusCell = document.createElement('td');
      const badge = document.createElement('span');
      badge.className = 'vip-status ' + (run.running ? 'vip-running' : 'vip-done');
      badge.textContent = run.running ? 'جاري' : 'خرج: ' + (run.exit == null ? '—' : run.exit);
      statusCell.appendChild(badge);
      tr.appendChild(statusCell);
      cell(tr, adminTime(run.started), 'vip-time');
      const actCell = document.createElement('td');
      if (run.running) {
        const stop = document.createElement('button');
        stop.type = 'button';
        stop.className = 'vip-small-button vip-danger';
        stop.textContent = '⏹ إيقاف';
        stop.addEventListener('click', () => adminAct({ do: 'run/stop', kind: 'quick', id: run.code }, `اتوقف حل ${run.code}`));
        actCell.appendChild(stop);
      }
      tr.appendChild(actCell);
      qbody.appendChild(tr);
    }
    const vip = Array.isArray(data.vip) ? data.vip : [];
    const vbody = $('#vip-admin-vip-runs');
    vbody.replaceChildren();
    $('#vip-admin-vip-empty').style.display = vip.length ? 'none' : 'block';
    for (const run of vip) {
      const tr = document.createElement('tr');
      cell(tr, run.owner || '—');
      cell(tr, run.student || '—', 'vip-mono');
      cell(tr, run.display || run.course || '—');
      const statusCell = document.createElement('td');
      const badge = document.createElement('span');
      badge.className = 'vip-status ' + (run.running ? 'vip-running' : 'vip-done');
      badge.textContent = run.running ? 'جاري' : 'خرج: ' + (run.exit == null ? '—' : run.exit);
      statusCell.appendChild(badge);
      tr.appendChild(statusCell);
      cell(tr, adminTime(run.started), 'vip-time');
      const actCell = document.createElement('td');
      if (run.running) {
        const stop = document.createElement('button');
        stop.type = 'button';
        stop.className = 'vip-small-button vip-danger';
        stop.textContent = '⏹ إيقاف';
        stop.addEventListener('click', () => adminAct({ do: 'run/stop', kind: 'vip', id: run.run_id }, 'اتوقف الحل'));
        actCell.appendChild(stop);
      }
      tr.appendChild(actCell);
      vbody.appendChild(tr);
    }
  }

  function initAdminSections() {
    if (adminWired) return;
    adminWired = true;
    document.querySelectorAll('#vip-admin-tabs [data-vip-admin-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#vip-admin-tabs [data-vip-admin-tab]').forEach((b) => b.classList.remove('vip-on'));
        btn.classList.add('vip-on');
        admin.tab = btn.dataset.vipAdminTab;
        document.querySelectorAll('[data-vip-admin-pane]').forEach((pane) => {
          pane.classList.toggle('vip-on', pane.dataset.vipAdminPane === admin.tab);
        });
        admin.lastLoad = 0;
        void loadAdminTab(true);
      });
    });
    document.querySelectorAll('#vip-order-filter [data-vip-order-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#vip-order-filter [data-vip-order-filter]').forEach((b) => b.classList.remove('vip-on'));
        btn.classList.add('vip-on');
        admin.filter = btn.dataset.vipOrderFilter;
        renderOrders();
      });
    });
    $('#vip-free-toggle').addEventListener('click', async () => {
      if (typeof admin.freeSolving !== 'boolean') return;
      if (admin.freeSolving && !confirm('قفل الحل المجاني لكل الطلاب الآن؟ هيشوفوا إشعار التيليجرام بدل الفورم.')) return;
      const target = $('#vip-free-toggle');
      target.disabled = true;
      try {
        const { status, data } = await api('admin-act', { do: 'free/toggle', enabled: !admin.freeSolving });
        if (status === 401) { clearSession('انتهت الجلسة. ادخل تاني.'); return; }
        if (!data.ok) { message(accountMessage, friendlyError(data.error || 'حصل خطأ.'), true); return; }
        updateFreeToggle(data.free_solving);
        message(accountMessage, data.free_solving
          ? 'اتفتح الحل المجاني ✓ — الطلاب يقدروا يحلوا تاني.'
          : 'اتقفل الحل المجاني — الطلاب هيشوفوا إشعار التيليجرام.');
      } finally {
        target.disabled = false;
      }
    });
    document.querySelectorAll('[data-vip-instant]').forEach((btn) => {
      btn.addEventListener('click', () => void createInstantVip(btn));
    });
    $('#vip-order-search').addEventListener('input', (event) => {
      admin.orderQuery = event.target.value;
      admin.orderPage = 1;
      renderOrders();
    });
    $('#vip-order-page-size').addEventListener('change', (event) => {
      admin.orderPageSize = Number(event.target.value) || 10;
      admin.orderPage = 1;
      renderOrders();
    });
    $('#vip-account-search').addEventListener('input', (event) => {
      admin.accountQuery = event.target.value;
      admin.accountPage = 1;
      renderAccounts();
    });
    $('#vip-account-page-size').addEventListener('change', (event) => {
      admin.accountPageSize = Number(event.target.value) || 10;
      admin.accountPage = 1;
      renderAccounts();
    });
    let smsDebounce = null;
    const smsSearch = $('#vip-sms-search');
    const runSearch = () => {
      admin.smsQuery = smsSearch.value.trim();
      admin.lastLoad = 0;
      void loadAdminTab(true);
    };
    smsSearch.addEventListener('input', () => {
      clearTimeout(smsDebounce);
      smsDebounce = setTimeout(runSearch, 300);
    });
    smsSearch.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { clearTimeout(smsDebounce); runSearch(); }
    });
    $('#vip-sms-channel').addEventListener('change', (event) => {
      admin.smsChannel = event.target.value;
      admin.lastLoad = 0;
      void loadAdminTab(true);
    });
  }

  /* ---------- session / workspace ---------- */
  function showWorkspace(account) {
    state.account = account;
    gate.classList.add('vip-hidden');
    dashboard.classList.remove('vip-hidden');
    $('#vip-account-chip').textContent = account.name;
    $('#vip-instant-panel').classList.toggle('vip-hidden', !account.admin);
    $('#vip-admin-panel').classList.toggle('vip-hidden', !account.admin);
    $('#vip-bulk-panel').classList.toggle('vip-hidden', !account.admin);
    $('#vip-role-label').textContent = account.admin ? 'MAIN ADMIN · FULL ACCESS' : 'VIP WORKSPACE · PRIVATE ACCESS';
    $('#vip-runs-title').textContent = account.admin ? 'كل العمليات الحالية' : 'عملياتك الحالية';
    $('#vip-runs-subtitle').textContent = account.admin
      ? 'كل حسابات VIP والعمليات — بدون عرض أو تخزين كلمات سر الطلاب.'
      : 'آخر العمليات والنشاط الخاص بحسابك فقط.';
    $('#vip-limit-note').textContent = account.admin
      ? 'إدارة كاملة لكل الحسابات والحلول، مع إمكانية إنشاء حسابات VIP مستقلة.'
      : `الحد الحالي: ${account.max_running} حلول في نفس الوقت · التشغيل فوري وبدون طابور.`;
    if (account.admin) {
      initAdminSections();
      void loadAdminTab(true);
    }
  }

  function clearSession(error = '') {
    state.csrf = '';
    state.account = null;
    state.runs = [];
    state.selectedRun = '';
    runsSignature = '';
    admin.lastLoad = 0;
    dashboard.classList.add('vip-hidden');
    gate.classList.remove('vip-hidden');
    $('#vip-login-key').value = '';
    message($('#vip-login-error'), error, Boolean(error));
  }

  function renderCourses() {
    const select = $('#vip-course');
    select.replaceChildren();
    for (const [value, label] of courses[state.track]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
  }

  /* ---------- runs ---------- */
  const runSucceeded = (run) => (run.result ? run.result === 'success' : run.exit === 0);
  function statusOf(run) {
    if (run.running) return { className: 'vip-running', label: '● شغال الآن' };
    if (runSucceeded(run)) return { className: 'vip-done', label: 'مكتمل ✓' };
    return { className: 'vip-failed', label: 'فشل' };
  }

  function updateLog() {
    const run = state.runs.find((item) => item.id === state.selectedRun);
    const log = $('#vip-log');
    if (!run) {
      $('#vip-log-title').textContent = 'النشاط المباشر';
      log.textContent = state.runs.length ? 'اختار عملية من القائمة لعرض النشاط…' : 'ابدأ عملية أو اختار واحدة من القائمة عشان تشوف النشاط هنا…';
      return;
    }
    $('#vip-log-title').textContent = `${run.username} · ${run.display}`;
    const stickToBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 55;
    log.textContent = (run.logs || []).join('\n') || 'العملية بدأت… لسه مفيش نشاط جديد.';
    if (stickToBottom) log.scrollTop = log.scrollHeight;
  }

  const RUNS_DISPLAY_CAP = 50; // admin accounts can hold thousands of runs
  let runsSignature = '';

  function renderRuns() {
    // The status poll fires every 3s; rebuilding thousands of cards each time
    // used to freeze the admin browser. Skip identical snapshots entirely and
    // render only the newest RUNS_DISPLAY_CAP cards (the log still reads the
    // full list, so selecting an older run keeps working).
    const signature = JSON.stringify([
      state.runs.map((run) => [run.id, run.running, run.exit, run.result, (run.logs || []).length]),
      state.selectedRun, state.account?.admin,
    ]);
    if (signature === runsSignature) return;
    runsSignature = signature;
    const box = $('#vip-runs');
    box.replaceChildren();
    $('#vip-stat-running').textContent = state.runs.filter((run) => run.running).length;
    $('#vip-stat-finished').textContent = state.runs.filter((run) => !run.running && runSucceeded(run)).length;
    $('#vip-stat-total').textContent = state.runs.length;
    if (!state.runs.length) {
      const empty = document.createElement('div');
      empty.className = 'vip-empty';
      empty.textContent = 'لسه مفيش عمليات. ابدأ أول حل من الأعلى.';
      box.appendChild(empty);
      updateLog();
      return;
    }
    if (!state.runs.some((run) => run.id === state.selectedRun)) state.selectedRun = state.runs[0].id;
    const display = state.runs.slice(0, RUNS_DISPLAY_CAP);
    if (state.runs.length > display.length) {
      const note = document.createElement('div');
      note.className = 'vip-empty';
      note.textContent = `أحدث ${display.length} عملية من ${state.runs.length} — كل العمليات محفوظة على السيرفر.`;
      box.appendChild(note);
    }
    for (const run of display) {
      const status = statusOf(run);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'vip-run' + (run.id === state.selectedRun ? ' vip-selected' : '');
      card.setAttribute('aria-pressed', String(run.id === state.selectedRun));
      if (!run.running && !runSucceeded(run) && run.reason) card.title = run.reason;

      const top = document.createElement('div');
      top.className = 'vip-run-top';
      const user = document.createElement('span');
      user.className = 'vip-run-user';
      user.textContent = run.username;
      const badge = document.createElement('span');
      badge.className = `vip-status ${status.className}`;
      badge.textContent = status.label;
      top.append(user, badge);

      const course = document.createElement('div');
      course.className = 'vip-run-course';
      course.textContent = run.display;
      const meta = document.createElement('div');
      meta.className = 'vip-run-meta';
      const owner = document.createElement('span');
      owner.textContent = state.account?.admin ? `VIP: ${run.owner_name}` : `#${run.id.slice(0, 8)}`;
      const time = document.createElement('time');
      time.textContent = new Date(run.started * 1000).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
      meta.append(owner, time);
      card.append(top, course, meta);
      card.addEventListener('click', () => {
        state.selectedRun = run.id;
        renderRuns();
      });
      box.appendChild(card);
    }
    updateLog();
  }

  function updatePruneButton() {
    const button = $('#vip-prune-accounts');
    const count = admin.finishedAccounts || 0;
    button.textContent = count ? `🧹 حذف المنتهية (${count})` : '🧹 حذف المنتهية';
    button.disabled = !count;
    button.classList.toggle('button-danger', count > 0);
  }

  function renderAccounts(accounts) {
    if (Array.isArray(accounts)) admin.accounts = accounts;
    updatePruneButton();
    const box = $('#vip-accounts');
    box.replaceChildren();
    const pagerBox = $('#vip-accounts-pager');
    if (pagerBox) pagerBox.replaceChildren();
    if (!admin.accounts.length) {
      const empty = document.createElement('div');
      empty.className = 'vip-empty';
      empty.textContent = 'لسه مفيش حسابات VIP. أنشئ أول حساب من الأعلى.';
      box.appendChild(empty);
      return;
    }
    const query = admin.accountQuery.trim().toLowerCase();
    const rows = admin.accounts.filter((account) => accountMatchesQuery(account, query));
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'vip-empty';
      empty.textContent = 'مفيش حسابات مطابقة للبحث.';
      box.appendChild(empty);
      return;
    }
    const slice = pageSlice(rows, admin.accountPage, admin.accountPageSize);
    admin.accountPage = slice.page;
    for (const account of slice.rows) {
      const row = document.createElement('div');
      row.className = 'vip-account-row';
      const avatar = document.createElement('div');
      avatar.className = 'vip-account-avatar';
      avatar.textContent = account.name.trim().charAt(0) || 'V';
      const info = document.createElement('div');
      info.className = 'vip-account-info';
      const name = document.createElement('strong');
      name.textContent = account.name;
      const detail = document.createElement('small');
      detail.textContent = `${account.running_count || 0} شغال · متزامن ${account.max_running} · طلاب ${account.used_accounts || 0}/${account.max_accounts || '∞'}`;
      info.append(name, detail);

      const actions = document.createElement('div');
      actions.className = 'vip-account-actions';
      const limit = document.createElement('input');
      limit.className = 'vip-input vip-limit-input';
      limit.type = 'number';
      limit.min = '1';
      limit.max = '60';
      limit.value = account.max_running;
      limit.title = 'أقصى عدد حلول في نفس الوقت';
      limit.setAttribute('aria-label', `أقصى تشغيل للحساب ${account.name}`);
      const maxAccounts = document.createElement('input');
      maxAccounts.className = 'vip-input vip-limit-input';
      maxAccounts.type = 'number';
      maxAccounts.min = '0';
      maxAccounts.max = '100000';
      maxAccounts.value = account.max_accounts || 0;
      maxAccounts.title = 'أقصى عدد طلاب ناجحين — 0 يعني غير محدود';
      maxAccounts.setAttribute('aria-label', `أقصى عدد طلاب للحساب ${account.name}`);
      const save = document.createElement('button');
      save.className = 'vip-small-button';
      save.type = 'button';
      save.textContent = 'حفظ الحد';
      save.addEventListener('click', async () => {
        save.disabled = true;
        try {
          const { status, data } = await api('accounts/limit', { account_id: account.id, max_running: Number(limit.value), max_accounts: Number(maxAccounts.value) });
          if (status === 401) return clearSession('انتهت الجلسة. ادخل تاني.');
          if (!data.ok) throw new Error(data.error);
          message(accountMessage, `تم ضبط «${account.name}»: ${data.account.max_running} متزامن · ${data.account.max_accounts || 'غير محدود'} طلاب.`);
          await refresh();
        } catch (error) {
          message(accountMessage, friendlyError(error.message), true);
        } finally {
          save.disabled = false;
        }
      });
      const remove = document.createElement('button');
      remove.className = 'vip-small-button vip-danger';
      remove.type = 'button';
      remove.textContent = 'حذف';
      remove.addEventListener('click', async () => {
        if (!window.confirm(`حذف حساب «${account.name}»؟`)) return;
        remove.disabled = true;
        try {
          const { status, data } = await api('accounts/delete', { account_id: account.id });
          if (status === 401) return clearSession('انتهت الجلسة. ادخل تاني.');
          if (!data.ok) throw new Error(data.error);
          message(accountMessage, `تم حذف حساب «${account.name}».`);
          await refresh();
        } catch (error) {
          message(accountMessage, friendlyError(error.message), true);
        } finally {
          remove.disabled = false;
        }
      });
      actions.append(limit, maxAccounts, save, remove);
      row.append(avatar, info, actions);
      box.appendChild(row);
    }
    renderPager(pagerBox, rows.length, slice.page, slice.pages, (page) => {
      admin.accountPage = page;
      renderAccounts();
    });
  }

  /* ---------- instant VIP (one click = link + password for the client) ---------- */
  function instantRandomValues(length) {
    if (window.crypto && window.crypto.getRandomValues) {
      return Array.from(window.crypto.getRandomValues(new Uint32Array(length)));
    }
    return Array.from({ length }, () => Math.floor(Math.random() * 0xffffffff));
  }
  function instantPassword(length = 12) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    return instantRandomValues(length).map((value) => alphabet[value % alphabet.length]).join('');
  }
  function instantName(solves) {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return `instant ${solves} · ${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  }
  const vipLoginLink = () => `${location.origin}/vip0101`;

  function showInstantVip(account, password) {
    const box = $('#vip-instant-result');
    box.replaceChildren();
    const link = vipLoginLink();
    const rows = [
      ['الاسم', account.name || 'VIP'],
      ['الرابط', link],
      ['كلمة السر', password],
    ];
    for (const [label, value] of rows) {
      const line = document.createElement('div');
      line.className = 'vip-copy-line';
      const name = document.createElement('span');
      name.textContent = label;
      const code = document.createElement('code');
      code.textContent = value;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'vip-small-button';
      copy.textContent = 'نسخ 📋';
      copy.addEventListener('click', () => adminCopy(value, copy));
      line.append(name, code, copy);
      box.appendChild(line);
    }
    const actions = document.createElement('div');
    actions.className = 'vip-instant-actions';
    const copyAll = document.createElement('button');
    copyAll.type = 'button';
    copyAll.className = 'vip-primary full-width';
    copyAll.textContent = 'نسخ الرابط + كلمة السر';
    copyAll.addEventListener('click', () => adminCopy(`الرابط: ${link}\nكلمة السر: ${password}`, copyAll));
    actions.appendChild(copyAll);
    box.appendChild(actions);
    box.classList.remove('vip-hidden');
  }

  async function createInstantVip(button) {
    const target = $('#vip-instant-message');
    const solves = Number(button.dataset.vipInstant);
    if (!solves) return;
    document.querySelectorAll('[data-vip-instant]').forEach((item) => { item.disabled = true; });
    $('#vip-instant-result').classList.add('vip-hidden');
    message(target, `جارٍ إنشاء حساب يحل ${solves} طلاب…`);
    try {
      const password = instantPassword();
      const name = instantName(solves);
      const { status, data } = await api('accounts', { name, password, max_running: 2, max_accounts: solves });
      if (status === 401) return clearSession('انتهت الجلسة. ادخل تاني.');
      if (!data.ok) throw new Error(data.error || 'تعذر إنشاء الحساب.');
      showInstantVip(data.account || { name }, password);
      message(target, `اتعمل حساب ${solves} طلاب ✓`);
      await refresh();
    } catch (error) {
      message(target, friendlyError(error.message), true);
    } finally {
      document.querySelectorAll('[data-vip-instant]').forEach((item) => { item.disabled = false; });
    }
  }

  /* ---------- bulk solving (admin) ---------- */
  const bulk = { entries: [], active: false, cursor: 0, inFlight: 0 };
  const BULK_COURSE_ALIASES = [
    ['gov_js1', ['اولي', 'اولى', 'اولي جافا', 'اولى جافا', 'جافا', 'جافاسكربت', 'java', 'javascript', 'gov_js1']],
    ['lang_js1', ['اولي لغات', 'اولى لغات', 'لغات', 'javaenglish', 'javaeng', 'java english', 'java eng', 'english', 'lang_js1']],
    ['gov_all', ['تانية', 'تانيه', 'ثانية', 'all', 'gov_all']],
    ['lang_all', ['تانية لغات', 'تانيه لغات', 'ثانية لغات', 'all eng', 'all english', 'allenglish', 'lang_all']],
    ['gov_js2', ['جافا تانية', 'جافاسكربت تانية', 'gov_js2']],
    ['lang_js2', ['جافا تانية لغات', 'جافاسكربت تانية لغات', 'lang_js2']],
    ['gov_py', ['بايثون', 'python', 'gov_py']],
    ['lang_py', ['بايثون لغات', 'python english', 'lang_py']],
    ['gov_fin', ['ثقافة', 'ثقافة مالية', 'gov_fin']],
    ['lang_fin', ['ثقافة لغات', 'ثقافة مالية لغات', 'lang_fin']],
  ];
  const normalizeBulkLine = (line) => line.toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ـ/g, '').replace(/\s+/g, ' ').trim();
  function bulkCourse(line) {
    const normalized = normalizeBulkLine(line);
    for (const [course, aliases] of BULK_COURSE_ALIASES) {
      if (aliases.includes(normalized)) return course;
    }
    return null;
  }
  function cleanBulkLine(raw) {
    let line = raw.trim();
    if (/^.*,\s*\[\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\s+\d{1,2}:\d{2}(?::\d{2})?\]\s*$/.test(line)) return '';
    if (/^\[\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\s+\d{1,2}:\d{2}(?::\d{2})?\]/.test(line)) return '';
    line = line.replace(/^\s*\[[^\]]+\]\s+has sent:?\s*/i, '').trim();
    line = line.replace(/^(?:id|pass|password)\s*[:=\-]\s*/i, '').trim();
    if (!line || line === '..' || /^(?:id|pass|password)$/i.test(line)) return '';
    return line;
  }
  function parseBulkInput(text) {
    const entries = [];
    const errors = [];
    let current = null;
    let pendingPassword = '';
    let pendingCourse = '';
    for (const raw of text.split(/\r?\n/)) {
      const line = cleanBulkLine(raw);
      if (!line) continue;
      const course = bulkCourse(line);
      if (course) {
        pendingCourse = course;
        if (current) current.course = course;
        continue;
      }
      if (/[؀-ۿ]/.test(line)) continue; // Arabic comment, never a password
      if (/^\d{6,12}$/.test(line)) {
        if (current && current.password) entries.push(current);
        else if (current) errors.push(`تم تجاهل ${current.username}: كلمة السر ناقصة.`);
        current = { username: line, password: pendingPassword, course: pendingCourse || 'gov_js1', status: 'في الانتظار', runId: '' };
        pendingPassword = '';
        pendingCourse = '';
        continue;
      }
      if (current && !current.password) current.password = line;
      else pendingPassword = line;
    }
    if (current && current.password) entries.push(current);
    else if (current) errors.push(`تم تجاهل ${current.username}: كلمة السر ناقصة.`);
    const unique = [];
    const seen = new Set();
    for (const entry of entries) {
      if (!entry.password || entry.password.length > 256) {
        errors.push(`تم تجاهل ${entry.username}: كلمة السر غير صالحة.`);
        continue;
      }
      const key = `${entry.username}:${entry.course}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(entry);
    }
    return { entries: unique, errors };
  }
  function bulkCourseLabel(course) {
    for (const list of Object.values(courses)) {
      const found = list.find((item) => item[0] === course);
      if (found) return found[1];
    }
    return course;
  }
  function renderBulk() {
    const box = $('#vip-bulk-results');
    box.replaceChildren();
    for (const entry of bulk.entries) {
      const row = document.createElement('div');
      row.className = 'vip-bulk-row';
      const id = document.createElement('code');
      id.textContent = entry.username;
      const detail = document.createElement('small');
      detail.textContent = `${bulkCourseLabel(entry.course)} · ${entry.status}`;
      row.append(id, detail);
      box.appendChild(row);
    }
  }
  function pumpBulk() {
    if (!bulk.active) return;
    while (bulk.inFlight < bulk.entries.length && bulk.cursor < bulk.entries.length) {
      void startBulkEntry(bulk.entries[bulk.cursor]);
      bulk.cursor += 1;
    }
    if (bulk.cursor >= bulk.entries.length && bulk.inFlight === 0) {
      bulk.active = false;
      $('#vip-bulk-start').disabled = false;
      message($('#vip-bulk-message'), 'انتهى الحل الجماعي. راجع النتائج بالأسفل.');
    }
  }
  async function startBulkEntry(entry) {
    bulk.inFlight += 1;
    entry.status = 'جارٍ البدء…';
    renderBulk();
    try {
      const { status, data } = await api('run', { username: entry.username, password: entry.password, course: entry.course });
      if (status === 401) {
        bulk.active = false;
        clearSession('انتهت الجلسة. ادخل تاني.');
        return;
      }
      if (!data.ok) throw new Error(data.error || 'تعذر بدء الحل.');
      entry.runId = data.run_id;
      entry.status = 'شغال الآن';
    } catch (error) {
      entry.status = 'فشل: ' + friendlyError(error.message);
      bulk.inFlight = Math.max(0, bulk.inFlight - 1);
    }
    renderBulk();
    if (!entry.runId) pumpBulk();
  }
  function updateBulkFromRuns() {
    if (!bulk.entries.length) return;
    let changed = false;
    for (const entry of bulk.entries) {
      if (!entry.runId || entry.status !== 'شغال الآن') continue;
      const run = state.runs.find((item) => item.id === entry.runId);
      if (run && !run.running) {
        entry.status = runSucceeded(run) ? 'مكتمل ✓' : 'فشل';
        entry.runId = '';
        bulk.inFlight = Math.max(0, bulk.inFlight - 1);
        changed = true;
      }
    }
    if (changed) renderBulk();
    pumpBulk();
  }

  /* ---------- refresh loop ---------- */
  async function refresh() {
    if (!state.csrf || state.refreshing) return;
    state.refreshing = true;
    try {
      const { status, data } = await api('status', {});
      if (status === 401) return clearSession('انتهت الجلسة أو كلمة السر اتغيرت. ادخل تاني.');
      if (!data.ok) throw new Error(data.error || 'تعذر تحميل العمليات.');
      showWorkspace(data.account);
      state.runs = Array.isArray(data.runs) ? data.runs : [];
      renderRuns();
      updateBulkFromRuns();
      if (data.account.admin) {
        admin.finishedAccounts = Number(data.finished_accounts || 0);
        renderAccounts(Array.isArray(data.accounts) ? data.accounts : []);
      }
    } catch (error) {
      message(solveMessage, friendlyError(error.message || 'مشكلة اتصال بالسيرفر.'), true);
    } finally {
      state.refreshing = false;
    }
  }

  /* ---------- wiring ---------- */
  $('#vip-login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const key = $('#vip-login-key').value;
    if (!key) return;
    loginButton.disabled = true;
    message($('#vip-login-error'), 'جارٍ التحقق…');
    try {
      const { data } = await api('login', { key });
      if (!data.ok) throw new Error(data.error || 'wrong password');
      state.csrf = data.csrf;
      showWorkspace(data.account);
      message($('#vip-login-error'));
      $('#vip-login-key').value = '';
      await refresh();
    } catch (error) {
      message($('#vip-login-error'), friendlyError(error.message), true);
    } finally {
      loginButton.disabled = false;
    }
  });

  $('#vip-toggle-key').addEventListener('click', () => {
    const input = $('#vip-login-key');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('#vip-toggle-key').textContent = show ? 'إخفاء' : 'عرض';
  });
  $('#vip-logout').addEventListener('click', async () => {
    try { await api('logout', {}); } catch {}
    clearSession();
  });
  $('#vip-refresh').addEventListener('click', refresh);

  document.querySelectorAll('[data-vip-track]').forEach((button) => {
    button.addEventListener('click', () => {
      state.track = button.dataset.vipTrack;
      document.querySelectorAll('[data-vip-track]').forEach((item) => item.classList.toggle('vip-active', item === button));
      renderCourses();
    });
  });

  $('#vip-solve-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.starting) return;
    const username = $('#vip-student-id').value.trim();
    const password = $('#vip-student-password').value;
    const course = $('#vip-course').value;
    if (!username || !password || !course) {
      message(solveMessage, 'اكتب كود الطالب وكلمة السر واختار الكورس الأول.', true);
      return;
    }
    state.starting = true;
    startButton.disabled = true;
    message(solveMessage, 'جارٍ تشغيل الحل مباشرة…');
    try {
      const { status, data } = await api('run', { username, password, course });
      if (status === 401) return clearSession('انتهت الجلسة. ادخل تاني.');
      if (!data.ok) throw new Error(data.error || 'تعذر بدء الحل.');
      state.selectedRun = data.run_id;
      message(solveMessage, `بدأ «${data.display}» — تابع النشاط المباشر.`);
      toast('الحل بدأ ⚡', 'ok');
      await refresh();
    } catch (error) {
      message(solveMessage, friendlyError(error.message), true);
    } finally {
      state.starting = false;
      startButton.disabled = false;
    }
  });

  $('#vip-prune-accounts').addEventListener('click', async () => {
    const count = admin.finishedAccounts || 0;
    if (!count) return;
    if (!window.confirm(`حذف ${count} حساب خلصوا كل طلابهم؟ الخطوة دي مش بترجع.`)) return;
    const pruneButton = $('#vip-prune-accounts');
    pruneButton.disabled = true;
    message(accountMessage, 'بنمسح الحسابات المنتهية…');
    try {
      const { status, data } = await api('accounts/prune', {});
      if (status === 401) return clearSession('انتهت الجلسة. ادخل تاني.');
      if (!data.ok) throw new Error(data.error || 'تعذر مسح الحسابات.');
      message(accountMessage, `اتمسح ${data.removed} حساب منتهي` + (data.kept_running ? ` — ${data.kept_running} لسه عندهم حلول شغالة` : '') + '.');
      await refresh();
    } catch (error) {
      message(accountMessage, friendlyError(error.message), true);
    } finally {
      pruneButton.disabled = false;
    }
  });

  $('#vip-account-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const createButton = $('#vip-create-button');
    const name = $('#vip-new-name').value.trim();
    const password = $('#vip-new-password').value;
    const maxRunning = Number($('#vip-new-limit').value);
    const maxAccounts = Number($('#vip-new-max-accounts').value);
    createButton.disabled = true;
    message(accountMessage, 'جارٍ إنشاء الحساب…');
    try {
      const { status, data } = await api('accounts', { name, password, max_running: maxRunning, max_accounts: maxAccounts });
      if (status === 401) return clearSession('انتهت الجلسة. ادخل تاني.');
      if (!data.ok) throw new Error(data.error || 'تعذر إنشاء الحساب.');
      message(accountMessage, `تم إنشاء «${name}». كلمة السر: ${password} · متزامن: ${maxRunning} · طلاب: ${maxAccounts || 'غير محدود'}`);
      $('#vip-new-name').value = '';
      $('#vip-new-password').value = '';
      $('#vip-new-limit').value = '2';
      $('#vip-new-max-accounts').value = '0';
      await refresh();
    } catch (error) {
      message(accountMessage, friendlyError(error.message), true);
    } finally {
      createButton.disabled = false;
    }
  });

  $('#vip-bulk-start').addEventListener('click', () => {
    const parsed = parseBulkInput($('#vip-bulk-input').value);
    if (!parsed.entries.length) {
      message($('#vip-bulk-message'), parsed.errors.join(' · ') || 'اكتب ID وكلمة السر لطالب واحد على الأقل.', true);
      return;
    }
    bulk.entries = parsed.entries;
    bulk.cursor = 0;
    bulk.inFlight = 0;
    bulk.active = true;
    renderBulk();
    const skipped = parsed.errors.length ? ` · ${parsed.errors.join(' · ')}` : '';
    message($('#vip-bulk-message'), `بدأ ${bulk.entries.length} حلول معًا.${skipped}`);
    pumpBulk();
  });
  $('#vip-bulk-clear').addEventListener('click', () => {
    bulk.active = false;
    bulk.entries = [];
    bulk.cursor = 0;
    bulk.inFlight = 0;
    $('#vip-bulk-input').value = '';
    $('#vip-bulk-results').replaceChildren();
    $('#vip-bulk-start').disabled = false;
    message($('#vip-bulk-message'), 'تم المسح. العمليات التي بدأت بالفعل مستمرة.');
  });

  renderCourses();
  void restoreSession();
  window.setInterval(refresh, 3000);
}
