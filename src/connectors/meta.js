// Connecteur Meta (API Graph) pour une marque : commentaires, messages privés,
// statistiques, publication Instagram/Facebook et performances Meta Ads.
// `cfg` vient de brands.config(marque).meta.
import { RESEAUX_META, REF_META, MESSAGE_MAX } from "../entrees.js";
import { fetchAvecDelai, delai } from "../fetch-delai.js";

const VERSION = () => process.env.META_GRAPH_VERSION || "v23.0";

export const configured = (cfg) => Boolean(cfg.token && (cfg.igUserId || cfg.pageId));
export const adsConfigured = (cfg) => Boolean(cfg.token && cfg.adAccountId);

// Erreurs classées pour la publication (V-04) : `incertain` = la demande a pu
// être traitée par Meta sans que la réponse le confirme (aucune réponse, délai
// dépassé, réponse illisible, erreur serveur 5xx). Un refus clair (4xx avec
// message d'erreur) n'est pas incertain : rien n'a été publié.
const incertaine = (message) => Object.assign(new Error(message), { incertain: true });

async function graph(cfg, pathname, params = {}, method = "GET") {
  const url = `https://graph.facebook.com/${VERSION()}/${pathname}`;
  const search = new URLSearchParams({ ...params, access_token: cfg.token });
  let res;
  try {
    // V-15 : délai maximal. Une lecture est courte ; une action (publication,
    // réponse) a un délai plus long. Délai dépassé = résultat incertain (V-04).
    res = method === "GET"
      ? await fetchAvecDelai(`${url}?${search}`, {}, { delaiMs: delai("lecture"), service: "Meta" })
      : await fetchAvecDelai(url, { method, body: search }, { delaiMs: delai("envoi"), service: "Meta" });
  } catch (err) {
    // Jamais le message brut : il pourrait reprendre l'adresse (jeton compris).
    throw incertaine(err?.delaiDepasse ? "Meta : délai dépassé, aucune réponse" : `Meta : aucune réponse (${err?.name || "erreur réseau"})`);
  }
  let data;
  try {
    data = await res.json();
  } catch {
    if (res.ok || res.status >= 500) throw incertaine(`Meta : réponse illisible (${res.status})`);
    throw new Error(`Meta : ${res.status}`);
  }
  if (!res.ok || data?.error) {
    const message = `Meta : ${data?.error?.message || res.status}`;
    throw res.status >= 500 ? incertaine(message) : new Error(message);
  }
  return data;
}

const short = (s = "", n = 60) => (s.length > n ? `${s.slice(0, n)}…` : s);

export async function community(cfg) {
  const items = [];
  if (cfg.igUserId) {
    const media = await graph(cfg, `${cfg.igUserId}/media`, { fields: "id,caption,timestamp", limit: "6" });
    for (const m of media.data || []) {
      const comments = await graph(cfg, `${m.id}/comments`, { fields: "id,text,username,timestamp", limit: "15" });
      for (const c of comments.data || []) {
        items.push({ id: `ig_${c.id}`, ref: c.id, reseau: "instagram", plateforme: "Instagram", type: "commentaire", auteur: `@${c.username}`, post: short(m.caption) || "Publication", texte: c.text, date: c.timestamp });
      }
    }
  }
  if (cfg.pageId) {
    const posts = await graph(cfg, `${cfg.pageId}/posts`, { fields: "id,message,created_time,comments.limit(15){id,message,from,created_time}", limit: "5" });
    for (const p of posts.data || []) {
      for (const c of p.comments?.data || []) {
        items.push({ id: `fb_${c.id}`, ref: c.id, reseau: "facebook", plateforme: "Facebook", type: "commentaire", auteur: c.from?.name || "Anonyme", post: short(p.message) || "Publication", texte: c.message, date: c.created_time });
      }
    }
    items.push(...(await messages(cfg)));
  }
  return items.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 40);
}

// Messages privés Instagram et Messenger reçus par la page (dernier message
// de chaque conversation, quand il vient du client).
async function messages(cfg) {
  const items = [];
  for (const platform of ["instagram", "messenger"]) {
    let data;
    try {
      data = await graph(cfg, `${cfg.pageId}/conversations`, { platform, fields: "id,messages.limit(1){id,message,from,created_time}", limit: "10" });
    } catch (err) {
      console.error(`[meta] messages ${platform} indisponibles :`, err.message);
      continue;
    }
    for (const conv of data.data || []) {
      const last = conv.messages?.data?.[0];
      if (!last?.message || [cfg.pageId, cfg.igUserId].includes(last.from?.id)) continue;
      items.push({
        id: `dm_${last.id}`, ref: last.from.id, reseau: platform === "instagram" ? "instagram_dm" : "messenger",
        plateforme: platform === "instagram" ? "Instagram" : "Facebook", type: "DM",
        auteur: last.from.username ? `@${last.from.username}` : last.from.name || "Client", post: null, texte: last.message, date: last.created_time,
      });
    }
  }
  return items;
}

// Chiffres réels qui remplacent ceux des données de démo.
export async function stats(cfg) {
  const out = {};
  if (cfg.igUserId) {
    const [profile, media] = await Promise.all([
      graph(cfg, cfg.igUserId, { fields: "followers_count,media_count" }),
      graph(cfg, `${cfg.igUserId}/media`, { fields: "like_count,comments_count,caption", limit: "12" }),
    ]);
    const posts = media.data || [];
    const interactions = posts.map((p) => (p.like_count || 0) + (p.comments_count || 0));
    const best = posts[interactions.indexOf(Math.max(...interactions))];
    out.Instagram = {
      abonnes: profile.followers_count,
      publications: profile.media_count,
      interactions_moyennes_par_post: posts.length ? Math.round(interactions.reduce((a, b) => a + b, 0) / posts.length) : 0,
      meilleur_post: best ? short(best.caption, 50) : "",
    };
  }
  if (cfg.pageId) {
    const page = await graph(cfg, cfg.pageId, { fields: "followers_count,fan_count" });
    out.Facebook = { abonnes: page.followers_count ?? page.fan_count };
  }
  return out;
}

// Répond publiquement à un commentaire, ou en privé à un message.
// Appelé uniquement sur clic explicite.
export async function reply(cfg, { reseau, ref, message } = {}) {
  // V-14 : la référence entre dans le chemin de l'API ; aucun caractère qui en
  // change la cible (« / », « ? », « # », « . », « % », espace…). Refus avant tout appel.
  if (!RESEAUX_META.includes(reseau)) throw Object.assign(new Error("Réseau inconnu"), { status: 400 });
  if (typeof ref !== "string" || !REF_META.test(ref)) throw Object.assign(new Error("Référence Meta invalide : rien n'a été envoyé."), { status: 400 });
  if (typeof message !== "string" || !message.trim() || message.length > MESSAGE_MAX) throw Object.assign(new Error("Message invalide : rien n'a été envoyé."), { status: 400 });
  if (reseau === "instagram") return graph(cfg, `${ref}/replies`, { message }, "POST");
  if (reseau === "facebook") return graph(cfg, `${ref}/comments`, { message }, "POST");
  if (reseau === "instagram_dm" || reseau === "messenger") {
    return graph(cfg, `${cfg.pageId}/messages`, {
      recipient: JSON.stringify({ id: ref }),
      message: JSON.stringify({ text: message }),
      messaging_type: "RESPONSE",
    }, "POST");
  }
  throw new Error("Réseau inconnu");
}

// Publie un contenu du calendrier. Instagram exige une image accessible en ligne.
export async function publish(cfg, { plateforme, legende, image_url }) {
  if (plateforme === "Instagram") {
    if (!cfg.igUserId) throw new Error("Compte Instagram non connecté pour cette marque");
    if (!image_url) throw new Error("Instagram exige une image : ajoutez l'adresse (URL) d'une image en ligne");
    const container = await graph(cfg, `${cfg.igUserId}/media`, { image_url, caption: legende || "" }, "POST");
    const post = await graph(cfg, `${cfg.igUserId}/media_publish`, { creation_id: container.id }, "POST");
    return post.id;
  }
  if (plateforme === "Facebook") {
    if (!cfg.pageId) throw new Error("Page Facebook non connectée pour cette marque");
    const post = image_url
      ? await graph(cfg, `${cfg.pageId}/photos`, { url: image_url, caption: legende || "" }, "POST")
      : await graph(cfg, `${cfg.pageId}/feed`, { message: legende || "" }, "POST");
    return post.post_id || post.id;
  }
  throw new Error(`Publication automatique non disponible pour ${plateforme}`);
}

export const canPublish = (cfg, plateforme) =>
  Boolean(cfg.token) && ((plateforme === "Instagram" && cfg.igUserId) || (plateforme === "Facebook" && cfg.pageId));

const CONVERSIONS = ["purchase", "offsite_conversion.fb_pixel_purchase", "lead", "onsite_conversion.lead_grouped", "complete_registration"];

// Performances des annonces Meta Ads sur 7 jours.
export async function adsInsights(cfg) {
  const data = await graph(cfg, `act_${cfg.adAccountId}/insights`, {
    level: "ad",
    date_preset: "last_7d",
    fields: "ad_name,campaign_name,spend,impressions,clicks,ctr,cpc,actions,purchase_roas",
    limit: "50",
  });
  return {
    periode: "7 derniers jours",
    devise: "EUR",
    source: "réel",
    annonces: (data.data || []).map((a) => ({
      annonce: a.ad_name,
      campagne: a.campaign_name,
      depense: Number(a.spend || 0),
      impressions: Number(a.impressions || 0),
      clics: Number(a.clicks || 0),
      ctr: Number(Number(a.ctr || 0).toFixed(2)),
      cpc: Number(Number(a.cpc || 0).toFixed(2)),
      conversions: (a.actions || []).filter((x) => CONVERSIONS.includes(x.action_type)).reduce((n, x) => n + Number(x.value), 0),
      roas: a.purchase_roas?.[0] ? Number(Number(a.purchase_roas[0].value).toFixed(2)) : null,
    })),
  };
}
