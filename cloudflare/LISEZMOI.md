# DORÉ Chicken sur Cloudflare

Les données (commandes, carte, comptes cuisine) sont dans **Cloudflare D1**. Le site est servi par une **API Cloudflare Worker** (`src/index.js`), qui remplace Supabase. Le site reste sur GitHub Pages, ce qui garde les QR codes des tables valables.

| Avant (Supabase) | Maintenant (Cloudflare) |
|---|---|
| Tables `dore_*` + règles RLS | `schema.sql` (D1) + contrôles dans l'API |
| Connexion Supabase Auth | Comptes `staff` (mot de passe haché PBKDF2) + jetons de session de 30 jours |
| Temps réel | La cuisine vérifie toutes les 5 secondes |
| « Mot de passe oublié » par e-mail | Le gérant réinitialise avec `node compte-cuisine.mjs` |
| Paiement | SasPay via l'API (`/api/pay/…`, webhook `/api/saspay/webhook`) |

## Mise en ligne (une seule fois)
Dans ce dossier `cloudflare` :
```
npx wrangler login
npx wrangler d1 create dore-chicken          → copier le database_id dans wrangler.jsonc
npx wrangler d1 execute dore-chicken --remote --file=schema.sql
npx wrangler deploy                           → donne l'adresse https://dore-chicken-api.voiceoftraore.workers.dev
```
Puis mettre cette adresse dans `../config.js` (à la place de `REMPLACER`) et publier le site.

## Comptes cuisine
```
node compte-cuisine.mjs
```
Le script demande l'e-mail et le mot de passe, puis crée le compte ou le réinitialise. Les connexions ouvertes sont fermées. Le mot de passe est haché sur ton PC et n'est jamais envoyé en clair.

## Paiement SasPay
```
npx wrangler secret put SASPAY_API_KEY          (clé sk_test_… puis sk_live_…)
```
Pas de webhook : toutes les 5 minutes, l'API revérifie elle-même chez SasPay les paiements en attente (cron dans `wrangler.jsonc`). Le webhook reste possible plus tard (`npx wrangler secret put SASPAY_WEBHOOK_SECRET`, puis le réactiver dans SasPay). Il est actuellement désactivé côté sandbox.

État actuel : **SANDBOX**. Le bouton « Payer en ligne » est caché aux clients et visible seulement avec `?test-paiement=1` dans l'adresse du site. En cuisine, un paiement sandbox s'affiche « 🧪 PAIEMENT TEST – non encaissé ».

Pour passer en réel (après la validation du KYC sur le compte Live) :
1. Générer une clé `sk_live_…` (portée Encaissement) sur le compte Live, puis `npx wrangler secret put SASPAY_API_KEY`.
2. Dans `wrangler.jsonc`, mettre `SASPAY_API_BASE` à `https://api.saspay.me/api/v1`, puis lancer `npx wrangler deploy`.
3. Dans `../config.js`, mettre `paiementEnLigne: true`, puis publier le site.
⚠️ C'est l'adresse (`sandbox-api` ou `api`) qui décide si l'argent est réel, pas le préfixe de la clé.

## Tester en local
```
npx wrangler d1 execute dore-chicken --local --file=schema.sql
node compte-cuisine.mjs --local
npx wrangler dev --port 8787
```
Le site ouvert sur `http://localhost:…` appelle automatiquement `http://localhost:8787`.

## Limites gratuites à surveiller
- Workers : 100 000 requêtes par jour. Un écran cuisine ouvert toute la journée en consomme environ 17 000.
- D1 : 5 millions de lignes lues et 100 000 écrites par jour, 500 Mo par base.
