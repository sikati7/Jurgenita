// Réponses de Jurgenita aux messages reçus sur Telegram (V-17/N-03).
//
// Pendant une maintenance des données (V-12) ou si les données sont
// indisponibles, l'agent n'est pas sollicité : un message contrôlé et
// compréhensible est renvoyé, sans détail interne (chemins, motifs).
// Une erreur survenue pendant le traitement et due à la maintenance reçoit le
// même message (err.messageTelegram, lu par connectors/telegram.js). Toute
// autre erreur est remplacée par un message générique dans telegram.js.

export const MESSAGE_MAINTENANCE = "🔧 Maintenance des données en cours (sauvegarde, réinitialisation ou restauration) : je ne peux pas traiter votre demande pour l'instant. Rien n'a été modifié. Réessayez dans quelques minutes.";
export const MESSAGE_INDISPONIBLE = "⚠ Les données de Jurgenita sont momentanément indisponibles : je ne peux pas traiter votre demande. Vérifiez l'ordinateur où Jurgenita fonctionne (le détail est dans son journal).";

export function creerReponseTelegram({ store, chat, briefing }) {
  const pause = () => (store.indisponibilite() ? MESSAGE_INDISPONIBLE : store.enMaintenance() ? MESSAGE_MAINTENANCE : null);
  return async (text) => {
    const enPause = pause();
    if (enPause) return enPause;
    try {
      if (/^\/?briefing$/i.test(text)) {
        await briefing();
        return "Voilà pour ce matin, Boss.";
      }
      if (text === "/start") return "Jurgenita à votre service. Écrivez « briefing » ou posez-moi une question.";
      return await chat(text);
    } catch (err) {
      // Maintenance commencée pendant le traitement : message contrôlé.
      const message = err?.maintenance || err?.indisponible ? pause() || MESSAGE_MAINTENANCE : null;
      if (message && err && typeof err === "object") err.messageTelegram = message;
      throw err;
    }
  };
}
