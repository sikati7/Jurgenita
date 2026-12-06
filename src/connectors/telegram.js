// Connecteur Telegram : envoie le briefing sur le téléphone et permet de
// parler à Jurgenita depuis Telegram (uniquement depuis votre chat).
import { randomBytes } from "node:crypto";
import { fetchAvecDelai, delai } from "../fetch-delai.js";
import { safeMessage } from "../safe-error.js";

const TOKEN = () => process.env.TELEGRAM_BOT_TOKEN;
const CHAT = () => process.env.TELEGRAM_CHAT_ID;

export const configured = () => Boolean(TOKEN());

// ---------------------------------------------------------------------------
// V-21 : qui peut donner des ordres à Jurgenita sur Telegram.
// Une commande n'est acceptée que si :
// - le chat est PRIVÉ (jamais un groupe ou un canal) ;
// - c'est le chat configuré (TELEGRAM_CHAT_ID) ;
// - l'expéditeur (msg.from.id) figure dans TELEGRAM_USER_ID (identifiants
//   numériques séparés par des virgules). Si TELEGRAM_USER_ID est absent et
//   que TELEGRAM_CHAT_ID est positif (chat privé), seul l'utilisateur de ce
//   chat est autorisé (dans un chat privé, son identifiant est celui du chat).
// Groupe sans TELEGRAM_USER_ID, ou configuration invalide : AUCUNE commande
// n'est acceptée. Les notifications (envoi seul) ne sont pas concernées.
// ---------------------------------------------------------------------------
const ID_UTILISATEUR = /^[1-9]\d{0,19}$/;
const ID_CHAT = /^-?[1-9]\d{0,19}$/;

export function autorisation(env = process.env) {
  const chat = String(env.TELEGRAM_CHAT_ID ?? "").trim();
  if (!ID_CHAT.test(chat)) return { ok: false, motif: "TELEGRAM_CHAT_ID invalide" };
  const brut = String(env.TELEGRAM_USER_ID ?? "").trim();
  if (brut === "") {
    if (chat.startsWith("-")) return { ok: false, motif: "TELEGRAM_CHAT_ID désigne un groupe et TELEGRAM_USER_ID est absent" };
    return { ok: true, chat, utilisateurs: new Set([chat]) };
  }
  const ids = brut.split(",").map((x) => x.trim());
  if (ids.some((x) => !ID_UTILISATEUR.test(x))) return { ok: false, motif: "TELEGRAM_USER_ID invalide (identifiants numériques séparés par des virgules attendus)" };
  return { ok: true, chat, utilisateurs: new Set(ids) };
}

// Motif de refus d'un message reçu, ou null s'il est autorisé.
export function refusMessage(msg, auth = autorisation()) {
  if (!auth.ok) return "configuration";
  if (msg?.chat?.type !== "private") return "groupe";
  if (String(msg.chat.id) !== auth.chat) return "chat";
  if (!auth.utilisateurs.has(String(msg.from?.id ?? ""))) return "expediteur";
  return null;
}

// Journal des refus, au plus une ligne par motif et par minute, sans
// identifiant, nom ni texte du message.
const MOTIFS = {
  configuration: "configuration Telegram invalide, aucune commande n'est acceptée",
  groupe: "message venant d'un groupe ou d'un canal",
  chat: "message venant d'un autre chat",
  expediteur: "expéditeur non autorisé",
};
const dernierJournal = new Map();
function journaliserRefus(motif, maintenant = Date.now()) {
  if (maintenant - (dernierJournal.get(motif) ?? -Infinity) < 60_000) return;
  dernierJournal.set(motif, maintenant);
  console.warn(`[telegram] message ignoré : ${MOTIFS[motif]}${motif === "configuration" ? ` (${autorisation().motif})` : ""}.`);
}
export const ready = () => Boolean(TOKEN() && CHAT());

// Attente maximale d'une réponse de Telegram pour la lecture des messages reçus
// (long polling) : au-delà, Telegram répond d'elle-même avec une liste vide.
const ATTENTE_MESSAGES_S = 30;

async function call(method, params) {
  // V-15 : délai maximal. Le long polling (getUpdates) attend jusqu'à
  // ATTENTE_MESSAGES_S secondes par conception : son délai est allongé d'autant.
  const delaiMs = delai("telegram") + (method === "getUpdates" ? ATTENTE_MESSAGES_S * 1000 : 0);
  const res = await fetchAvecDelai(`https://api.telegram.org/bot${TOKEN()}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  }, { delaiMs, service: "Telegram" });
  const data = await res.json();
  if (!data.ok) throw new Error(`Telegram : ${data.description}`);
  return data.result;
}

export async function send(text, chatId = CHAT()) {
  // Telegram limite un message à 4096 caractères.
  for (let i = 0; i < text.length; i += 4000) {
    await call("sendMessage", { chat_id: chatId, text: text.slice(i, i + 4000) });
  }
}

const ICONS = { urgent: "🔴", a_repondre: "🔵", opportunite: "🟢", a_deleguer: "🟠", a_ignorer: "⚪" };

export function formatBriefing(b) {
  return [
    `☀ ${b.salutation}`,
    "",
    "PRIORITÉS",
    ...b.priorites.map((p, i) => `${i + 1}. ${p.titre}\n   → ${p.action}`),
    "",
    "EMAILS",
    ...b.emails.map((e) => `${ICONS[e.categorie] || "•"} ${e.resume}\n   ${e.recommandation}`),
    "",
    "COMMUNAUTÉ",
    b.communaute.humeur,
    ...b.communaute.alertes.map((a) => `⚠ ${a}`),
    "",
    "IDÉES DE CONTENU",
    ...b.idees_contenu.map((i) => `✦ ${i.plateforme} : ${i.accroche}`),
    "",
    `💡 ${b.conseil_du_jour}`,
    "",
    "Brouillons prêts dans Jurgenita. Répondez-moi ici pour me poser une question.",
  ].join("\n");
}

// Écoute les messages reçus par le bot (long polling) et les confie à onMessage.
// `signal` (facultatif) arrête l'écoute après le passage en cours.
export async function listen(onMessage, { signal } = {}) {
  let offset = 0;
  while (!signal?.aborted) {
    try {
      const updates = await call("getUpdates", { offset, timeout: ATTENTE_MESSAGES_S, allowed_updates: ["message"] });
      for (const u of updates) {
        offset = u.update_id + 1;
        const msg = u.message;
        if (!msg?.text) continue;
        const chatId = String(msg.chat.id);
        if (!CHAT()) {
          // Mode installation : seul un chat privé reçoit son identifiant (le
          // sien, rien d'autre) ; aucune commande n'est traitée.
          if (msg.chat?.type === "private") await send(`Bonjour ! Votre identifiant de chat est ${chatId}.\nAjoutez TELEGRAM_CHAT_ID=${chatId} dans le fichier .env puis relancez Jurgenita.`, chatId);
          continue;
        }
        // V-21 : expéditeur non autorisé → ignoré, sans réponse.
        const refus = refusMessage(msg);
        if (refus) {
          journaliserRefus(refus);
          continue;
        }
        try {
          await call("sendChatAction", { chat_id: chatId, action: "typing" });
          await send(await onMessage(msg.text.trim()));
        } catch (err) {
          // V-17 : jamais l'erreur brute sur Telegram (chemins, détails
          // internes, données). Message prévu par Jurgenita (err.messageTelegram)
          // ou message générique avec une référence ; le détail va au journal
          // (masqué).
          const ref = randomBytes(4).toString("hex");
          console.error(`[telegram] réf. ${ref} : ${safeMessage(err)}`);
          await send(typeof err?.messageTelegram === "string"
            ? err.messageTelegram
            : `Incident (réf. ${ref}) : je n'ai pas pu traiter votre demande. Le détail est dans le journal de Jurgenita.`);
        }
      }
    } catch (err) {
      console.error(`[telegram] ${safeMessage(err)}`);
      if (!signal?.aborted) await new Promise((r) => setTimeout(r, 10000));
    }
  }
}
