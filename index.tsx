/*
 * StatusRotator — Vencord userplugin
 * Fait tourner le statut personnalisé : liste de statuts (une ligne = un
 * emoji choisi au clic + un texte avec placeholders dynamiques),
 * intervalle réglable entre chaque changement.
 */

import { definePluginSettings } from "@api/Settings";
import { getUserSettingLazy } from "@api/UserSettings";
import { ModalContent, ModalHeader, ModalRoot, ModalSize, openModal } from "@utils/modal";
import definePlugin, { OptionType } from "@utils/types";
import { findStoreLazy } from "@webpack";
import { Button, Forms, GuildStore, React, TextInput, useState } from "@webpack/common";

const CustomStatusSetting = getUserSettingLazy<any>("status", "customStatus")!;
const EmojiStore = findStoreLazy("EmojiStore");

// Limite Discord du statut personnalisé
const MAX_STATUS_LENGTH = 128;

interface Entry {
    id: string;
    emojiName: string;
    emojiId: string;
    animated?: boolean;
    text: string;
}

const makeEntry = (partial: Partial<Entry> = {}): Entry => ({
    id: crypto.randomUUID(),
    emojiName: "",
    emojiId: "0",
    animated: false,
    text: "",
    ...partial
});

const makeDefaultEntries = () => [
    makeEntry({ emojiName: "🕒", text: "{heure}" }),
    makeEntry({ emojiName: "📅", text: "{datefull}" })
];

/* ---------- Sélecteur d'emojis ---------- */

interface PickedEmoji { name: string; id: string; animated?: boolean; }

function EmojiPickerModal({ modalProps, onPick }: { modalProps: any; onPick: (e: PickedEmoji) => void; }) {
    const [query, setQuery] = useState("");
    const [unicode, setUnicode] = useState("");
    const q = query.toLowerCase();

    const guilds = Object.entries(EmojiStore.getGuilds() ?? {}) as [string, any][];

    const pick = (e: PickedEmoji) => {
        onPick(e);
        modalProps.onClose();
    };

    return (
        <ModalRoot {...modalProps} size={ModalSize.MEDIUM}>
            <ModalHeader>
                <TextInput
                    placeholder="Rechercher un emoji de serveur…"
                    value={query}
                    onChange={setQuery}
                    autoFocus
                    style={{ width: "100%" }}
                />
            </ModalHeader>
            <ModalContent>
                <div style={{ padding: "8px 0" }}>
                    <div style={{ display: "flex", gap: 6, marginBottom: 12, alignItems: "center" }}>
                        <div style={{ flexGrow: 1 }}>
                            <TextInput
                                placeholder="Ou colle un emoji normal (🕒)…"
                                value={unicode}
                                onChange={setUnicode}
                            />
                        </div>
                        <Button
                            size={Button.Sizes.SMALL}
                            disabled={!unicode.trim()}
                            onClick={() => pick({ name: unicode.trim(), id: "0" })}
                        >
                            Utiliser
                        </Button>
                        <Button
                            size={Button.Sizes.SMALL}
                            color={Button.Colors.PRIMARY}
                            onClick={() => pick({ name: "", id: "0" })}
                        >
                            Aucun emoji
                        </Button>
                    </div>
                    {guilds.map(([guildId, g]) => {
                        const emojis = (g?.emojis ?? []).filter(
                            (e: any) => e.available !== false && (!q || e.name.toLowerCase().includes(q))
                        );
                        if (!emojis.length) return null;
                        return (
                            <div key={guildId} style={{ marginBottom: 12 }}>
                                <Forms.FormTitle>
                                    {GuildStore.getGuild(guildId)?.name ?? "Serveur inconnu"}
                                </Forms.FormTitle>
                                <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                                    {emojis.map((e: any) => (
                                        <img
                                            key={e.id}
                                            src={`https://cdn.discordapp.com/emojis/${e.id}.${e.animated ? "gif" : "png"}?size=32`}
                                            width={32}
                                            height={32}
                                            title={`:${e.name}:`}
                                            style={{ cursor: "pointer", borderRadius: 4 }}
                                            onClick={() => pick({ name: e.name, id: e.id, animated: e.animated })}
                                        />
                                    ))}
                                </div>
                            </div>
                        );
                    })}
                </div>
            </ModalContent>
        </ModalRoot>
    );
}

/* ---------- Réglages ---------- */

// Migration / normalisation : ancienne clé "statuses" (zone texte) →
// entrées structurées, et ajout d'un id aux entrées qui n'en ont pas.
function migrateOldStatuses() {
    const store: any = settings.store;

    for (const e of store.entries ?? []) {
        if (!e.id) e.id = crypto.randomUUID();
    }

    if ((store.entries ?? []).length) return;
    const old: string | undefined = store.statuses;
    if (!old) return;

    const entries: Entry[] = [];
    for (const line of old.split("\n").map((l: string) => l.trim()).filter(Boolean)) {
        let emojiName = "", emojiId = "0", animated = false, text = line;
        const m = line.match(/^<(a?):([\w~]+):(\d+)>\s*\|?\s*(.*)$/);
        if (m) {
            animated = m[1] === "a";
            emojiName = m[2];
            emojiId = m[3];
            text = m[4];
        } else {
            const p = line.split("|");
            if (p.length >= 2) {
                emojiName = p[0].trim();
                text = p.slice(1).join("|").trim();
            }
        }
        entries.push(makeEntry({ emojiName, emojiId, animated, text }));
    }
    if (entries.length) store.entries = entries;
}

// Saisie fluide : état local, commit au blur (pattern textReplace)
function TextEntryInput({ initialValue, onChange }: { initialValue: string; onChange(value: string): void; }) {
    const [value, setValue] = useState(initialValue);
    return (
        <TextInput
            placeholder="Texte du statut ({heure}, {datefull}…)"
            value={value}
            onChange={(v: string) => setValue(v.slice(0, MAX_STATUS_LENGTH))}
            maxLength={MAX_STATUS_LENGTH}
            spellCheck={false}
            onBlur={() => value !== initialValue && setTimeout(() => onChange(value), 0)}
        />
    );
}

const microLabel: React.CSSProperties = {
    fontSize: 11,
    fontWeight: 700,
    textTransform: "uppercase",
    letterSpacing: ".4px",
    color: "var(--header-secondary)"
};

const ACCENT = "#5865F2";
const VARIABLES: Array<[string, string]> = [
    ["{heure}", "13:14:14"],
    ["{jour}", "jeudi"],
    ["{date}", "17/07/2026"],
    ["{dateheure}", "17/07/2026 13:14:14"],
    ["{datefull}", "jeudi 17 juillet 2026"],
    ["{annee}", "2026"]
];

function EntriesEditor() {
    // entries vient d'une option CUSTOM : settings.use garantit le
    // re-render à chaque mutation, même déclenchée depuis le modal.
    const { entries, running } = settings.use(["entries", "running"]);
    const forceUpdate = React.useReducer((x: number) => x + 1, 0)[1];
    React.useEffect(() => migrateOldStatuses(), []);

    const pickEmoji = (i: number) =>
        openModal(mp => (
            <EmojiPickerModal
                modalProps={mp}
                onPick={p => {
                    entries[i].emojiName = p.name;
                    entries[i].emojiId = p.id;
                    entries[i].animated = p.animated ?? false;
                    forceUpdate();
                }}
            />
        ));

    const move = (i: number, dir: -1 | 1) => {
        const j = i + dir;
        if (j < 0 || j >= entries.length) return;
        entries.splice(j, 0, entries.splice(i, 1)[0]);
        forceUpdate();
    };

    const reorderBtn = (label: string, disabled: boolean, onClick: () => void) => (
        <Button
            size={Button.Sizes.MIN}
            look={Button.Looks.BLANK}
            color={Button.Colors.PRIMARY}
            style={{ height: 15, minWidth: 20, padding: 0, opacity: disabled ? 0.25 : 0.7, lineHeight: "15px" }}
            disabled={disabled}
            onClick={onClick}
        >
            {label}
        </Button>
    );

    return (
        <div>
            <Forms.FormTitle tag="h3" style={{ marginBottom: 2 }}>Statuts rotatifs</Forms.FormTitle>
            <Forms.FormText style={{ color: "var(--text-muted)", marginBottom: 12 }}>
                Ton statut personnalisé change tout seul dans l'ordre de la liste.
            </Forms.FormText>

            {/* Bannière d'état + contrôles */}
            <div
                style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "8px 12px",
                    borderRadius: 8,
                    marginBottom: 14,
                    background: running ? "rgba(59,165,92,.10)" : "var(--background-secondary)",
                    border: `1px solid ${running ? "#3ba55c" : "var(--background-modifier-accent)"}`
                }}
            >
                <span style={{ width: 9, height: 9, borderRadius: "50%", background: running ? "#3ba55c" : "var(--text-muted)" }} />
                <span style={{ fontSize: 13, fontWeight: 600, color: running ? "#3ba55c" : "var(--text-muted)" }}>
                    {running ? "Rotation active" : "Rotation arrêtée"}
                </span>
                <div style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                    <Button size={Button.Sizes.SMALL} color={Button.Colors.GREEN} disabled={!!running} onClick={() => { startRotation(); forceUpdate(); }}>▶ Lancer</Button>
                    <Button size={Button.Sizes.SMALL} color={Button.Colors.RED} disabled={!running} onClick={() => { stopRotation(); forceUpdate(); }}>■ Stopper</Button>
                </div>
            </div>

            <div style={{ ...microLabel, marginBottom: 8 }}>Liste des statuts</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
                {entries.map((en: Entry, i: number) => (
                    <div
                        key={en.id ?? i}
                        style={{
                            display: "flex",
                            gap: 8,
                            alignItems: "center",
                            background: "var(--background-secondary)",
                            border: "1px solid var(--background-modifier-accent)",
                            borderLeft: `3px solid ${ACCENT}`,
                            borderRadius: 8,
                            padding: "8px 10px"
                        }}
                    >
                        <span style={{ fontSize: 11, color: "var(--text-muted)", minWidth: 16, textAlign: "center" }}>{i + 1}</span>
                        <Button
                            size={Button.Sizes.SMALL}
                            look={Button.Looks.OUTLINED}
                            color={Button.Colors.PRIMARY}
                            style={{ minWidth: 40, height: 36 }}
                            onClick={() => pickEmoji(i)}
                        >
                            {en.emojiId !== "0" ? (
                                <img
                                    src={`https://cdn.discordapp.com/emojis/${en.emojiId}.${en.animated ? "gif" : "png"}?size=24`}
                                    width={22}
                                    height={22}
                                    style={{ verticalAlign: "middle" }}
                                    alt={en.emojiName}
                                />
                            ) : (en.emojiName || "🙂")}
                        </Button>
                        <div style={{ flexGrow: 1 }}>
                            <TextEntryInput
                                initialValue={en.text}
                                onChange={v => { entries[i].text = v; }}
                            />
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                            {reorderBtn("▲", i === 0, () => move(i, -1))}
                            {reorderBtn("▼", i === entries.length - 1, () => move(i, 1))}
                        </div>
                        <Button
                            size={Button.Sizes.SMALL}
                            color={Button.Colors.RED}
                            look={Button.Looks.OUTLINED}
                            style={{ minWidth: 34, height: 36 }}
                            onClick={() => { entries.splice(i, 1); forceUpdate(); }}
                        >
                            ✕
                        </Button>
                    </div>
                ))}
            </div>
            <Button
                size={Button.Sizes.SMALL}
                look={Button.Looks.OUTLINED}
                color={Button.Colors.BRAND}
                onClick={() => { entries.push(makeEntry()); forceUpdate(); }}
            >
                + Ajouter un statut
            </Button>

            <div
                style={{
                    marginTop: 14,
                    background: "var(--background-secondary-alt, var(--background-secondary))",
                    borderRadius: 8,
                    padding: "12px 14px",
                    fontSize: 12,
                    color: "var(--text-muted)",
                    lineHeight: 1.5
                }}
            >
                <div style={{ ...microLabel, marginBottom: 6 }}>Aide</div>
                <div>• Clique le bouton emoji pour en choisir un (serveur ou normal).</div>
                <div>• Le texte se sauvegarde en cliquant hors du champ.</div>
                <div style={{ ...microLabel, margin: "10px 0 6px" }}>Variables</div>
                <div style={{ display: "grid", gridTemplateColumns: "max-content 1fr", columnGap: 12, rowGap: 3 }}>
                    {VARIABLES.map(([k, v]) => (
                        <React.Fragment key={k}>
                            <code style={{ color: "var(--text-normal)" }}>{k}</code>
                            <span>{v}</span>
                        </React.Fragment>
                    ))}
                </div>
            </div>
        </div>
    );
}

const settings = definePluginSettings({
    editor: {
        type: OptionType.COMPONENT,
        description: "Liste des statuts",
        component: () => <EntriesEditor />
    },
    entries: {
        type: OptionType.CUSTOM,
        default: makeDefaultEntries()
    },
    running: {
        type: OptionType.CUSTOM,
        default: true
    },
    interval: {
        type: OptionType.SLIDER,
        description: "Secondes entre chaque changement de statut",
        markers: [10, 30, 60, 120, 300, 600],
        default: 60,
        stickToMarkers: false,
        onChange: (v: number) => {
            const rounded = Math.round(v);
            if (settings.store.interval !== rounded) settings.store.interval = rounded;
            if (settings.store.running) restartTimer();
        }
    },
    shuffle: {
        type: OptionType.BOOLEAN,
        description: "Ordre aléatoire",
        default: false
    },
    restoreOnStop: {
        type: OptionType.BOOLEAN,
        description: "Restaurer le statut d'origine quand le plugin s'arrête",
        default: true
    }
});

/* ---------- Rotation ---------- */

function resolvePlaceholders(s: string): string {
    const now = new Date();
    return s
        .replace(/\{heure\}/g, now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }))
        .replace(/\{jour\}/g, now.toLocaleDateString([], { weekday: "long" }))
        .replace(/\{datefull\}/g, now.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: "numeric" }))
        .replace(/\{dateheure\}/g, `${now.toLocaleDateString()} ${now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`)
        .replace(/\{date\}/g, now.toLocaleDateString())
        .replace(/\{annee\}/g, String(now.getFullYear()));
}

// Écrit via le proto officiel — même canal que le menu statut de Discord
function setCustomStatus(text: string, emojiName: string, emojiId: string) {
    try {
        CustomStatusSetting.updateSetting({
            text,
            emojiId: emojiId !== "0" ? emojiId : "0",
            emojiName,
            expiresAtMs: "0"
        });
    } catch (e) {
        console.error("[StatusRotator] set status", e);
    }
}

let timer: ReturnType<typeof setInterval> | null = null;
let index = -1;
let previousStatus: any = null;

function tick() {
    const list = (settings.store.entries ?? []).filter((e: Entry) => e.text || e.emojiName);
    if (!list.length) return;
    index = settings.store.shuffle
        ? Math.floor(Math.random() * list.length)
        : (index + 1) % list.length;
    const en = list[index];
    // Coupe à 128 même après résolution des placeholders (limite Discord)
    setCustomStatus(resolvePlaceholders(en.text ?? "").slice(0, MAX_STATUS_LENGTH), en.emojiName, en.emojiId);
}

function restartTimer() {
    if (timer) clearInterval(timer);
    timer = setInterval(tick, Math.max(10, Math.round(settings.store.interval)) * 1000);
}

function startRotation() {
    settings.store.running = true;
    index = -1;
    tick();
    restartTimer();
}

function stopRotation() {
    settings.store.running = false;
    if (timer) clearInterval(timer);
    timer = null;
}

export default definePlugin({
    name: "StatusRotator",
    description: "Statut personnalisé rotatif : heure, date, textes à toi, emojis au clic, intervalle réglable.",
    authors: [{ name: "nams", id: 0n }],
    dependencies: ["UserSettingsAPI"],
    settings,

    start() {
        migrateOldStatuses();
        previousStatus = CustomStatusSetting.getSetting();
        if (settings.store.running ?? true) {
            index = -1;
            tick();
            restartTimer();
        }
    },

    stop() {
        if (timer) clearInterval(timer);
        timer = null;
        if (settings.store.restoreOnStop) {
            try {
                CustomStatusSetting.updateSetting(previousStatus ?? {
                    text: "", emojiId: "0", emojiName: "", expiresAtMs: "0"
                });
            } catch (e) {
                console.error("[StatusRotator] restore", e);
            }
        }
    }
});
