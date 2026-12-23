# Accessibility checks (increment 22)

`tests/e2e/accessibility.spec.ts` runs axe (`@axe-core/playwright` 4.14.1, a dev-only dependency) against the studio in CI. It checks WCAG 2.1 levels A and AA plus axe's best-practice rules, on:

- every screen: project list, project overview, screenplay, shots, timeline, renders;
- the states people reach by doing something: the screenplay editor open, with a mistake shown, and with the removal question; the shot form open, with a mistake shown, and the add-a-shot form; the timeline editor open and with the removal question.

Two further checks are written by hand because a scan cannot see them: the keyboard's first stop is "Skip to main content" and it works, and every button and link reached by Tab shows a focus ring of at least 2 px.

## What it found, and what changed

| Found | Fix |
|---|---|
| Caption clips on the timeline were white on `#a8802b`, contrast 3.6 to 1 (needs 4.5 to 1). | Caption colour is now `#8a6a1a`, 5.1 to 1. Every track colour now has at least 4.5 to 1 with white text (the lowest is voice, 4.5). |
| The project overview jumped from a level 1 heading to level 3 ("Versions"). | It is now level 2. |

Each check was shown to fail with the old value.

## What the scan cannot tell you

An automated scan finds only some of the problems a person using a screen reader or keyboard would meet. It cannot judge:

- whether the reading order, labels and wording make sense;
- whether a task can be finished with a screen reader (nobody has tried);
- zoom to 200 and 400 per cent, text spacing, or high-contrast mode;
- video, audio and captions on the player (it plays only placeholder media today);
- the timeline as a picture: its clips are described in words in a table, but nobody who cannot see has judged whether that is enough.

Scans run with reduced motion switched on. The buttons fade when they go between ready and busy, and a scan that lands halfway through the fade sees a colour nobody sees. The colours are the same.

**This is evidence that the studio passes an automated scan. It is not an accessibility audit and it does not meet the plan's bar for one.** Real certification needs a person using a screen reader and a keyboard alone on the editing tasks.
