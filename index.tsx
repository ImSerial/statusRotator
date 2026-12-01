/*
 * StatusRotator : userplugin Vencord / Equicord
 * Fait tourner ton statut personnalisé : une liste de statuts (emoji + texte
 * avec variables), dans l'ordre ou au hasard, avec une durée par statut.
 *
 * Ce que fait Discord (vérifié dans son code client, 2026-12) :
 * 1. Le statut personnalisé est le réglage « status.customStatus » : chaque
 *    changement part au serveur tout de suite (aucun délai).
 * 2. « notifications.notifyFriendsOnCustomStatusUpdate » est activé par
 *    défaut : tes amis peuvent être notifiés à CHAQUE changement.
 * 3. Un emoji de serveur dans un statut est « verrouillé Premium » sans
 *    Nitro (EmojiIntention.STATUS) : seuls les emojis normaux passent.
 * 4. Le texte est limité à 128 caractères.
 */

import { definePluginSettings } from "@api/Settings";
import { getUserSettingLazy } from "@api/UserSettings";
import definePlugin, { OptionType } from "@utils/types";
import { findByPropsLazy, findStoreLazy } from "@webpack";
import { EmojiUtils, GuildStore, React, RelationshipStore, showToast, UserStore, useState } from "@webpack/common";
import type { ReactNode } from "react";

import managedStyle from "./styles.css?managed";

const CustomStatusSetting = getUserSettingLazy<any>("status", "customStatus")!;
const NotifyFriendsSetting = getUserSettingLazy<boolean>("notifications", "notifyFriendsOnCustomStatusUpdate")!;
const SelfPresenceStore = findStoreLazy("SelfPresenceStore");
const EmojiStore = findStoreLazy("EmojiStore");
// Module des emojis Unicode de Discord (catégories, noms, surrogates)
const UnicodeEmojis: { getCategories(): string[]; getByCategory(c: string): any[]; } = findByPropsLazy("convertNameToSurrogate", "getByCategory");

const MAX_LEN = 128;
const MAX_ENTRIES = 50;
const MIN_INTERVAL = 10;
const EMPTY_STATUS = { text: "", emojiId: "0", emojiName: "", expiresAtMs: "0" };

interface Emoji { name: string; id: string; animated: boolean; }

interface Entry {
    id: string;
    enabled: boolean;
    emoji: Emoji | null;
    text: string;
    /** Secondes d'affichage, 0 = intervalle général */
    duration: number;
}

const makeEntry = (partial: Partial<Entry> = {}): Entry => ({
    id: crypto.randomUUID(),
    enabled: true,
    emoji: null,
    text: "",
    duration: 0,
    ...partial
});

const makeDefaultEntries = (): Entry[] => [
    makeEntry({ emoji: { name: "🕒", id: "0", animated: false }, text: "Il est {heure}" }),
    makeEntry({ emoji: { name: "📅", id: "0", animated: false }, text: "{datefull}" })
];

const settings = definePluginSettings({
    editor: {
        type: OptionType.COMPONENT,
        component: () => <Editor />
    },
    entries: {
        type: OptionType.CUSTOM,
        description: "Statuts (interne)",
        default: makeDefaultEntries()
    },
    running: {
        type: OptionType.CUSTOM,
        description: "Rotation active (interne)",
        default: true
    },
    interval: {
        type: OptionType.CUSTOM,
        description: "Secondes entre deux statuts (interne)",
        default: 60
    },
    shuffle: {
        type: OptionType.CUSTOM,
        description: "Ordre aléatoire (interne)",
        default: false
    },
    restoreOnStop: {
        type: OptionType.CUSTOM,
        description: "Remettre le statut d'origine à l'arrêt (interne)",
        default: true
    },
    skipInvisible: {
        type: OptionType.CUSTOM,
        description: "Ne rien envoyer en invisible (interne)",
        default: true
    },
    original: {
        type: OptionType.CUSTOM,
        description: "Statut d'avant la rotation (interne)",
        default: null as any
    }
});

/* ---------- Données ---------- */

// Normalise la liste (anciennes versions comprises) et la renvoie
function getEntries(): Entry[] {
    const store: any = settings.store;
    if (!Array.isArray(store.entries)) store.entries = [];

    // Très ancienne version : une zone de texte « statuses », une ligne par statut
    if (!store.entries.length && typeof store.statuses === "string" && store.statuses.trim()) {
        for (const line of store.statuses.split("\n").map((l: string) => l.trim()).filter(Boolean)) {
            const m = line.match(/^<(a?):([\w~]+):(\d+)>\s*\|?\s*(.*)$/);
            if (m) {
                store.entries.push(makeEntry({ emoji: { name: m[2], id: m[3], animated: m[1] === "a" }, text: m[4] }));
                continue;
            }
            const parts = line.split("|");
            store.entries.push(parts.length >= 2
                ? makeEntry({ emoji: { name: parts[0].trim(), id: "0", animated: false }, text: parts.slice(1).join("|").trim() })
                : makeEntry({ text: line }));
        }
        delete store.statuses;
    }

    for (const e of store.entries) {
        if (!e.id) e.id = crypto.randomUUID();
        // Ancienne version : emojiName / emojiId / animated à plat
        if (e.emoji === undefined) {
            e.emoji = e.emojiName
                ? { name: e.emojiName, id: e.emojiId && e.emojiId !== "0" ? String(e.emojiId) : "0", animated: !!e.animated }
                : null;
            delete e.emojiName;
            delete e.emojiId;
            delete e.animated;
        }
        if (typeof e.enabled !== "boolean") e.enabled = true;
        if (typeof e.text !== "string") e.text = "";
        if (typeof e.duration !== "number") e.duration = 0;
    }
    return store.entries;
}

const hasContent = (e: Entry) => !!(e.text.trim() || e.emoji);

function hasNitro(): boolean {
    const u: any = UserStore.getCurrentUser();
    return !!u && (u.premiumType ?? 0) > 0;
}

const isCustomEmoji = (e: Emoji | null) => !!e && e.id !== "0";

/* ---------- Variables ---------- */

interface VarDef { code: string; label: string; }

const VARIABLES: VarDef[] = [
    { code: "{heure}", label: "Heure (14:32)" },
    { code: "{heure_s}", label: "Heure avec secondes" },
    { code: "{jour}", label: "Jour de la semaine" },
    { code: "{date}", label: "Date (01/12/2026)" },
    { code: "{datefull}", label: "Date en toutes lettres" },
    { code: "{mois}", label: "Mois" },
    { code: "{annee}", label: "Année" },
    { code: "{jours:25/12}", label: "Jours restants avant une date" },
    { code: "{spotify}", label: "Musique en cours (sinon statut passé)" },
    { code: "{jeu}", label: "Jeu en cours (sinon statut passé)" },
    { code: "{amis}", label: "Nombre d'amis" },
    { code: "{serveurs}", label: "Nombre de serveurs" },
    { code: "{choix:a|b|c}", label: "Un au hasard dans la liste" }
];

// Jours avant « JJ/MM » ou « JJ/MM/AAAA » (sans année : la prochaine fois)
function daysUntil(arg: string, now: Date): number | null {
    const m = arg.trim().match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/);
    if (!m) return null;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let target = new Date(m[3] ? +m[3] : now.getFullYear(), +m[2] - 1, +m[1]);
    if (isNaN(target.getTime()) || target.getDate() !== +m[1]) return null;
    if (!m[3] && target < today) target = new Date(now.getFullYear() + 1, +m[2] - 1, +m[1]);
    return Math.max(0, Math.round((target.getTime() - today.getTime()) / 86_400_000));
}

function presenceActivities(): any[] {
    try {
        return SelfPresenceStore.getActivities?.() ?? [];
    } catch {
        return [];
    }
}

function currentSpotify(): string | null {
    const a = presenceActivities().find(x => x?.type === 2 && x?.name === "Spotify");
    if (!a?.details) return null;
    return a.state ? `${a.details} · ${String(a.state).replace(/; /g, ", ")}` : a.details;
}

function currentGame(): string | null {
    const a = presenceActivities().find(x => x?.type === 0 && x?.name);
    return a ? String(a.name).replace(/​/g, "") : null;
}

function friendCount(): number {
    try {
        return (RelationshipStore as any).getFriendIDs?.()?.length ?? 0;
    } catch {
        return 0;
    }
}

function guildCount(): number {
    try {
        const g: any = GuildStore;
        return g.getGuildCount?.() ?? Object.keys(g.getGuilds?.() ?? {}).length;
    } catch {
        return 0;
    }
}

interface Resolved { text: string; skip: string | null; }

// preview : {choix:...} prend toujours le premier, pour un aperçu stable
function resolveText(raw: string, preview = false, now = new Date()): Resolved {
    let skip: string | null = null;
    const time = (s: boolean) => now.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", ...(s && { second: "2-digit" }) });
    const text = raw.replace(/\{([a-z_]+)(?::([^}]*))?\}/gi, (all: string, rawName: string, arg?: string) => {
        switch (rawName.toLowerCase()) {
            case "heure": return time(false);
            case "heure_s": return time(true);
            case "jour": return now.toLocaleDateString(undefined, { weekday: "long" });
            case "date": return now.toLocaleDateString();
            case "datefull": return now.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
            case "dateheure": return `${now.toLocaleDateString()} ${time(false)}`;
            case "mois": return now.toLocaleDateString(undefined, { month: "long" });
            case "annee": return String(now.getFullYear());
            case "jours": {
                const d = daysUntil(arg ?? "", now);
                if (d == null) { skip ??= "date invalide dans {jours:JJ/MM}"; return ""; }
                return String(d);
            }
            case "spotify": {
                const s = currentSpotify();
                if (!s) { skip ??= "pas de musique en cours"; return ""; }
                return s;
            }
            case "jeu": {
                const g = currentGame();
                if (!g) { skip ??= "pas de jeu en cours"; return ""; }
                return g;
            }
            case "amis": return String(friendCount());
            case "serveurs": return String(guildCount());
            case "choix": {
                const opts = (arg ?? "").split("|").map(s => s.trim()).filter(Boolean);
                if (!opts.length) return "";
                return preview ? opts[0] : opts[Math.floor(Math.random() * opts.length)];
            }
            default: return all;
        }
    });
    return { text: text.replace(/\s+/g, " ").trim(), skip };
}

const cut = (s: string, max: number) => s.length > max ? s.slice(0, max - 3) + "..." : s;

/* ---------- Rotation ---------- */

let timer: ReturnType<typeof setTimeout> | undefined;
let nextAt = 0;
let currentId: string | null = null;

// L'éditeur s'abonne pour se redessiner à chaque changement de statut
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(f => f());

const intervalSec = () => Math.max(MIN_INTERVAL, Math.round(Number(settings.store.interval) || 60));
const durationOf = (e: Entry) => e.duration > 0 ? Math.max(MIN_INTERVAL, e.duration) : intervalSec();

function nextCandidate(entries: Entry[], from: string | null): Entry | null {
    const on = entries.filter(e => e.enabled && hasContent(e));
    if (!on.length) return null;
    if (settings.store.shuffle && on.length > 1) {
        const pool = on.filter(e => e.id !== from);
        return pool[Math.floor(Math.random() * pool.length)];
    }
    const i = on.findIndex(e => e.id === from);
    return on[(i + 1) % on.length];
}

// Le statut qui suivra (dans l'ordre), pour l'aperçu
function upcoming(): Entry | null {
    if (settings.store.shuffle) return null;
    const entries = getEntries();
    let from = currentId;
    for (let n = 0; n < entries.length; n++) {
        const c = nextCandidate(entries, from);
        if (!c) return null;
        if (!resolveText(c.text, true).skip) return c;
        from = c.id;
    }
    return null;
}

function sameAsCurrent(text: string, emoji: Emoji | null): boolean {
    const cur = CustomStatusSetting.getSetting();
    if (!cur) return false;
    return (cur.text ?? "") === text
        && (cur.emojiName ?? "") === (emoji?.name ?? "")
        && String(cur.emojiId ?? "0") === (emoji?.id ?? "0");
}

function apply(e: Entry, text: string) {
    // Invisible : personne ne voit le statut, inutile d'envoyer
    if (settings.store.skipInvisible && SelfPresenceStore.getStatus?.() === "invisible") return;
    const t = cut(text, MAX_LEN);
    // Rien de neuf (ex. une seule entrée sans variable) : pas d'envoi
    if (sameAsCurrent(t, e.emoji)) return;
    try {
        Promise.resolve(CustomStatusSetting.updateSetting({
            text: t,
            emojiId: isCustomEmoji(e.emoji) ? e.emoji!.id : "0",
            emojiName: e.emoji?.name ?? "",
            expiresAtMs: "0"
        })).catch(err => console.error("[StatusRotator] envoi", err));
    } catch (err) {
        console.error("[StatusRotator] envoi", err);
    }
}

function schedule(sec: number) {
    clearTimeout(timer);
    nextAt = Date.now() + sec * 1000;
    timer = setTimeout(() => tick(), sec * 1000);
    notify();
}

// Passe au statut suivant (ou à forceId). Les statuts dont une variable
// est vide ({spotify} sans musique...) sont sautés.
function tick(forceId?: string) {
    const entries = getEntries();
    let entry: Entry | null = null;
    let text = "";
    if (forceId) {
        entry = entries.find(e => e.id === forceId) ?? null;
        if (entry) text = resolveText(entry.text).text;
    } else {
        let from = currentId;
        for (let n = 0; n < entries.length; n++) {
            const c = nextCandidate(entries, from);
            if (!c) break;
            const r = resolveText(c.text);
            if (!r.skip) {
                entry = c;
                text = r.text;
                break;
            }
            from = c.id;
        }
    }
    if (entry) {
        apply(entry, text);
        currentId = entry.id;
    }
    schedule(entry ? durationOf(entry) : intervalSec());
}

// Mémorise le statut d'avant (une seule fois) pour le remettre à l'arrêt
function captureOriginal() {
    const store: any = settings.store;
    if (store.original != null) return;
    const cur = CustomStatusSetting.getSetting();
    store.original = cur ? JSON.parse(JSON.stringify(cur)) : { ...EMPTY_STATUS };
}

function restoreOriginal() {
    const store: any = settings.store;
    const o = store.original;
    store.original = null;
    currentId = null;
    if (o == null) return;
    try {
        Promise.resolve(CustomStatusSetting.updateSetting(o)).catch(() => { });
    } catch (err) {
        console.error("[StatusRotator] restauration", err);
    }
}

const ready = () => !!UserStore.getCurrentUser();

function begin() {
    if (!settings.store.running || !ready()) return;
    captureOriginal();
    tick();
}

function play() {
    settings.store.running = true;
    begin();
}

function pause() {
    clearTimeout(timer);
    timer = undefined;
    nextAt = 0;
    settings.store.running = false;
    if (settings.store.restoreOnStop) restoreOriginal();
    else settings.store.original = null;
    notify();
}

// Affiche tout de suite un statut précis (et lance la rotation si besoin)
function showNow(id: string) {
    if (!ready()) return;
    if (!settings.store.running) {
        settings.store.running = true;
        captureOriginal();
    }
    tick(id);
}

// Nouvel intervalle : le statut actuel reste, le prochain suit le réglage
function reschedule() {
    if (!settings.store.running || !timer) return;
    const cur = getEntries().find(e => e.id === currentId);
    schedule(cur ? durationOf(cur) : intervalSec());
}

/* ---------- Interface (styles.css) ---------- */

const cl = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(" ");

const svgProps = {
    width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true
} as const;
const IconWarn = () => <svg {...svgProps} width={14} height={14}><path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /></svg>;
const IconPlay = () => <svg {...svgProps}><path d="M7 4v16l13-8z" /></svg>;
const IconPause = () => <svg {...svgProps}><path d="M8 5v14M16 5v14" /></svg>;
const IconSkip = () => <svg {...svgProps}><path d="M5 4v16l10-8zM19 5v14" /></svg>;
const IconUp = () => <svg {...svgProps}><path d="m6 15 6-6 6 6" /></svg>;
const IconDown = () => <svg {...svgProps}><path d="m6 9 6 6 6-6" /></svg>;
const IconClose = () => <svg {...svgProps}><path d="M18 6 6 18M6 6l12 12" /></svg>;
const IconTrash = () => <svg {...svgProps}><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></svg>;
const IconPlus = () => <svg {...svgProps}><path d="M12 5v14M5 12h14" /></svg>;
const IconSmile = () => <svg {...svgProps} width={20} height={20}><circle cx="12" cy="12" r="9" /><path d="M8.5 14a4 4 0 0 0 7 0M9 9.5h.01M15 9.5h.01" /></svg>;
const IconLock = () => <svg {...svgProps} strokeWidth={3}><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>;
const IconChevron = () => <svg {...svgProps}><path d="m6 9 6 6 6-6" /></svg>;

function Warn({ children }: { children: ReactNode; }) {
    return <div className="srot-warn" role="status"><IconWarn /><div className="srot-warn-body">{children}</div></div>;
}

// Saisie fluide : enregistrée à la sortie du champ ou sur Entrée. Jamais
// recréée (sinon perte du focus) : reprend la valeur enregistrée seulement
// quand on n'est pas en train d'écrire dedans.
function BlurInput({ initialValue, placeholder, onCommit, onDraft, label, mono, className, maxLength, title }: {
    initialValue: string;
    placeholder: string;
    onCommit(v: string): void;
    onDraft?(v: string | undefined): void;
    label: string;
    mono?: boolean;
    className?: string;
    maxLength?: number;
    title?: string;
}) {
    const [value, setValue] = useState(initialValue);
    const focused = React.useRef(false);
    React.useEffect(() => {
        if (!focused.current) setValue(initialValue);
    }, [initialValue]);
    return (
        <input
            className={cl("srot-input", mono && "mono", className)}
            aria-label={label}
            title={title}
            placeholder={placeholder}
            value={value}
            maxLength={maxLength}
            spellCheck={false}
            onFocus={() => { focused.current = true; }}
            onChange={e => { setValue(e.currentTarget.value); onDraft?.(e.currentTarget.value); }}
            onBlur={() => {
                focused.current = false;
                if (value !== initialValue) setTimeout(() => onCommit(value), 0);
                else onDraft?.(undefined);
            }}
            onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
        />
    );
}

function Switch({ on, label, onToggle }: { on: boolean; label: string; onToggle(): void; }) {
    return (
        <button type="button" role="switch" aria-checked={on} aria-label={label}
            className={cl("srot-switch", on && "on")} onClick={onToggle}>
            <span />
        </button>
    );
}

function emojiSrc(e: Emoji): string | undefined {
    if (isCustomEmoji(e)) return `https://cdn.discordapp.com/emojis/${e.id}.${e.animated ? "gif" : "png"}?size=48`;
    try {
        return EmojiUtils.getURL(e.name) || undefined;
    } catch {
        return undefined;
    }
}

function EmojiView({ emoji, large }: { emoji: Emoji | null; large?: boolean; }) {
    if (!emoji) return null;
    const src = emojiSrc(emoji);
    return src
        ? <img className={cl("srot-emoji", large && "lg")} src={src} alt={emoji.name} />
        : <span className={cl("srot-emoji", large && "lg")}>{emoji.name}</span>;
}

// « 1:30 » = 90 s, « 45 » = 45 s, vide = 0
function parseDuration(s: string): number {
    s = s.trim();
    if (!s) return 0;
    const n = s.includes(":")
        ? s.split(":").reduce((acc, x) => acc * 60 + (parseFloat(x) || 0), 0)
        : parseFloat(s.replace(",", ".")) || 0;
    return n > 0 ? Math.max(MIN_INTERVAL, Math.round(n)) : 0;
}

function fmtSec(sec: number): string {
    sec = Math.max(0, Math.round(sec));
    const m = Math.floor(sec / 60), s = sec % 60;
    return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}` : m ? `${m}:${String(s).padStart(2, "0")}` : `${s} s`;
}

// Sélecteur d'emoji intégré : emojis normaux (recherche par nom anglais,
// comme Discord) ou emojis de tes serveurs (Nitro requis dans un statut)
function EmojiPicker({ onPick, onClose }: { onPick(e: Emoji | null): void; onClose(): void; }) {
    const [query, setQuery] = useState("");
    const [tab, setTab] = useState<"unicode" | "server">("unicode");
    const q = query.trim().toLowerCase().replace(/:/g, "");
    const nitro = hasNitro();

    const unicode = React.useMemo(() => {
        try {
            return UnicodeEmojis.getCategories().flatMap(c => UnicodeEmojis.getByCategory(c) ?? []);
        } catch {
            return [];
        }
    }, []);

    const pasted = /\p{Extended_Pictographic}/u.test(query) ? query.trim() : "";

    const unicodeHits = (q ? unicode.filter(e => String(e.allNamesString ?? e.uniqueName ?? "").toLowerCase().includes(q)) : unicode).slice(0, 320);

    let serverCount = 0;
    const servers = tab !== "server" ? [] : (Object.entries(EmojiStore.getGuilds?.() ?? {}) as Array<[string, any]>)
        .map(([gid, g]) => {
            const list = (g?.emojis ?? []).filter((e: any) => e.available !== false && (!q || String(e.name).toLowerCase().includes(q)));
            const take = list.slice(0, Math.max(0, 320 - serverCount));
            serverCount += take.length;
            return { gid, name: (GuildStore.getGuild(gid) as any)?.name ?? "Serveur", emojis: take };
        })
        .filter(g => g.emojis.length);

    return (
        <div className="srot-picker">
            <div className="srot-picker-top">
                <input className="srot-input" aria-label="Rechercher un emoji" autoFocus
                    placeholder="Rechercher en anglais (heart, fire, joy) ou coller un emoji"
                    value={query} onChange={e => setQuery(e.currentTarget.value)} />
                <button type="button" className="srot-btn" onClick={() => onPick(null)}>Aucun</button>
                <button type="button" className="srot-btn ghost srot-icon-btn" aria-label="Fermer" onClick={onClose}><IconClose /></button>
            </div>
            {pasted && (
                <button type="button" className="srot-btn" onClick={() => onPick({ name: pasted, id: "0", animated: false })}>
                    Utiliser {pasted}
                </button>
            )}
            <div className="srot-tabs" role="group" aria-label="Type d'emoji">
                <button type="button" aria-pressed={tab === "unicode"} onClick={() => setTab("unicode")}>Emojis</button>
                <button type="button" aria-pressed={tab === "server"} onClick={() => setTab("server")}>Mes serveurs</button>
            </div>
            {tab === "server" && !nitro && (
                <p className="srot-hint">Sans Nitro, Discord retire les emojis de serveur d'un statut. Ils restent choisissables si tu as Nitro plus tard.</p>
            )}
            <div className="srot-grid">
                {tab === "unicode"
                    ? unicodeHits.map(e => {
                        const sur: string = e.surrogates;
                        return (
                            <button key={e.uniqueName ?? sur} type="button" title={`:${e.uniqueName ?? ""}:`} aria-label={e.uniqueName ?? sur}
                                onClick={() => onPick({ name: sur, id: "0", animated: false })}>
                                <EmojiView emoji={{ name: sur, id: "0", animated: false }} large />
                            </button>
                        );
                    })
                    : servers.flatMap(g => [
                        <h4 key={`h-${g.gid}`} className="srot-eyebrow srot-grid-label">{g.name}</h4>,
                        ...g.emojis.map((e: any) => (
                            <button key={e.id} type="button" title={`:${e.name}:`} aria-label={e.name}
                                className={cl(!nitro && "locked")}
                                onClick={() => onPick({ name: e.name, id: String(e.id), animated: !!e.animated })}>
                                <img src={`https://cdn.discordapp.com/emojis/${e.id}.${e.animated ? "gif" : "png"}?size=48`} alt="" />
                            </button>
                        ))
                    ])}
                {tab === "unicode" && !unicodeHits.length && <p className="srot-hint srot-grid-label">Aucun emoji trouvé.</p>}
                {tab === "server" && !servers.length && <p className="srot-hint srot-grid-label">Aucun emoji de serveur trouvé.</p>}
            </div>
        </div>
    );
}

function EntryRow({ entry, index, total, current, pickerOpen, onPicker, onChange }: {
    entry: Entry;
    index: number;
    total: number;
    current: boolean;
    pickerOpen: boolean;
    onPicker(open: boolean): void;
    onChange(): void;
}) {
    // Texte en cours de frappe : le résultat se met à jour en direct
    const [draft, setDraft] = useState<string | undefined>(undefined);
    const r = resolveText(draft ?? entry.text, true);
    const len = r.text.length;
    const locked = isCustomEmoji(entry.emoji) && !hasNitro();

    const refreshIfShown = () => {
        if (current && settings.store.running) tick(entry.id);
    };
    const move = (dir: -1 | 1) => {
        const list = getEntries();
        const j = index + dir;
        if (j < 0 || j >= list.length) return;
        list.splice(j, 0, list.splice(index, 1)[0]);
        onChange();
    };

    return (
        <div className={cl("srot-entry", current && "current", !entry.enabled && "off")}>
            <div className="srot-entry-main">
                <button type="button" className="srot-emoji-btn" aria-label="Choisir l'emoji" aria-expanded={pickerOpen}
                    title={locked ? "Emoji de serveur : Nitro requis dans un statut" : "Choisir l'emoji"}
                    onClick={() => onPicker(!pickerOpen)}>
                    {entry.emoji ? <EmojiView emoji={entry.emoji} large /> : <IconSmile />}
                    {locked && <span className="srot-lock"><IconLock /></span>}
                </button>
                <BlurInput label={`Texte du statut ${index + 1}`} placeholder="Texte du statut ({heure}, {spotify}...)"
                    initialValue={entry.text} maxLength={300} onDraft={setDraft}
                    onCommit={v => { entry.text = v; setDraft(undefined); onChange(); refreshIfShown(); }} />
                <button type="button" className="srot-btn ghost srot-icon-btn danger" aria-label={`Supprimer le statut ${index + 1}`}
                    onClick={() => {
                        const list = getEntries();
                        const i = list.findIndex(x => x.id === entry.id);
                        if (i !== -1) list.splice(i, 1);
                        onChange();
                    }}>
                    <IconTrash />
                </button>
            </div>
            {pickerOpen && (
                <EmojiPicker onClose={() => onPicker(false)}
                    onPick={e => { entry.emoji = e; onPicker(false); onChange(); refreshIfShown(); }} />
            )}
            <div className="srot-entry-meta">
                <Switch on={entry.enabled} label={`${entry.enabled ? "Désactiver" : "Activer"} le statut ${index + 1}`}
                    onToggle={() => { entry.enabled = !entry.enabled; onChange(); }} />
                <span className={cl("srot-entry-resolved", r.skip && "skip")}>
                    {r.skip ? `Passé pour l'instant : ${r.skip}` : r.text ? r.text : entry.emoji ? "(emoji seul)" : "(vide)"}
                </span>
                <span className={cl("srot-len", len > MAX_LEN && "over")}>{len}/{MAX_LEN}</span>
                <BlurInput label={`Durée du statut ${index + 1} en secondes`} mono className="srot-dur"
                    title="Durée d'affichage de ce statut (secondes ou m:ss). Vide = intervalle général."
                    placeholder="auto" initialValue={entry.duration ? String(entry.duration) : ""}
                    onCommit={v => { entry.duration = parseDuration(v); onChange(); }} />
                <button type="button" className="srot-btn srot-mini srot-icon-btn" aria-label="Monter" disabled={index === 0} onClick={() => move(-1)}><IconUp /></button>
                <button type="button" className="srot-btn srot-mini srot-icon-btn" aria-label="Descendre" disabled={index === total - 1} onClick={() => move(1)}><IconDown /></button>
                <button type="button" className="srot-btn srot-mini" disabled={!entry.enabled || !hasContent(entry)}
                    onClick={() => { showNow(entry.id); onChange(); }}>
                    <IconPlay /> Afficher
                </button>
            </div>
        </div>
    );
}

const INTERVALS: Array<[number, string]> = [[15, "15 s"], [30, "30 s"], [60, "1 min"], [300, "5 min"], [900, "15 min"]];

function Editor() {
    settings.use(["entries", "running", "interval", "shuffle", "restoreOnStop", "skipInvisible"]);
    const [, bump] = React.useReducer((x: number) => x + 1, 0);
    const [now, setNow] = useState(Date.now());
    const [picker, setPicker] = useState<string | null>(null);

    React.useEffect(() => {
        const t = setInterval(() => setNow(Date.now()), 1000);
        listeners.add(bump);
        return () => {
            clearInterval(t);
            listeners.delete(bump);
        };
    }, []);

    const entries = getEntries();
    const running = !!settings.store.running;
    const interval = intervalSec();
    const user: any = UserStore.getCurrentUser();
    const status = CustomStatusSetting.getSetting();
    const shown: Emoji | null = status?.emojiName
        ? { name: status.emojiName, id: String(status.emojiId ?? "0"), animated: false }
        : null;
    const next = running ? upcoming() : null;
    const nitro = hasNitro();
    const lockedCount = entries.filter(e => e.enabled && isCustomEmoji(e.emoji)).length;
    const notifyOn = (() => {
        try {
            return NotifyFriendsSetting.getSetting() !== false;
        } catch {
            return false;
        }
    })();
    const invisible = SelfPresenceStore.getStatus?.() === "invisible";
    const playable = entries.filter(e => e.enabled && hasContent(e)).length;

    return (
        <div className="srot">
            <header className="srot-head">
                <div className="srot-head-title">
                    <span className="srot-eyebrow">Statut personnalisé</span>
                    <h2 className="srot-title">StatusRotator</h2>
                </div>
                <div className="srot-head-actions">
                    <span className="srot-pill">
                        <span className={cl("srot-dot", running && "on")} />
                        {running ? (nextAt ? `Prochain dans ${fmtSec((nextAt - now) / 1000)}` : "En cours") : "En pause"}
                    </span>
                    <button type="button" className="srot-btn" disabled={!running || !playable} onClick={() => { tick(); bump(); }}>
                        <IconSkip /> Suivant
                    </button>
                    <button type="button" className="srot-btn primary" disabled={!running && !playable}
                        onClick={() => { running ? pause() : play(); bump(); }}>
                        {running ? <><IconPause /> Pause</> : <><IconPlay /> Lancer</>}
                    </button>
                </div>
            </header>

            {notifyOn && (
                <Warn>
                    <span>Tes amis peuvent recevoir une notification à chaque changement de statut (réglage Discord activé par défaut).</span>
                    <button type="button" className="srot-btn srot-mini"
                        onClick={() => {
                            Promise.resolve(NotifyFriendsSetting.updateSetting(false))
                                .then(() => showToast({ text: "Notifications de statut coupées pour tes amis.", variant: "success" }))
                                .catch(() => showToast({ text: "Impossible de changer ce réglage.", variant: "critical" }));
                            setTimeout(bump, 300);
                        }}>
                        Couper ces notifications
                    </button>
                </Warn>
            )}
            {lockedCount > 0 && !nitro && (
                <Warn>Sans Nitro, Discord retire les emojis de serveur d'un statut ({lockedCount} statut{lockedCount > 1 ? "s" : ""} concerné{lockedCount > 1 ? "s" : ""}, marqués d'un cadenas). Choisis plutôt un emoji normal.</Warn>
            )}
            {running && invisible && settings.store.skipInvisible && (
                <Warn>Tu es en invisible : personne ne voit ton statut, rien n'est envoyé. La rotation reprend dès que tu repasses en ligne.</Warn>
            )}

            <section className="srot-preview" aria-label="Aperçu">
                <div className="srot-preview-head">
                    <h3 className="srot-eyebrow">Ce que voient les autres</h3>
                </div>
                <div className="srot-member">
                    {user?.getAvatarURL && <img className="srot-avatar" src={user.getAvatarURL(undefined, 80)} alt="" />}
                    <div className="srot-member-text">
                        <span className="srot-member-name">{user?.globalName ?? user?.username ?? "Toi"}</span>
                        <span className="srot-status-line">
                            <EmojiView emoji={shown} />
                            <span>{status?.text || (shown ? "" : "Aucun statut")}</span>
                        </span>
                    </div>
                </div>
                {running && (
                    <span className="srot-next">
                        <span className="srot-eyebrow">Ensuite</span>
                        {settings.store.shuffle
                            ? <span>un statut au hasard</span>
                            : next
                                ? <><EmojiView emoji={next.emoji} /><span>{resolveText(next.text, true).text || "(emoji seul)"}</span></>
                                : <span>rien à afficher</span>}
                    </span>
                )}
            </section>

            <section className="srot-section">
                <div className="srot-section-head">
                    <h3 className="srot-eyebrow">Statuts</h3>
                    <span className="srot-count">{entries.length} / {MAX_ENTRIES}</span>
                </div>
                {entries.length > 0
                    ? (
                        <div className="srot-list">
                            {entries.map((e, i) => (
                                <EntryRow key={e.id} entry={e} index={i} total={entries.length}
                                    current={running && e.id === currentId}
                                    pickerOpen={picker === e.id}
                                    onPicker={open => setPicker(open ? e.id : null)}
                                    onChange={bump} />
                            ))}
                        </div>
                    )
                    : <p className="srot-hint">Aucun statut. Ajoute-en un pour commencer.</p>}
                <div>
                    <button type="button" className="srot-btn ghost" disabled={entries.length >= MAX_ENTRIES}
                        onClick={() => {
                            const e = makeEntry();
                            getEntries().push(e);
                            setPicker(null);
                            bump();
                        }}>
                        <IconPlus /> Ajouter un statut
                    </button>
                </div>
                <p className="srot-hint">Le texte s'enregistre en quittant le champ (ou Entrée). Durée vide = intervalle général. Un statut dont une variable est vide ({"{spotify}"} sans musique...) est passé.</p>
            </section>

            <section className="srot-section">
                <h3 className="srot-eyebrow">Rotation</h3>
                <div className="srot-interval">
                    <div className="srot-seg" role="group" aria-label="Intervalle">
                        {INTERVALS.map(([sec, label]) => (
                            <button key={sec} type="button" aria-pressed={interval === sec}
                                onClick={() => { settings.store.interval = sec; reschedule(); bump(); }}>
                                {label}
                            </button>
                        ))}
                    </div>
                    <BlurInput label="Intervalle en secondes" mono placeholder="secondes"
                        initialValue={String(interval)}
                        onCommit={v => { settings.store.interval = parseDuration(v) || 60; reschedule(); bump(); }} />
                </div>
                <div className="srot-seg" role="group" aria-label="Ordre">
                    <button type="button" aria-pressed={!settings.store.shuffle} onClick={() => { settings.store.shuffle = false; bump(); }}>Dans l'ordre</button>
                    <button type="button" aria-pressed={!!settings.store.shuffle} onClick={() => { settings.store.shuffle = true; bump(); }}>Au hasard</button>
                </div>
                <p className="srot-hint">{MIN_INTERVAL} s minimum. Discord envoie chaque changement tout de suite : trop court, tu risques d'être limité.</p>
                <div className="srot-toggle-row">
                    <span>
                        <span>Remettre mon statut d'origine à la pause</span>
                        <span className="srot-hint">Celui que tu avais avant de lancer la rotation.</span>
                    </span>
                    <Switch on={!!settings.store.restoreOnStop} label="Remettre mon statut d'origine à la pause"
                        onToggle={() => { settings.store.restoreOnStop = !settings.store.restoreOnStop; bump(); }} />
                </div>
                <div className="srot-toggle-row">
                    <span>
                        <span>Ne rien envoyer en invisible</span>
                        <span className="srot-hint">Personne ne voit ton statut quand tu es invisible.</span>
                    </span>
                    <Switch on={!!settings.store.skipInvisible} label="Ne rien envoyer en invisible"
                        onToggle={() => { settings.store.skipInvisible = !settings.store.skipInvisible; bump(); }} />
                </div>
            </section>

            <details className="srot-section">
                <summary className="srot-section-head" style={{ cursor: "pointer", listStyle: "none" }}>
                    <h3 className="srot-eyebrow">Variables</h3>
                    <IconChevron />
                </summary>
                <p className="srot-hint">Clique une variable pour la copier, puis colle-la dans un statut.</p>
                <div className="srot-vars">
                    {VARIABLES.map(v => (
                        <button key={v.code} type="button" className="srot-var"
                            onClick={() => {
                                navigator.clipboard.writeText(v.code)
                                    .then(() => showToast({ text: `Copié : ${v.code}`, variant: "success" }))
                                    .catch(() => { });
                            }}>
                            <code>{v.code}</code>
                            <span>{v.label}</span>
                        </button>
                    ))}
                </div>
            </details>
        </div>
    );
}

export default definePlugin({
    name: "StatusRotator",
    description: "Statut personnalisé rotatif : emojis, variables (heure, Spotify, jeu...), durée par statut, ordre ou hasard.",
    authors: [{ name: "nams", id: 0n }],
    dependencies: ["UserSettingsAPI"],
    managedStyle,
    settings,

    flux: {
        // Au démarrage de Discord, les réglages ne sont prêts qu'ici
        CONNECTION_OPEN() {
            if (settings.store.running && !timer) begin();
        }
    },

    start() {
        getEntries();
        begin();
    },

    stop() {
        clearTimeout(timer);
        timer = undefined;
        nextAt = 0;
        // Le plugin s'arrête mais la rotation reste « active » pour la suite
        if (settings.store.running && settings.store.restoreOnStop) restoreOriginal();
    }
});
