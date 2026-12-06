// Une seule instance de Jurgenita par dossier de données (V-12).
//
// Les verrous de publication et de maintenance vivent en mémoire : deux
// serveurs sur le même dossier ne se verraient pas. Au démarrage, un fichier
// de verrou est créé de façon exclusive à côté du dossier des données (jamais
// dedans : il serait déplacé avec lui). Si une autre instance vivante le
// détient, le démarrage est refusé. Un verrou laissé par une instance arrêtée
// (processus absent, même ordinateur) est repris.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const cheminVerrou = (dossierRuntime) => path.join(path.dirname(dossierRuntime), `.${path.basename(dossierRuntime)}.instance`);

function vivant(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; }
}

export function acquerir(dossierRuntime) {
  const f = cheminVerrou(dossierRuntime);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const contenu = JSON.stringify({ pid: process.pid, hote: os.hostname(), depuis: new Date().toISOString() });
  for (let essai = 0; essai < 2; essai++) {
    try {
      fs.writeFileSync(f, contenu, { flag: "wx", mode: 0o600 });
      let libere = false;
      const liberer = () => {
        if (libere) return;
        libere = true;
        try { if (JSON.parse(fs.readFileSync(f, "utf8")).pid === process.pid) fs.rmSync(f, { force: true }); } catch { /* déjà retiré */ }
      };
      return { fichier: f, liberer };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    let autre = null;
    try { autre = JSON.parse(fs.readFileSync(f, "utf8")); } catch { /* illisible */ }
    const meme = autre && autre.hote === os.hostname() && Number.isInteger(autre.pid);
    if (!meme || vivant(autre.pid)) {
      throw Object.assign(new Error(`Une autre instance de Jurgenita utilise déjà ce dossier de données (${autre ? `processus ${autre.pid} sur ${autre.hote}, depuis ${autre.depuis}` : "verrou illisible"}). Arrêtez-la avant d'en lancer une seconde. Si aucune instance ne tourne, supprimez le fichier ${f}.`), { code: "INSTANCE_ACTIVE" });
    }
    // Verrou d'une instance arrêtée sur cet ordinateur : repris.
    fs.rmSync(f, { force: true });
  }
  throw Object.assign(new Error(`Verrou d'instance impossible à prendre (${f}).`), { code: "INSTANCE_ACTIVE" });
}
