# AI 分身工作台 (`@oxmumu3/dsh-agent-twin`) Design Contract (`DESIGN.md`)

> Single source of truth for `src-client/*`. Read before modifying scenes, drawers, modals, or tool cards.

## 1. Visual Identity & Mode
- **Surface Mode**: `Operate` (Editorial warm paper `#f6f5f0` + Sage green ink `#245947` / dark `#58b489`, Newsreader/Songti serif accents + `1.5px`/`2px` hairline rules).
- **Typography Scale Guard**: Strictly `rem` / `clamp()` sizing enforced by `scripts/check-client.cjs`; never regress back to raw `px` font sizes.

## 2. Locked Tokens (`No Raw Hex Outside src-client/styles.js`)
- **Token Source**: `src-client/styles.js` (`CLIENT_CSS`).
- **Core Variables**: `--bg`, `--surface`, `--surface-subtle`, `--paper-inset`, `--ink`, `--text`, `--text-secondary`, `--text-muted`, `--line`, `--line-strong`, `--accent` (`#245947`), `--accent-soft`, `--accent-line`, `--amber`, `--danger`, `--twin-bubble-bg`, `--draft-bubble-bg`, `--dsw-alias-*`.
- **Rule**: No raw hex literals or inline styling hacks in `index.js`, `scenes.js`, `modals.js`, or `toolviews.js`; extend classes in `styles.js` using `--*` variables.

## 3. Typography & CJK Floor
- **Fonts**: `--font-serif` (`Newsreader` / `Songti SC`) for greeting and editorial headlines; `--font-sans` (`--dsw-font-family`, `PingFang SC`) with `tabular-nums` for status and counts; `--font-mono` strictly for technical trace/payload views (`TraceModal`).
- **CJK Floor**: Clean `line-height >= 1.55`, zero uppercase CJK labels (`S1`), zero contradictory onboarding promises (`30s` vs `3min`).

## 4. Existing Component Inventory (`Reuse First — Do Not Reinvent`)
| Surface / Role | Existing Component / Function | Source File | Allowed Extension |
| :--- | :--- | :--- | :--- |
| **Root & Workbench** | `TwinWorkbenchRoot`, `Workbench`, `ExtractLiveBanner` | `src-client/index.js`, `scenes.js` | Top-level scene slots only |
| **Core Scenes** | `OnboardScene`, `DeskScene`, `PeopleScene`, `CapsScene` | `src-client/scenes.js` | Inline profile & sandboxes |
| **Drawers & Modals** | `PersonDrawer`, `TraceModal`, `PersonModal`, `InviteModal`, `ChannelConfigModal`, `CallerPreviewModal`, `ProfileEditModal`, `ProjectSelectModal`, `HandoffModal` | `src-client/modals.js` | Native `<dialog>` + drawer |
| **Host Tool Views** | `CardShell`, `TwinStatusToolView`, `TwinPublishToolView`, `TwinGrantToolView`, `ApprovalCardItem`, `TwinInboxToolView` | `src-client/toolviews.js` | Reuse `CardShell` |
| **Quiet Colophon** | `.tw-colophon*` footer | `src-client/index.js`, `styles.js` | Repo / Releases / Issues |

## 5. Do / Don't & Guardrails
- **Do**: Keep quiet onboarding & sandbox testing copy honest; keep `check-client.cjs` 100% green.
- **Don't**: Never leak `不设任何收费墙` / `兑换码` / competitor pitches in UI (`S2`); never repeat >=3 identical static `[已装机]` pills (`UI-C2-ZERO-ENTROPY`).

```json design-guard
{
  "version": 1,
  "project": "dsh-agent-twin",
  "tokenFiles": ["src-client/styles.js"],
  "forbidRawHex": {
    "enabled": true,
    "severity": "Medium",
    "excludeFiles": ["client.js", "test/**", "dist/**", "icon.svg"],
    "allowPatterns": ["transparent", "currentColor", "h\\('rect',.*fill:\\s*'#(?:111827|ffffff)'"]
  },
  "forbidPatterns": [
    {
      "id": "AT-GUARD-01",
      "smell": "S2",
      "severity": "High",
      "pattern": "为什么不用|收费墙|兑换码",
      "flags": "g",
      "message": "Avoid PRD/competitor pitch phrasing in twin workbench copy"
    },
    {
      "id": "AT-GUARD-02",
      "smell": "S1",
      "severity": "High",
      "pattern": "text-transform:\\s*uppercase",
      "flags": "i",
      "message": "Avoid uppercase transforms on CJK UI labels"
    }
  ]
}
```
