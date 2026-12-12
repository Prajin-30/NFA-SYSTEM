(function () {
  'use strict';

  var MEASUREMENT_ID = 'G-B188NWEDBP';
  var CONSENT_COOKIE = 'cu_nfa_ga_consent';
  var ALLOWED_UTM_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
  var ALLOWED_LOGIN_METHODS = { password: true, mfa: true, password_setup: true };

  var lastTrackedPagePath = null;
  var currentView = null;
  var initialPageViewSent = false;
  var lastLoginSentAt = 0;
  var lastClickEl = null;
  var lastClickAt = 0;

  var SAFE_TABLE_ACTION_LABELS = [
    'view', 'edit', 'delete', 'approve', 'reject', 'return', 'download', 'pdf', 'excel',
    'verify', 'preview', 'print', 'details', 'restore', 'remove', 'replace', 'upload',
    'reset', 'activate', 'deactivate', 'complete', 'record', 'submit', 'cancel', 'close',
    'save', 'add', 'resend', 'revoke', 'audit', 'export', 'preview poster', 'view poster',
    'verify entry', 'return entry', 'view details', 'complete event', 'add activity report',
    'view activity report', 'preview activity report pdf', 'log out', 'digital signature',
    'open', 'select', 'manage', 'review', 'inspect'
  ];

  function getCookie(name) {
    try {
      var escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      var m = document.cookie.match(new RegExp('(?:^|;\\s*)' + escaped + '=([^;]+)'));
      return m ? decodeURIComponent(m[1]) : null;
    } catch (_) {
      return null;
    }
  }

  function setCookie(name, value, maxAgeSeconds) {
    try {
      var attrs = [
        name + '=' + encodeURIComponent(value),
        'Path=/',
        'SameSite=Lax',
        'Max-Age=' + String(maxAgeSeconds)
      ];
      if (window.location && window.location.protocol === 'https:') {
        attrs.push('Secure');
      }
      document.cookie = attrs.join('; ');
    } catch (_) {}
  }

  function clearGaCookies() {
    try {
      var cookies = document.cookie ? document.cookie.split(';') : [];
      var hostParts = (window.location && window.location.hostname ? window.location.hostname : '').split('.');
      var domains = [''];
      if (hostParts.length >= 2) {
        for (var i = 0; i <= hostParts.length - 2; i++) {
          domains.push('.' + hostParts.slice(i).join('.'));
        }
      }
      cookies.forEach(function (pair) {
        var name = pair.split('=')[0].trim();
        if (name === '_ga' || name.indexOf('_ga_') === 0 || name === '_gid') {
          domains.forEach(function (dom) {
            var dAttr = dom ? '; domain=' + dom : '';
            document.cookie = name + '=; Path=/; Max-Age=0' + dAttr;
          });
        }
      });
    } catch (_) {}
  }

  function hasPrivacySignal() {
    return (
      navigator.globalPrivacyControl === true ||
      navigator.doNotTrack === '1' ||
      window.doNotTrack === '1'
    );
  }

  function getSavedConsent() {
    var val = getCookie(CONSENT_COOKIE);
    return val === 'granted' || val === 'denied' ? val : null;
  }

  function isAnalyticsEnabled() {
    if (hasPrivacySignal()) return false;
    if (getSavedConsent() !== 'granted') return false;
    if (window['ga-disable-' + MEASUREMENT_ID] === true) return false;
    return typeof window.gtag === 'function';
  }

  function sanitizePath(rawPath) {
    var p = String(rawPath || (window.location && window.location.pathname) || '/').trim();
    if (!p.startsWith('/')) p = '/' + p;
    p = p.split('?')[0].split('#')[0];
    // Strip UUIDs or long numeric IDs if any appear in a path
    p = p.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id');
    p = p.replace(/\/\d{3,}(\/|$)/g, '/:id$1');
    return p || '/';
  }

  function getSanitizedUtmSearch() {
    try {
      var params = new URLSearchParams(window.location.search || '');
      var kept = new URLSearchParams();
      ALLOWED_UTM_PARAMS.forEach(function (key) {
        var val = params.get(key);
        if (val && val.indexOf('@') === -1 && !/https?:\/\//i.test(val) && val.length <= 120) {
          kept.set(key, val);
        }
      });
      var qs = kept.toString();
      return qs ? '?' + qs : '';
    } catch (_) {
      return '';
    }
  }

  function getSanitizedLocation(virtualPath, includeUtm) {
    var origin = (window.location && window.location.origin) || '';
    var path = sanitizePath(virtualPath);
    var search = includeUtm ? getSanitizedUtmSearch() : '';
    return origin + path + search;
  }

  function getSanitizedReferrer() {
    try {
      if (!document.referrer) return '';
      var url = new URL(document.referrer);
      return url.origin + sanitizePath(url.pathname);
    } catch (_) {
      return '';
    }
  }

  function ensureGtagConfigured(initialPath) {
    if (!isAnalyticsEnabled() || window.__cuNfaGtagConfigured) return;
    window.__cuNfaGtagConfigured = true;
    window.gtag('js', new Date());
    window.gtag('config', MEASUREMENT_ID, {
      send_page_view: false,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
      page_location: getSanitizedLocation(initialPath || (window.location && window.location.pathname) || '/', true),
      page_referrer: getSanitizedReferrer()
    });
  }

  function trackPageView(pagePath, pageTitle) {
    var normalizedPath = sanitizePath(pagePath);
    var safeTitle = String(pageTitle || document.title || 'CU-NFA').replace(/\s+/g, ' ').trim().slice(0, 80);
    currentView = { pagePath: normalizedPath, pageTitle: safeTitle };

    if (!isAnalyticsEnabled()) {
      return false;
    }

    ensureGtagConfigured(normalizedPath);

    if (lastTrackedPagePath === normalizedPath) {
      return false;
    }
    lastTrackedPagePath = normalizedPath;

    var includeUtm = !initialPageViewSent;
    initialPageViewSent = true;

    window.gtag('event', 'page_view', {
      page_title: safeTitle,
      page_path: normalizedPath,
      page_location: getSanitizedLocation(normalizedPath, includeUtm),
      page_referrer: getSanitizedReferrer()
    });
    return true;
  }

  function trackLoginSuccess(method) {
    if (!isAnalyticsEnabled()) {
      return false;
    }

    var safeMethod = ALLOWED_LOGIN_METHODS[method] ? method : 'password';
    var now = Date.now();
    if (now - lastLoginSentAt < 2000) {
      return false;
    }
    lastLoginSentAt = now;

    ensureGtagConfigured(currentView ? currentView.pagePath : '/dashboard');
    window.gtag('event', 'login', {
      method: safeMethod
    });
    return true;
  }

  function containsSensitivePattern(text) {
    if (!text) return false;
    if (text.indexOf('@') !== -1) return true;
    if (/https?:\/\//i.test(text)) return true;
    if (/[₹$€£]/.test(text)) return true;
    if (/\d{4,}/.test(text)) return true;
    if (/\d[\d,]*\.\d{2}/.test(text)) return true;
    if (/\b(dr|prof|mr|mrs|ms)\.\s+[a-z]/i.test(text)) return true;
    if (/\.(pdf|xlsx?|csv|docx?|png|jpe?g|webp)\b/i.test(text)) return true;
    return false;
  }

  function sanitizeButtonLabel(el) {
    if (!el) return 'Action Button';

    var dataTab = el.getAttribute('data-tab');
    if (dataTab) {
      return ('Nav: ' + dataTab.replace(/[^a-zA-Z0-9_-]/g, '')).slice(0, 48);
    }

    var dataRep = el.getAttribute('data-rep');
    if (dataRep) {
      return ('Report: ' + dataRep.replace(/[^a-zA-Z0-9_-]/g, '')).slice(0, 48);
    }

    var explicitLabel = el.getAttribute('data-ga-label');
    if (explicitLabel) {
      return explicitLabel.replace(/\s+/g, ' ').trim().slice(0, 48) || 'Action Button';
    }

    var raw =
      el.getAttribute('aria-label') ||
      (el.tagName === 'INPUT' ? el.value : el.textContent) ||
      '';
    var cleaned = String(raw)
      .replace(/\(\s*\d+\s*\)/g, '')
      .replace(/[✕×]/g, 'Close')
      .replace(/\s+/g, ' ')
      .trim();

    if (!cleaned || containsSensitivePattern(cleaned)) {
      return 'Action Button';
    }

    var inDynamicRow = Boolean(
      el.closest('td, [data-sensitive], #whoamiName, .user-pill, .user-info')
    );
    if (inDynamicRow) {
      var lower = cleaned.toLowerCase();
      var isKnownSafeAction = SAFE_TABLE_ACTION_LABELS.some(function (allowed) {
        return lower === allowed || lower.indexOf(allowed) === 0;
      });
      if (!isKnownSafeAction || cleaned.length > 32) {
        return 'Table Action';
      }
    }

    return cleaned.slice(0, 48);
  }

  function sanitizeButtonId(el) {
    var id = el && el.id ? String(el.id).trim() : '';
    if (!id) return '(none)';
    if (/[0-9a-f]{8}-[0-9a-f]{4}/i.test(id) || /\d{5,}/.test(id)) return '(dynamic)';
    if (/^[a-zA-Z][a-zA-Z0-9_-]{0,48}$/.test(id)) return id;
    return '(none)';
  }

  function handleDocumentClick(event) {
    if (!event || !event.isTrusted) return;
    if (!isAnalyticsEnabled()) return;

    var target = event.target;
    if (!target || typeof target.closest !== 'function') return;

    var btn = target.closest('button, [role="button"], input[type="submit"], input[type="button"]');
    if (!btn || btn.disabled) return;
    if (btn.hasAttribute('data-ga-ignore') || btn.closest('[data-ga-ignore="true"]')) return;

    var now = Date.now();
    if (btn === lastClickEl && now - lastClickAt < 300) {
      return;
    }
    lastClickEl = btn;
    lastClickAt = now;

    var uiSection =
      lastTrackedPagePath ||
      (currentView && currentView.pagePath) ||
      sanitizePath(window.location && window.location.pathname);

    ensureGtagConfigured(uiSection);
    window.gtag('event', 'button_click', {
      button_label: sanitizeButtonLabel(btn),
      button_id: sanitizeButtonId(btn),
      ui_section: uiSection,
      page_path: uiSection
    });
  }

  function setConsent(choice) {
    var privacyBlocked = hasPrivacySignal();
    var granted = choice === 'granted' && !privacyBlocked;
    setCookie(CONSENT_COOKIE, granted ? 'granted' : 'denied', 15552000);
    window['ga-disable-' + MEASUREMENT_ID] = !granted;

    if (typeof window.gtag === 'function') {
      window.gtag('consent', 'update', {
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
        analytics_storage: granted ? 'granted' : 'denied'
      });
    }

    if (!granted) {
      clearGaCookies();
      lastTrackedPagePath = null;
      removeConsentBanner();
      updateFooterPrefLabel();
      return;
    }

    removeConsentBanner();
    updateFooterPrefLabel();

    var activeView = currentView || {
      pagePath: sanitizePath(window.location && window.location.pathname),
      pageTitle: document.title
    };
    ensureGtagConfigured(activeView.pagePath);
    trackPageView(activeView.pagePath, activeView.pageTitle);
  }

  function removeConsentBanner() {
    var existing = document.getElementById('cuAnalyticsConsentBanner');
    if (existing) existing.remove();
  }

  function updateFooterPrefLabel() {
    var btn = document.getElementById('cuAnalyticsPrefBtn');
    if (!btn) return;
    var enabled = isAnalyticsEnabled();
    btn.textContent = enabled ? 'Analytics: On' : 'Analytics: Off';
    btn.setAttribute('aria-label', 'Manage analytics privacy preferences');
  }

  function showConsentBanner() {
    if (document.getElementById('cuAnalyticsConsentBanner') || !document.body) return;

    var privacyBlocked = hasPrivacySignal();
    var banner = document.createElement('aside');
    banner.id = 'cuAnalyticsConsentBanner';
    banner.setAttribute('role', 'region');
    banner.setAttribute('aria-label', 'Analytics privacy notice');
    banner.setAttribute('data-ga-ignore', 'true');
    banner.style.cssText = [
      'position:fixed',
      'right:12px',
      'bottom:44px',
      'width:360px',
      'max-width:calc(100vw - 24px)',
      'box-sizing:border-box',
      'background:#ffffff',
      'color:#1f2937',
      'border:1px solid #cbd5e1',
      'border-left:4px solid #003d8f',
      'border-radius:8px',
      'box-shadow:0 10px 25px rgba(15,23,42,0.16)',
      'padding:12px 14px',
      'z-index:997',
      'font-size:12px',
      'line-height:1.45'
    ].join(';');

    var text = document.createElement('div');
    text.style.cssText = 'margin-bottom:10px;color:#334155;';
    text.textContent = privacyBlocked
      ? 'Your browser privacy signal (Do Not Track / Global Privacy Control) is active. Google Analytics 4 remains disabled.'
      : 'CU-NFA uses optional, privacy-safe Google Analytics 4 for usage metrics. Analytics stays off until you accept. Personal, faculty, financial, and NFA contents are never collected.';

    var actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;';

    if (privacyBlocked) {
      var closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.setAttribute('data-ga-ignore', 'true');
      closeBtn.textContent = 'Close';
      closeBtn.style.cssText =
        'padding:5px 12px;font-size:11.5px;font-weight:600;border-radius:5px;border:1px solid #cbd5e1;background:#f8fafc;color:#334155;cursor:pointer;';
      closeBtn.addEventListener('click', removeConsentBanner);
      actions.appendChild(closeBtn);
    } else {
      var optOutBtn = document.createElement('button');
      optOutBtn.type = 'button';
      optOutBtn.setAttribute('data-ga-ignore', 'true');
      optOutBtn.textContent = 'Opt Out';
      optOutBtn.style.cssText =
        'padding:5px 10px;font-size:11.5px;font-weight:600;border-radius:5px;border:1px solid #cbd5e1;background:#f8fafc;color:#334155;cursor:pointer;';
      optOutBtn.addEventListener('click', function () {
        setConsent('denied');
      });

      var acceptBtn = document.createElement('button');
      acceptBtn.type = 'button';
      acceptBtn.setAttribute('data-ga-ignore', 'true');
      acceptBtn.textContent = 'Accept';
      acceptBtn.style.cssText =
        'padding:5px 12px;font-size:11.5px;font-weight:600;border-radius:5px;border:none;background:#003d8f;color:#ffffff;cursor:pointer;';
      acceptBtn.addEventListener('click', function () {
        setConsent('granted');
      });

      actions.appendChild(optOutBtn);
      actions.appendChild(acceptBtn);
    }

    banner.appendChild(text);
    banner.appendChild(actions);
    document.body.appendChild(banner);
  }

  function mountFooterControl() {
    var footer = document.getElementById('app-footer') || document.querySelector('footer');
    if (!footer || document.getElementById('cuAnalyticsPrefBtn')) return;

    var sep = document.createTextNode(' · ');
    var btn = document.createElement('button');
    btn.id = 'cuAnalyticsPrefBtn';
    btn.type = 'button';
    btn.setAttribute('data-ga-ignore', 'true');
    btn.style.cssText =
      'background:none;border:none;color:inherit;text-decoration:underline;font-size:inherit;font-family:inherit;cursor:pointer;padding:0 2px;margin:0;opacity:0.9;';
    btn.addEventListener('click', function () {
      showConsentBanner();
    });

    footer.appendChild(sep);
    footer.appendChild(btn);
    updateFooterPrefLabel();
  }

  function init() {
    if (!window.__cuNfaClickListenerAttached) {
      window.__cuNfaClickListenerAttached = true;
      document.addEventListener('click', handleDocumentClick, { capture: true, passive: true });
    }

    if (window.__cuNfaPendingPageView) {
      var pendingPv = window.__cuNfaPendingPageView;
      window.__cuNfaPendingPageView = null;
      trackPageView(pendingPv.pagePath, pendingPv.pageTitle);
    }

    if (hasPrivacySignal() || getSavedConsent() !== 'granted') {
      clearGaCookies();
    }

    var setupUi = function () {
      mountFooterControl();
      if (getSavedConsent() === null && !hasPrivacySignal()) {
        showConsentBanner();
      }
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', setupUi, { once: true });
    } else {
      setupUi();
    }
  }

  window.cuNfaAnalytics = {
    trackPageView: trackPageView,
    trackLoginSuccess: trackLoginSuccess,
    setConsent: setConsent,
    isAnalyticsEnabled: isAnalyticsEnabled,
    getSanitizedLocation: getSanitizedLocation,
    sanitizeButtonLabel: sanitizeButtonLabel
  };

  init();
})();
