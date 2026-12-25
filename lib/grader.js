// ---------------------------------------------------------------------------
// A way in for Project Rank's AI reviewer, which can't use Google sign-in.
// /grader takes the class key (CLASS_KEY, a server setting) and signs the visitor
// in as one fixed test account, "AI Grader", with an ordinary customer's rights.
//
// Two test aids, both labelled as such on the page:
//   - test credit, topped up at each sign-in, so a book and a printed copy can be
//     bought without typing a test card (adding money through Stripe still works);
//   - a sample photo of a child who doesn't exist, for a reviewer with no photo.
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import express from "express";
import * as db from "./db.js";
import { log } from "./log.js";
import { withMeter } from "./cost.js";
import { generateImage, normalizePhoto, makeThumb, BOOK_MODEL } from "./images.js";

export const GRADER_ID = db.GRADER_ID;
// High enough never to get in a reviewer's way. It only stops a runaway script: pictures cost real money.
export const GRADER_BOOKS_PER_DAY = Number(process.env.GRADER_BOOKS_PER_DAY) || 25;
const CREDIT_CENTS = 6000; // two printed copies and several books

const digest = (s) => crypto.createHash("sha256").update(String(s)).digest();

const page = (error = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Reviewer sign-in | Storybook</title>
<style>
@font-face{font-family:Andika;src:url(/fonts/andika/andika-latin-400-normal.woff2) format("woff2");font-weight:400;font-display:swap}
@font-face{font-family:Andika;src:url(/fonts/andika/andika-latin-700-normal.woff2) format("woff2");font-weight:700;font-display:swap}
@font-face{font-family:Fraunces;src:url(/fonts/fraunces/fraunces-latin-700-normal.woff2) format("woff2");font-weight:700;font-display:swap}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;color:#1b2a41;font:400 17px/1.55 Andika,system-ui,sans-serif;background:linear-gradient(#141b38,#171f3f 40%,#2b3468) fixed}
main{width:100%;max-width:420px;background:#fffbf1;border-radius:8px;padding:32px;box-shadow:0 24px 50px rgba(3,6,24,.5)}
h1{font:700 32px/1.1 Fraunces,Georgia,serif;margin:0 0 10px}p{margin:0 0 18px;color:#56627a}
label{display:block;font-weight:700;margin-bottom:6px}
input{width:100%;padding:12px;font:inherit;border:1px solid #8b93a5;border-radius:6px;background:#fff;color:inherit}
button{width:100%;margin-top:16px;padding:13px;font:700 17px Andika,system-ui,sans-serif;border:0;border-radius:999px;background:#e8b23a;color:#1b2a41;cursor:pointer}
:focus-visible{outline:3px solid #2b3468;outline-offset:2px}
.err{margin:0 0 16px;padding:10px 12px;border-radius:6px;background:#fbe3e0;color:#8c1d14}
</style></head><body><main>
<h1>Reviewer sign-in</h1><p>Enter the class key to use Storybook as the AI Grader test account.</p>
${error ? `<div class="err" role="alert">${error}</div>` : ""}
<form method="post" action="/auth/grader"><label for="key">Class key</label><input id="key" name="key" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus><button>Sign in</button></form>
</main></body></html>`;

/** Static: call it before the session middleware. */
export function graderPage(app) {
  app.get("/grader", (_req, res) => res.setHeader("Cache-Control", "no-store").send(page()));
}

/** Call it after setupAuth: signing in needs the session. */
export function graderSignIn(app) {
  app.post("/auth/grader", express.urlencoded({ extended: false, limit: "4kb" }), async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const key = (process.env.CLASS_KEY || "").trim();
    if (!key) return res.status(503).send(page("The class key hasn't been set on this server yet."));
    if (!crypto.timingSafeEqual(digest(String(req.body?.key ?? "").trim()), digest(key))) {
      log.warn({ event: "grader.refused", ip: req.ip }, "wrong class key");
      return res.status(401).send(page("That class key isn't right. You are not signed in."));
    }
    try {
      const user = await db.upsertUser({ googleId: GRADER_ID, email: "ai-grader@bluebid.online", name: "AI Grader", picture: null });
      await topUp(user.id);
      samplePhoto().catch((err) => log.warn({ err: err.message }, "sample photo not ready")); // have it waiting
      // logIn starts a fresh session, so nothing unlocked earlier in this browser carries over.
      req.logIn(user, (err) => {
        if (err) return next(err);
        log.info({ event: "login", user: user.id, grader: true }, "AI Grader signed in");
        req.session.save((e) => (e ? next(e) : res.redirect(303, "/")));
      });
    } catch (err) { next(err); }
  });
}

/** Bring the test account back up to its credit. A ledger row like any other, so the history adds up. */
const topUp = (userId) => db.tx(async (c) => {
  await c.query(`SELECT id FROM users WHERE id=$1 FOR UPDATE`, [userId]);
  const { rows } = await c.query(`SELECT COALESCE(SUM(cents),0)::int AS b FROM ledger WHERE user_id=$1`, [userId]);
  const add = CREDIT_CENTS - rows[0].b;
  if (add > 0) await c.query(`INSERT INTO ledger (user_id, cents, kind, cause) VALUES ($1,$2,'test_credit','Free credit for the AI Grader test account')`, [userId, add]);
});

const SAMPLE_PROMPT = "A realistic, friendly head-and-shoulders photo of a fictional seven-year-old child who does not exist: short curly brown hair, brown eyes, light freckles, a small smile, looking straight at the camera, wearing a plain green crew-neck sweater. Soft daylight, plain light background. Only one person. No text.";
let making = null;
/** The sample photo's image id. Painted once, then kept in the database as public art. */
export function samplePhoto() {
  making ??= (async () => {
    const { rows } = await db.q(`SELECT id FROM images WHERE kind='sample-photo' AND user_id IS NULL ORDER BY id DESC LIMIT 1`);
    if (rows[0]) return Number(rows[0].id);
    const buf = await withMeter({ purpose: "art", userId: null, bookId: null }, async () =>
      normalizePhoto(await generateImage({ prompt: SAMPLE_PROMPT, model: BOOK_MODEL, quality: "medium", size: "1024x1024", mock: "sample photo" })));
    return db.saveImage({ kind: "sample-photo", buf, thumb: await makeThumb(buf) });
  })();
  making.catch(() => { making = null; }); // a failed try is made again next time
  return making;
}
