/* ============================================================================
   COSMO DROP - native Android bridge  (AdMob ads + Google Play in-app purchase)
   ----------------------------------------------------------------------------
   Loaded by www/index.html right after config.js and BEFORE the game script.

   - Normal web browser / Pickle mini-app
       window.Capacitor is absent (or Capacitor.isNativePlatform() === false)
       -> this file touches NOTHING on the page. window.CosmoNative exists with
       isNative:false and every function is a harmless no-op. The game's
       built-in demo ad modal (3s countdown) and trial Remove-Ads pass keep
       working 100% as before (Pickle mini-app dbe60633... unchanged).

   - Android app (Capacitor 8 WebView, Capacitor.isNativePlatform() === true)
       Wires the real plugins:
         - @capacitor-community/admob 8.5.1   banner / interstitial / rewarded / UMP consent
         - cordova-plugin-purchase 13.20.1    CdvPurchase.store - cosmo_no_ads (NON_CONSUMABLE)

       testMode:true  (www/config.js, default)  -> Google's official TEST ad units +
                                                   isTesting:true + initializeForTesting:true
                                                   (no real impression -> no invalid-traffic risk)
       testMode:false (www/config.release.js)   -> real AdMob unit IDs from config, isTesting:false

       enableIAP:false (www/config.release.js, FREE + AdMob ads release)
           -> Google Play Billing is NOT initialised (no seller account / no
              `cosmo_no_ads` product in Play Console) and purchaseNoAds() /
              restorePurchases() answer { ok:false, reason:'disabled' }.
              window.CosmoNative.iapEnabled === false so www/index.html hides the
              "광고 제거 구매 / 구매 복원" UI. AdMob ads run normally.
       enableIAP:true (or omitted, www/config.js test profile)
           -> billing wired exactly as before (cosmo_no_ads NON_CONSUMABLE).

       Events sent to the game (document):
         'cosmo:native-noads'    detail { owned: true }     -> Remove-Ads ownership granted
         'cosmo:native-product'  detail { price, title }    -> localized Play price ready
         'cosmo:native-ready'    detail { admob, billing, iap } -> both init chains settled

       Reward policy: a rewarded-ad reward is granted ONLY when the native
       RewardedAdPluginEvents.Rewarded event ('onRewardedVideoAdReward') fires.
       Not loaded / cancelled / failed -> { ok:false, reason } and NO reward.
   ========================================================================== */
(function () {
  'use strict';

  var CFG = (window.COSMO_CONFIG && typeof window.COSMO_CONFIG === 'object') ? window.COSMO_CONFIG : {};
  var AD = (CFG.admob && typeof CFG.admob === 'object') ? CFG.admob : {};
  var BILL = (CFG.billing && typeof CFG.billing === 'object') ? CFG.billing : {};

  var Cap = window.Capacitor;
  var isNative = !!(Cap && typeof Cap.isNativePlatform === 'function' && Cap.isNativePlatform());

  /* Google's official Android demo ad units (always test ads, never billed). */
  var TEST_UNITS = {
    banner: 'ca-app-pub-3940256099942544/6300978111',
    interstitial: 'ca-app-pub-3940256099942544/1033173712',
    rewarded: 'ca-app-pub-3940256099942544/5224354917'
  };

  var TESTING = !!AD.testMode;
  var BANNER_UNIT = TESTING ? TEST_UNITS.banner : String(AD.bannerUnitId || '');
  var INTER_UNIT = TESTING ? TEST_UNITS.interstitial : String(AD.interstitialUnitId || '');
  var REWARD_UNIT = TESTING ? TEST_UNITS.rewarded : String(AD.rewardedUnitId || '');

  /* FREE + AdMob ads release: enableIAP:false hides the Remove-Ads purchase UI and
     skips Play Billing entirely (no seller account / no `cosmo_no_ads` product). */
  var IAP_ENABLED = CFG.enableIAP !== false;

  var SKU = String(BILL.removeAdsSku || 'cosmo_no_ads');
  var LS_KEY = 'cosmo_no_ads';                         // persistent Remove-Ads ownership (native only)
  var EVERY_N = Math.max(1, parseInt(AD.interstitialEveryRuns, 10) || 3);
  var WANT_BANNER = AD.showBanner !== false;

  /* Event names - must match @capacitor-community/admob 8.5.1 enums. */
  var EV = {
    bannerSize: 'bannerAdSizeChanged',
    bannerLoaded: 'bannerAdLoaded',
    bannerFailed: 'bannerAdFailedToLoad',
    rewardRewarded: 'onRewardedVideoAdReward',
    rewardDismissed: 'onRewardedVideoAdDismissed',
    rewardFailedToShow: 'onRewardedVideoAdFailedToShow',
    rewardLoaded: 'onRewardedVideoAdLoaded',
    interDismissed: 'interstitialAdDismissed',
    interFailedToShow: 'interstitialAdFailedToShow',
    interFailedToLoad: 'interstitialAdFailedToLoad'
  };

  var state = {
    owned: false,
    priceLabel: '',
    // AdMob
    admob: null,
    admobAvailable: false,
    admobInit: false,
    canRequestAds: true,
    consentStatus: '',
    bannerShown: false,
    bannerHeight: 0,
    rewardedReady: false,
    pendingReward: null,
    interstitialBusy: false,
    interTimer: null,
    gameOverCount: 0,
    interShowCount: 0,
    // Billing
    cp: null,
    store: null,
    billingAvailable: false,
    billingInit: false,
    product: null,
    purchaseBusy: false,
    restoreBusy: false,
    // misc
    readyEmitted: false,
    admobDone: false,
    billingDone: false,
    log: []
  };

  function pushLog(msg) {
    var line = String(msg);
    state.log.push(line);
    if (state.log.length > 80) state.log.shift();
    try { if (window.console && console.info) console.info('[CosmoNative] ' + line); } catch (e) {}
  }

  function emit(name, detail) {
    try {
      if (typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        document.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
      }
    } catch (e) {}
  }

  function readOwnedFlag() {
    try { return window.localStorage.getItem(LS_KEY) === '1'; } catch (e) { return false; }
  }
  function writeOwnedFlag() {
    try { window.localStorage.setItem(LS_KEY, '1'); } catch (e) {}
  }

  /* -------------------------------------------------------------------------
     Banner inset - the native banner is drawn over the WebView at the bottom.
     Reserve its height so the game's tools / evolution bar are never covered.
     ---------------------------------------------------------------------- */
  function injectCss() {
    try {
      if (document.getElementById('cosmo-native-css')) return;
      var st = document.createElement('style');
      st.id = 'cosmo-native-css';
      st.textContent =
        'html.cosmo-native-banner #app{padding-bottom:calc(6px + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)) + var(--cosmo-banner-inset,0px))}' +
        'html.cosmo-native-banner #toast{bottom:calc(158px + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)) + var(--cosmo-banner-inset,0px))}';
      (document.head || document.documentElement).appendChild(st);
    } catch (e) {}
  }

  function applyBannerInset(h) {
    var px = Math.max(0, Number(h) || 0);
    state.bannerHeight = px;
    try {
      var root = document.documentElement;
      if (!root) return;
      if (px > 0) {
        root.style.setProperty('--cosmo-banner-inset', px + 'px');
        root.classList.add('cosmo-native-banner');
      } else {
        root.style.removeProperty('--cosmo-banner-inset');
        root.classList.remove('cosmo-native-banner');
      }
    } catch (e) {}
  }

  /* -------------------------------------------------------------------------
     v4.12.25: 네이티브 WindowInsets 안전 여백 보강.
     MainActivity.installSafeAreaBridge() 가 android.R.id.content 에서 받은 WindowInsets
     (statusBars | displayCutout)을 CSS px JSON 으로 캐시해 window.Android.getSafeAreaInsets() 로 준다.
     Capacitor SystemBars(css) 의 --safe-area-inset-* 주입이 비어 있어도 실제 안전 여백으로 채워
     게임 상단바가 상태바·노치 아래에 100% 보이게 한다. 0 이면 건드리지 않고(구형 WebView 는 SystemBars
     가 decor 를 직접 패딩하며 content 인셋이 0 으로 온다) 이미 같은 값이면 그대로 둔다 — 중복 패딩 0.
     ---------------------------------------------------------------------- */
  function syncNativeSafeArea() {
    try {
      if (!isNative) return;
      if (!window.Android || typeof window.Android.getSafeAreaInsets !== 'function') return;
      var raw = window.Android.getSafeAreaInsets();
      if (!raw || typeof raw !== 'string') return;
      var ins = JSON.parse(raw);
      if (!ins) return;
      var root = document.documentElement;
      if (!root) return;
      var keys = { top: '--safe-area-inset-top', right: '--safe-area-inset-right', bottom: '--safe-area-inset-bottom', left: '--safe-area-inset-left' };
      for (var k in keys) {
        var v = Number(ins[k]) || 0;
        if (v > 0) root.style.setProperty(keys[k], Math.round(v) + 'px');
      }
    } catch (e) { pushLog('syncNativeSafeArea error: ' + e); }
  }

  /* -------------------------------------------------------------------------
     Small helpers
     ---------------------------------------------------------------------- */
  function waitFor(fn, timeoutMs, stepMs) {
    return new Promise(function (resolve) {
      var t0 = Date.now();
      (function tick() {
        var v = null;
        try { v = fn(); } catch (e) {}
        if (v) return resolve(v);
        if (Date.now() - t0 >= timeoutMs) return resolve(null);
        setTimeout(tick, stepMs || 100);
      })();
    });
  }

  function listen(plugin, eventName, cb) {
    if (!plugin || typeof plugin.addListener !== 'function') return;
    try {
      var r = plugin.addListener(eventName, function (payload) {
        try { cb(payload); } catch (e) { pushLog('listener ' + eventName + ' cb error: ' + e); }
      });
      if (r && typeof r.catch === 'function') r.catch(function (e) { pushLog('listener ' + eventName + ' failed: ' + e); });
    } catch (e) { pushLog('listener ' + eventName + ' error: ' + e); }
  }

  /* =========================================================================
     AdMob (@capacitor-community/admob 8.5.1)
     ====================================================================== */
  function resolveAdMobPlugin() {
    if (!isNative || !Cap) return null;
    try {
      if (typeof Cap.isPluginAvailable === 'function' && !Cap.isPluginAvailable('AdMob')) return null;
      var p = null;
      if (typeof Cap.registerPlugin === 'function') p = Cap.registerPlugin('AdMob');
      if (!p && Cap.Plugins && Cap.Plugins.AdMob) p = Cap.Plugins.AdMob;
      if (p && typeof p.initialize === 'function') return p;
    } catch (e) { pushLog('AdMob resolve error: ' + e); }
    return null;
  }

  function settleReward(ok, reason) {
    var p = state.pendingReward;
    if (!p || p.settled) return;
    p.settled = true;
    try { clearTimeout(p.timer); } catch (e) {}
    try { clearTimeout(p.grace); } catch (e) {}
    state.pendingReward = null;
    pushLog('reward ' + (ok ? 'GRANTED' : 'not granted') + ' (' + (reason || '') + ')');
    try { p.resolve({ ok: !!ok, reason: reason || (ok ? 'rewarded' : 'not_rewarded') }); } catch (e) {}
  }

  function attachAdListeners(admob) {
    listen(admob, EV.rewardRewarded, function (item) {
      // The ONLY place a rewarded-ad reward is approved.
      if (state.pendingReward && !state.pendingReward.settled) {
        state.pendingReward.rewardEventSeen = true;
        state.rewardedReady = false;
        settleReward(true, 'rewarded');
      } else {
        pushLog('Rewarded event without pending request: ' + JSON.stringify(item || {}));
      }
    });
    listen(admob, EV.rewardDismissed, function () {
      state.rewardedReady = false;
      if (state.pendingReward && !state.pendingReward.settled) settleReward(false, 'cancelled');
    });
    listen(admob, EV.rewardFailedToShow, function (err) {
      state.rewardedReady = false;
      pushLog('rewarded failed to show: ' + JSON.stringify(err || {}));
      if (state.pendingReward && !state.pendingReward.settled) settleReward(false, 'failed');
    });
    listen(admob, EV.rewardLoaded, function () { state.rewardedReady = true; });

    listen(admob, EV.bannerSize, function (size) {
      applyBannerInset(size && size.height);
    });
    listen(admob, EV.bannerLoaded, function () { pushLog('banner loaded'); });
    listen(admob, EV.bannerFailed, function (err) {
      applyBannerInset(0);
      pushLog('banner failed to load: ' + JSON.stringify(err || {}));
    });

    listen(admob, EV.interDismissed, function () {
      state.interstitialBusy = false;
      try { clearTimeout(state.interTimer); state.interTimer = null; } catch (e) {}
      pushLog('interstitial dismissed');
    });
    listen(admob, EV.interFailedToShow, function () {
      state.interstitialBusy = false;
      try { clearTimeout(state.interTimer); state.interTimer = null; } catch (e) {}
      pushLog('interstitial failed to show');
    });
    listen(admob, EV.interFailedToLoad, function () { pushLog('interstitial failed to load'); });
  }

  async function initAdMob() {
    var admob = resolveAdMobPlugin();
    if (!admob) { pushLog('AdMob plugin not available'); state.admobDone = true; return; }
    state.admob = admob;
    state.admobAvailable = true;
    attachAdListeners(admob);
    injectCss();

    /* 1) UMP consent - failures must never block the game. */
    var canRequest = true;
    if (CFG.requestConsentOnStart !== false && typeof admob.requestConsentInfo === 'function') {
      try {
        var info = await admob.requestConsentInfo();
        state.consentStatus = (info && info.status) || '';
        pushLog('consent info: ' + JSON.stringify(info || {}));
        if (info && info.status === 'REQUIRED' && info.isConsentFormAvailable !== false && typeof admob.showConsentForm === 'function') {
          var form = await admob.showConsentForm();
          if (form && typeof form.status === 'string') state.consentStatus = form.status;
          info = form || info;
          pushLog('consent form: ' + JSON.stringify(info || {}));
        }
        if (info && typeof info.canRequestAds === 'boolean') canRequest = info.canRequestAds;
      } catch (e) {
        pushLog('consent failed (continuing): ' + e);
      }
    }
    state.canRequestAds = canRequest;

    /* 2) Mobile Ads SDK init - initializeForTesting:true registers test mode. */
    try {
      await admob.initialize({ initializeForTesting: TESTING });
      state.admobInit = true;
      pushLog('AdMob initialized (testing=' + TESTING + ', testingUnits=' + (TESTING ? 'yes' : 'no') + ')');
    } catch (e) {
      state.admobInit = false;
      pushLog('AdMob initialize failed: ' + e);
      state.admobDone = true;
      return;
    }

    /* 3) Banner (skipped for Remove-Ads owners / when consent blocks ads). */
    if (state.canRequestAds !== false && WANT_BANNER && !state.owned && BANNER_UNIT) {
      await showBannerNow();
    }
    state.admobDone = true;
  }

  async function showBannerNow() {
    var admob = state.admob;
    if (!isNative || !admob || !state.admobInit) return false;
    if (state.owned || state.canRequestAds === false || !BANNER_UNIT) return false;
    if (state.bannerShown) return true;
    try {
      if (typeof admob.getAdaptiveBannerSize === 'function') {
        try {
          var sz = await admob.getAdaptiveBannerSize();
          if (sz && sz.height) applyBannerInset(sz.height);
        } catch (e) {}
      }
      await admob.showBanner({
        adId: BANNER_UNIT,
        adSize: 'ADAPTIVE_BANNER',
        position: 'BOTTOM_CENTER',
        margin: 0,
        isTesting: TESTING
      });
      state.bannerShown = true;
      pushLog('banner shown (' + BANNER_UNIT + ', isTesting=' + TESTING + ')');
      return true;
    } catch (e) {
      state.bannerShown = false;
      applyBannerInset(0);
      pushLog('showBanner failed: ' + e);
      return false;
    }
  }

  async function removeBannerNow() {
    var admob = state.admob;
    var wasShown = state.bannerShown;
    state.bannerShown = false;
    if (admob && wasShown) {
      try { await admob.removeBanner(); pushLog('banner removed'); } catch (e) { pushLog('removeBanner failed: ' + e); }
    }
    applyBannerInset(0);
  }

  /* Rewarded ad - resolves { ok:true } ONLY when the Rewarded event arrives. */
  function showRewardedAd(purpose) {
    if (!isNative) return Promise.resolve({ ok: false, reason: 'not_native' });
    if (state.owned) return Promise.resolve({ ok: true, reason: 'no_ads_pass' });
    var admob = state.admob;
    if (!admob || !state.admobInit || state.canRequestAds === false || !REWARD_UNIT) {
      return Promise.resolve({ ok: false, reason: 'unavailable' });
    }
    if (state.pendingReward) return Promise.resolve({ ok: false, reason: 'busy' });

    return new Promise(function (resolve) {
      var p = { purpose: purpose, settled: false, rewardEventSeen: false, resolve: resolve, timer: null, grace: null };
      p.timer = setTimeout(function () {
        if (state.pendingReward === p && !p.settled) settleReward(false, 'timeout');
      }, 90000);
      state.pendingReward = p;
      pushLog('rewarded request (' + purpose + ', unit=' + REWARD_UNIT + ', isTesting=' + TESTING + ')');

      (async function () {
        try {
          await admob.prepareRewardVideoAd({ adId: REWARD_UNIT, isTesting: TESTING });
          if (state.pendingReward !== p || p.settled) return;
          state.rewardedReady = true;
          pushLog('rewarded loaded -> showing');
          var shown = admob.showRewardVideoAd();
          if (shown && typeof shown.then === 'function') {
            shown.then(function () {
              // Native fires Rewarded right before resolving. If the event never
              // arrives (e.g. unexpected SDK path) do NOT grant a reward.
              if (state.pendingReward === p && !p.settled) {
                p.grace = setTimeout(function () {
                  if (state.pendingReward === p && !p.settled) settleReward(false, 'no_reward_event');
                }, 1200);
              }
            }, function (err) {
              if (state.pendingReward !== p || p.settled) return;
              var code = String((err && (err.code || err.message)) || err || '');
              settleReward(false, /CANCEL/i.test(code) ? 'cancelled' : 'failed');
            });
          }
        } catch (e) {
          if (state.pendingReward === p && !p.settled) {
            pushLog('rewarded prepare failed: ' + e);
            settleReward(false, 'not_loaded');
          }
        }
      })();
    });
  }

  /* Interstitial - every Nth game over, skipped for Remove-Ads owners. */
  function onGameOver() {
    if (!isNative) return;
    state.gameOverCount++;
    if (state.owned) return;
    if (state.gameOverCount % EVERY_N !== 0) return;
    showInterstitialNow();
  }

  async function showInterstitialNow() {
    var admob = state.admob;
    if (!admob || !state.admobInit || state.canRequestAds === false || !INTER_UNIT) return false;
    if (state.owned || state.interstitialBusy || state.pendingReward) return false;
    state.interstitialBusy = true;
    try {
      await admob.prepareInterstitial({ adId: INTER_UNIT, isTesting: TESTING });
      if (state.owned || state.pendingReward) { state.interstitialBusy = false; return false; }
      await admob.showInterstitial();
      state.interShowCount++;
      try {
        clearTimeout(state.interTimer);
        state.interTimer = setTimeout(function () { state.interstitialBusy = false; }, 45000);
      } catch (e) {}
      pushLog('interstitial shown (game over #' + state.gameOverCount + ', unit=' + INTER_UNIT + ', isTesting=' + TESTING + ')');
      return true;
    } catch (e) {
      state.interstitialBusy = false;
      pushLog('interstitial skipped: ' + e);
      return false;
    }
  }

  /* =========================================================================
     Google Play Billing (cordova-plugin-purchase 13.20.1 -> window.CdvPurchase)
     ====================================================================== */
  function resolveCdvPurchase() {
    var cp = window.CdvPurchase;
    if (cp && cp.store && typeof cp.store.initialize === 'function') return cp;
    return null;
  }

  function syncProductFromStore() {
    var store = state.store;
    if (!store) return;
    var p = null;
    try { p = typeof store.get === 'function' ? store.get(SKU) : null; } catch (e) {}
    if (!p) return;
    state.product = p;
    try {
      var pricing = p.pricing || null;
      if (!pricing && p.offers && p.offers[0] && p.offers[0].pricingPhases) pricing = p.offers[0].pricingPhases[0];
      if (pricing && pricing.price) {
        var next = String(pricing.price);
        if (next !== state.priceLabel) {
          state.priceLabel = next;
          pushLog('price label: ' + next);
          emit('cosmo:native-product', { price: state.priceLabel, title: p.title || '' });
        }
      }
    } catch (e) {}
  }

  function grantOwnership() {
    var was = state.owned;
    state.owned = true;
    writeOwnedFlag();
    if (!was) {
      pushLog('Remove-Ads ownership granted (' + SKU + ')');
      emit('cosmo:native-noads', { owned: true });
      removeBannerNow();
    }
  }

  function syncOwnedFromStore() {
    var store = state.store;
    if (!store) return false;
    var owned = false;
    try {
      var p = typeof store.get === 'function' ? store.get(SKU) : null;
      if (p && p.owned) owned = true;
      if (!owned && typeof store.owned === 'function') owned = !!store.owned(SKU);
    } catch (e) {}
    if (owned) grantOwnership();
    return owned;
  }

  function onProductUpdated(product) {
    if (!product || (product.id && product.id !== SKU)) return;
    state.product = product;
    try {
      var pricing = product.pricing || null;
      if (!pricing && product.offers && product.offers[0] && product.offers[0].pricingPhases) pricing = product.offers[0].pricingPhases[0];
      if (pricing && pricing.price) {
        state.priceLabel = String(pricing.price);
        emit('cosmo:native-product', { price: state.priceLabel, title: product.title || '' });
      }
    } catch (e) {}
    pushLog('product updated: ' + (product.title || SKU) + ' / ' + (state.priceLabel || 'no price'));
  }

  function onTransactionApproved(transaction) {
    var matches = false;
    try {
      var items = (transaction && transaction.products) || [];
      if (!items.length) matches = true;
      for (var i = 0; i < items.length; i++) {
        if (items[i] && items[i].id === SKU) { matches = true; break; }
      }
    } catch (e) { matches = false; }
    if (!matches) return;
    pushLog('transaction approved' + (transaction && transaction.transactionId ? ' (' + transaction.transactionId + ')' : ''));
    grantOwnership();
    try {
      var fin = transaction && typeof transaction.finish === 'function' ? transaction.finish() : null;
      if (fin && typeof fin.catch === 'function') fin.catch(function (e) { pushLog('transaction.finish failed: ' + e); });
      pushLog('transaction.finish() called');
    } catch (e) { pushLog('transaction.finish error: ' + e); }
  }

  async function initBilling() {
    if (!IAP_ENABLED) {
      pushLog('IAP disabled (enableIAP:false — free ad-supported build) → billing not initialised');
      state.billingDone = true;
      return;
    }
    var cp = await waitFor(resolveCdvPurchase, 6000, 100);
    if (!cp) { pushLog('CdvPurchase plugin not available'); state.billingDone = true; return; }
    var store = cp.store;
    var Platform = cp.Platform || {};
    var ProductType = cp.ProductType || {};
    state.cp = cp;
    state.store = store;
    state.billingAvailable = true;

    try {
      if (cp.LogLevel && typeof cp.LogLevel.WARNING === 'number') store.verbosity = cp.LogLevel.WARNING;
    } catch (e) {}

    try {
      store.register({
        id: SKU,
        type: ProductType.NON_CONSUMABLE || 'non consumable',
        platform: Platform.GOOGLE_PLAY || 'android-playstore'
      });
      pushLog('registered product ' + SKU + ' (NON_CONSUMABLE, GOOGLE_PLAY)');
    } catch (e) { pushLog('store.register failed: ' + e); }

    try {
      var when = store.when();
      when.productUpdated(function (p) { onProductUpdated(p); });
      when.receiptUpdated(function () { syncOwnedFromStore(); });
      when.approved(function (tx) { onTransactionApproved(tx); });
      when.receiptsReady(function () { syncOwnedFromStore(); });
      when.finished(function () { syncOwnedFromStore(); });
    } catch (e) { pushLog('store.when failed: ' + e); }

    try {
      var errs = await store.initialize([Platform.GOOGLE_PLAY || 'android-playstore']);
      state.billingInit = true;
      if (errs && errs.length) pushLog('store.initialize errors: ' + JSON.stringify(errs).slice(0, 240));
      pushLog('store initialized');
    } catch (e) {
      pushLog('store.initialize failed: ' + e);
    }

    syncProductFromStore();
    syncOwnedFromStore();
    state.billingDone = true;
    pushLog('billing init done (owned=' + state.owned + ', price=' + (state.priceLabel || '-') + ')');
  }

  function purchaseNoAds() {
    if (!isNative) return Promise.resolve({ ok: false, reason: 'not_native' });
    if (!IAP_ENABLED) return Promise.resolve({ ok: false, reason: 'disabled' });
    if (state.owned) return Promise.resolve({ ok: true, already: true });
    if (!state.billingAvailable || !state.billingInit) return Promise.resolve({ ok: false, reason: 'unavailable' });
    if (state.purchaseBusy) return Promise.resolve({ ok: false, reason: 'busy' });

    var store = state.store;
    var product = null;
    var offer = null;
    try { product = typeof store.get === 'function' ? store.get(SKU) : null; } catch (e) {}
    try { offer = product && typeof product.getOffer === 'function' ? product.getOffer() : (product && product.offers && product.offers[0]); } catch (e) {}
    if (!offer) return Promise.resolve({ ok: false, reason: 'not_loaded' });

    state.purchaseBusy = true;
    pushLog('order start: ' + SKU);
    return (async function () {
      try {
        var err = null;
        if (typeof offer.order === 'function') err = await offer.order();
        else if (typeof store.order === 'function') err = await store.order(offer);
        if (err) {
          state.purchaseBusy = false;
          var cancelled = false;
          try {
            cancelled = (state.cp && state.cp.ErrorCode && err.code === state.cp.ErrorCode.PAYMENT_CANCELLED) ||
                        /CANCEL/i.test(String(err.message || ''));
          } catch (e) {}
          pushLog('order error: ' + JSON.stringify(err).slice(0, 240));
          return { ok: false, reason: cancelled ? 'cancelled' : 'failed', message: String(err.message || '') };
        }
        // approved callback grants ownership + finish(); wait a moment if it hasn't fired yet.
        await waitFor(function () { return state.owned; }, 3000, 100);
        syncOwnedFromStore();
        state.purchaseBusy = false;
        if (state.owned) return { ok: true };
        pushLog('order resolved but ownership not confirmed');
        return { ok: false, reason: 'not_confirmed' };
      } catch (e) {
        state.purchaseBusy = false;
        pushLog('order threw: ' + e);
        return { ok: false, reason: 'failed', message: String(e || '') };
      }
    })();
  }

  function restorePurchases() {
    if (!isNative) return Promise.resolve({ ok: false, reason: 'not_native' });
    if (!IAP_ENABLED) return Promise.resolve({ ok: false, reason: 'disabled' });
    if (!state.billingAvailable || !state.billingInit) return Promise.resolve({ ok: false, reason: 'unavailable' });
    if (state.restoreBusy) return Promise.resolve({ ok: false, reason: 'busy' });
    state.restoreBusy = true;
    pushLog('restorePurchases start');
    return (async function () {
      try {
        var err = null;
        try { err = await state.store.restorePurchases(); } catch (e) { err = e || { message: 'restore threw' }; }
        await new Promise(function (r) { setTimeout(r, 600); });
        syncOwnedFromStore();
        state.restoreBusy = false;
        if (err) {
          pushLog('restore error: ' + JSON.stringify(err).slice(0, 240));
          return { ok: false, reason: 'failed', owned: !!state.owned };
        }
        pushLog('restore done (owned=' + state.owned + ')');
        return { ok: true, owned: !!state.owned };
      } catch (e) {
        state.restoreBusy = false;
        pushLog('restore threw: ' + e);
        return { ok: false, reason: 'failed', owned: !!state.owned };
      }
    })();
  }

  /* =========================================================================
     Boot
     ====================================================================== */
  function maybeEmitReady() {
    if (state.readyEmitted) return;
    if (!state.admobDone || !state.billingDone) return;
    state.readyEmitted = true;
    api.ready = true;
    pushLog('native bridge ready (admob=' + state.admobAvailable + ', billing=' + state.billingAvailable + ', iap=' + IAP_ENABLED + ', owned=' + state.owned + ')');
    emit('cosmo:native-ready', { admob: state.admobAvailable, billing: state.billingAvailable, owned: state.owned, iap: IAP_ENABLED });
  }

  function debugState() {
    return {
      isNative: isNative,
      testing: TESTING,
      iapEnabled: IAP_ENABLED,
      ready: state.readyEmitted,
      units: { banner: BANNER_UNIT, interstitial: INTER_UNIT, rewarded: REWARD_UNIT },
      sku: SKU,
      everyN: EVERY_N,
      admobAvailable: state.admobAvailable,
      admobInit: state.admobInit,
      canRequestAds: state.canRequestAds,
      consentStatus: state.consentStatus,
      bannerShown: state.bannerShown,
      bannerHeight: state.bannerHeight,
      rewardedReady: state.rewardedReady,
      pendingReward: state.pendingReward
        ? { purpose: state.pendingReward.purpose, settled: state.pendingReward.settled, rewardEventSeen: state.pendingReward.rewardEventSeen }
        : null,
      gameOverCount: state.gameOverCount,
      interShowCount: state.interShowCount,
      interstitialBusy: state.interstitialBusy,
      billingAvailable: state.billingAvailable,
      billingInit: state.billingInit,
      priceLabel: state.priceLabel,
      owned: state.owned,
      purchaseBusy: state.purchaseBusy,
      restoreBusy: state.restoreBusy,
      log: state.log.slice()
    };
  }

  /* v4.9.2: 연쇄 폭발 햅틱 — WebView navigator.vibrate 로 전달(Android VIBRATE 권한 필요).
     패턴은 숫자 배열(진동·정지 교대 ms). 지원하지 않으면 false → 게임 쪽이 직접 호출하지 않는다. */
  function hapticBridge(pattern) {
    try {
      var arr = Array.isArray(pattern) ? pattern.map(function (n) { return Math.max(0, Number(n) || 0); })
                                       : [Math.max(0, Number(pattern) || 0)];
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') return navigator.vibrate(arr) !== false;
    } catch (e) {}
    return false;
  }

  var api = {
    isNative: isNative,
    iapEnabled: IAP_ENABLED,
    haptic: hapticBridge,
    ready: false,
    isNoAdsOwned: function () { return (isNative && IAP_ENABLED) ? (state.owned || readOwnedFlag()) : false; },
    getPriceLabel: function () { return isNative ? (state.priceLabel || '') : ''; },
    showRewardedAd: showRewardedAd,
    onGameOver: onGameOver,
    purchaseNoAds: purchaseNoAds,
    restorePurchases: restorePurchases,
    showBanner: showBannerNow,
    hideBanner: removeBannerNow,
    debugState: debugState
  };
  window.CosmoNative = api;

  if (isNative) {
    state.owned = IAP_ENABLED ? readOwnedFlag() : false;
    injectCss();
    syncNativeSafeArea();
    setTimeout(syncNativeSafeArea, 250);
    setTimeout(syncNativeSafeArea, 1200);
    try {
      window.addEventListener('resize', syncNativeSafeArea);
      window.addEventListener('orientationchange', syncNativeSafeArea);
    } catch (e2) {}
    setTimeout(function () {
      initAdMob().catch(function (e) { pushLog('initAdMob uncaught: ' + e); state.admobDone = true; })
        .then(function () { state.admobDone = true; maybeEmitReady(); });
      initBilling().catch(function (e) { pushLog('initBilling uncaught: ' + e); state.billingDone = true; })
        .then(function () { state.billingDone = true; maybeEmitReady(); });
    }, 0);
  } else {
    api.ready = true;
  }
})();
