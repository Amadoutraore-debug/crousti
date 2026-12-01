// Crée un compte cuisine ou réinitialise son mot de passe (remplace « mot de passe oublié »).
// Usage, dans le dossier cloudflare :
//   node compte-cuisine.mjs            → base en ligne (Cloudflare)
//   node compte-cuisine.mjs --local    → base locale de test (wrangler dev)
// Le mot de passe est haché ici (PBKDF2, même format que l'API) : il n'est jamais envoyé en clair.
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { execFileSync } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const rl = createInterface({ input: process.stdin, output: process.stdout });
const email = (await rl.question("E-mail du compte cuisine : ")).trim().toLowerCase();
const pw = await rl.question("Nouveau mot de passe (8 caractères minimum) : ");
rl.close();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { console.error("E-mail invalide."); process.exit(1); }
if (pw.length < 8) { console.error("Mot de passe trop court."); process.exit(1); }

const ITER = 100000;
const salt = randomBytes(16);
const hash = pbkdf2Sync(pw, salt, ITER, 32, "sha256");
const stored = `pbkdf2$${ITER}$${salt.toString("base64")}$${hash.toString("base64")}`;
const q = (s) => "'" + s.replace(/'/g, "''") + "'";
const sql =
  `INSERT INTO staff (email, pw_hash) VALUES (${q(email)}, ${q(stored)}) ` +
  `ON CONFLICT (email) DO UPDATE SET pw_hash = excluded.pw_hash; ` +
  `DELETE FROM sessions WHERE email = ${q(email)};`;

const where = process.argv.includes("--local") ? "--local" : "--remote";
// Fichier temporaire (le mot de passe n'y est pas, seulement son empreinte), supprimé juste après.
const tmp = join(tmpdir(), `dore-staff-${randomBytes(6).toString("hex")}.sql`);
writeFileSync(tmp, sql);
try {
  execFileSync("npx", ["wrangler", "d1", "execute", "dore-chicken", where, "--yes", `--file="${tmp}"`],
    { stdio: "inherit", shell: true });
} finally { rmSync(tmp, { force: true }); }
console.log(`\n✅ Compte ${email} prêt (${where === "--local" ? "base locale" : "base en ligne"}). Les anciennes connexions sont fermées.`);
