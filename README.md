# Mogillion

The daily looksmaxxing trivia game. Live at https://mogillion.pages.dev

- `public/` is the website (the game is `public/index.html`).
- `functions/api/` is the small server that counts answers for crowd rarity, using a Cloudflare D1 database bound as `DB`.
- `lib/dict.js` is the list of accepted answers the server checks against. It is generated from the game page.

Hosted on Cloudflare Pages: no build command, output directory `public`.
