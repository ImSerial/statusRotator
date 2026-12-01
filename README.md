# StatusRotator

Userplugin Vencord / Equicord : ton statut personnalisé change tout seul, avec tes emojis, tes textes et des variables (heure, musique, jeu...).

## Fonctions

- Liste de statuts (50 max) : emoji + texte, activables un par un, réordonnables.
- Sélecteur d'emoji intégré : tous les emojis normaux (recherche comme dans Discord) et ceux de tes serveurs.
- Durée par statut, ou un intervalle général (15 s, 30 s, 1 min, 5 min, 15 min ou au choix).
- Dans l'ordre ou au hasard. Boutons Lancer / Pause / Suivant, et « Afficher » pour mettre un statut tout de suite.
- Aperçu « Ce que voient les autres » et le statut suivant.
- Remet ton statut d'origine à la pause (option).
- N'envoie rien quand tu es invisible (option).

## Variables

| Variable | Donne |
| --- | --- |
| `{heure}` / `{heure_s}` | 14:32 / 14:32:05 |
| `{jour}` `{date}` `{datefull}` `{mois}` `{annee}` | la date sous plusieurs formes |
| `{jours:25/12}` | jours restants avant une date |
| `{spotify}` | musique en cours (sinon le statut est passé) |
| `{jeu}` | jeu en cours (sinon le statut est passé) |
| `{amis}` `{serveurs}` | nombre d'amis / de serveurs |
| `{choix:a\|b\|c}` | un au hasard dans la liste |

## Installation

1. Copie le dossier `statusRotator` (avec `index.tsx` et `styles.css`) dans `src/userplugins/` de ton clone Vencord ou Equicord.
2. Lance `pnpm build`, puis redémarre Discord.
3. Active StatusRotator dans les réglages des plugins.

## Bon à savoir

- Discord envoie chaque changement de statut tout de suite : 10 s minimum entre deux statuts, et plus c'est long, mieux c'est.
- Par défaut, Discord peut prévenir tes amis à chaque changement de statut. Le plugin le signale et te propose de couper ces notifications.
- Sans Nitro, Discord retire les emojis de serveur d'un statut : prends des emojis normaux.
- Texte limité à 128 caractères (le compteur tient compte des variables).
