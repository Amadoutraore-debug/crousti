/* DORÉ Chicken : adresse de l'API (Cloudflare Worker + base D1).
 * Aucune clé secrète ici : la sécurité est assurée par l'API (prix relus en base, connexion cuisine). */
window.DORE_CONFIG = {
  apiUrl: /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
    ? 'http://localhost:8787'
    : 'https://dore-chicken-api.voiceoftraore.workers.dev',
  // true seulement quand l'API est en mode LIVE (vrai argent). En sandbox, le bouton n'apparaît
  // que pour les tests, avec ?test-paiement=1 dans l'adresse du site.
  paiementEnLigne: false
};
