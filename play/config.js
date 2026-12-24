/* ============================================================================
   COSMO DROP — WEB / PWA free play configuration  (play/)
   ----------------------------------------------------------------------------
   Served at the GitHub Pages site /play/ path  (free web version)
   Same game code as the Play Store release v4.9.2, with safe web switches:
     • enableIAP: false  → the "광고 제거 패스" (Remove-Ads pass) UI is hidden
                           on web too; the shop shows a clean
                           "무료 버전 · 인앱결제 없음" note instead.
     • apiBase: ""       → fully offline: ranking server calls are skipped,
                           personal bests are kept on the device (localStorage).
     • No AdMob / Billing plugins are loaded in a browser: native-bridge.js
       checks Capacitor.isNativePlatform() === false and stays a silent no-op.
   ========================================================================== */
window.COSMO_CONFIG = {
  version: "4.9.2",

  /* Offline: no remote ranking backend for the free web page */
  apiBase: "",

  /* Unused on the web (native bridge is a no-op without Capacitor) */
  admob: {
    testMode: true,
    showBanner: false,
    interstitialEveryRuns: 3
  },

  firebase: { enabled: false },

  billing: {
    removeAdsSku: "cosmo_no_ads",
    priceLabelKo: "₩4,900",
    priceLabelEn: "$3.99"
  },

  useDemoFallback: true,
  requestConsentOnStart: false,

  /* FREE web version: no in-app purchases */
  enableIAP: false
};
