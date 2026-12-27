# Perihelion

A buyer commits cash before a borrower takes out a loan. The landing page leads with that sequence. The console keeps the active network, role and contract state close to each action.

## Identity

The mark is a vermilion disc crossed by a tilted orbit. Use the same SVG for the favicon and both headers. The name beside it supplies its accessible label. The landing illustration enlarges that geometry into a solar disc, fine elliptical lines and a dark body passing in front of the sun. It is decorative and encodes no market data. Below it, a smaller vermilion disc is the buyer's cash. Three pictures show the shares, the cash and the lender at each step, and in the last one the disc has moved to the lender. The numbered captions carry the whole meaning as text; the drawing is hidden from screen readers and shows no market data.

## Palette

| Use | Value |
| --- | --- |
| Paper and raised console surfaces | #faf9f5 and #ffffff |
| Primary ink and dark market surfaces | #201e1b |
| Secondary text | #605b54 on landing, #69635c in the console |
| Dividers | #dcd8cf on landing, #e6e3dc in the console |
| Primary action and hover | #be3516 and #93290f in the console, #96270e on landing hover |
| Selected control surface | #ffede6 |
| GATED, NOTE and USDC | #805009, #275b94 and #176444 |
| Rejection or auction warning | #9b2534 |

Name every status in text. Keep colored asset amounts next to their units. Reserve the darkest surfaces for the market summary, launch status and title verdicts.

## Type and space

Self-host the Latin WOFF2 faces from Fontsource. DM Sans carries the wordmark, variable-weight headings, controls and tabular figures. IBM Plex Mono is for addresses, contract methods, test names and measured data. Both licenses ship in `/assets/font-licenses.txt`.

- Landing headings use 550 weight with up to 0.04 em of negative tracking. The landing heading caps at 4.4 rem, other opening headings at 4.95 rem. Keep the introduction at 46 ch or less.
- The landing column tops out at 1240 px. Use broad section breaks of 64 to 132 px and thin rules between proof rows. At 740 px the illustration follows the copy, the three pictures stack and each caption sits above its picture.
- The console fits a 1376 px shell with 32 px desktop gutters, 18 px gaps and a 14 px base size. Below 761 px the gutters and gaps are 14 px. Panels use 14 or 16 px corners. Controls use smaller corners.
- The loans tab opens with the public loans, drawn from the committed records before any chain read: a list of plain names beside the selected loan's steps, the frozen loan first. The role section follows at full width, with the account on the left and the actions in two columns. At 900 px and below the story sits under the list and picking a loan moves focus to it.
- In the loan detail panel, switch from four figures across to two when the content width is at most 700 px. Size numbers against their cells so accrued interest stays readable. Preserve the precision returned by the existing amount formatter.

## Components and states

`/app` is the borrow page: one practice loan with one filled button that is always the next step of the story (borrow, freeze, let the buyer's cash pay), in the same shell and styles as `/try`. The console is at `/app?view=console`, linked from the footer and the borrow page's options. Its brand returns home. In the console, keep the network switch, loan and title tabs, role selector, signer desk and receipts in the same workflow. The network switch and tabs use text and pressed or current state. Preserve the skip link and visible focus outlines.

The landing page requests unsigned simulations for the reserve list and oracle data. Its build uses the same clients as the preview. Rebuild when deployment IDs or the RPC endpoint change. Show unavailable values when reads fail. Label mock prices, the reserve timelock and the later market deployment separately. Each guarantee links to a named gate test.

## Motion

The foreground body approaches over 1.8 seconds and continues around the sun. The cash moves to the lender once when the landing page opens. See [the motion brief](MOTION.md) for timing, console feedback and the static version.
