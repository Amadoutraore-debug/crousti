/* DORÉ Chicken : adresse de l'API (Cloudflare Worker + base D1).
 * Aucune clé secrète ici : la sécurité est assurée par l'API (prix relus en base, connexion cuisine). */
window.DORE_CONFIG = {
  apiUrl: /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
    ? 'http://localhost:8787'
    : 'https://dore-chicken-api.voiceoftraore.workers.dev',
  // Passer à true une fois la clé SasPay installée sur l'API (wrangler secret put SASPAY_API_KEY)
  paiementEnLigne: false
};
