/* ============================================================================
   COSMO DROP — WEB / PWA free play configuration  (play/)
   ----------------------------------------------------------------------------
   Served at the GitHub Pages site /play/ path  (free web version)
   Same game code as the Play Store release v4.12.25, with safe web switches:
     • enableIAP: false  → the "광고 제거 패스" (Remove-Ads pass) UI is hidden
                           on web too; the shop shows a clean
                           "무료 버전 · 인앱결제 없음" note instead.
     • apiBase: ""       → no private Flask backend; world ranking uses the
                           public Firebase Firestore REST API below (shared with
                           the Android app and Pickle mini-app).
     • No AdMob / Billing plugins are loaded in a browser: native-bridge.js
       checks Capacitor.isNativePlatform() === false and stays a silent no-op.

   v4.9.3: Firebase 무료 실유저 월드 랭킹 연결 — 아래 firebase.enabled = true
           (공개 Web Config · 비밀 키 아님 · 보안은 Firestore 보안 규칙으로 제어)
   ========================================================================== */
window.COSMO_CONFIG = {
  version: "4.12.25",

  /* Offline API (no private Flask backend) */
  apiBase: "",

  /* Unused on the web (native bridge is a no-op without Capacitor) */
  admob: {
    testMode: true,
    showBanner: false,
    interstitialEveryRuns: 3
  },

  /* v4.9.3: Firebase Firestore REST — 전 세계 유저가 한 월드 랭킹 보드를 공유 */
  firebase: {
    enabled: true,
    apiKey: "AIzaSyBIVvdvrNY_8k0WLc83IHFmPOrYCOMTDbE",
    authDomain: "cosmo-drop.firebaseapp.com",
    projectId: "cosmo-drop",
    storageBucket: "cosmo-drop.firebasestorage.app",
    messagingSenderId: "1075442231871",
    appId: "1:1075442231871:web:a5d2e07b7511a3fe58e68a",
    scoresCollection: "scores"
  },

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
