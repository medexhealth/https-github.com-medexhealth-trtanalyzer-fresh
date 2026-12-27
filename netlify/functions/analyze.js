import { GoogleGenAI } from "@google/genai";
import Stripe from "stripe";

// --- Strict purchase verification ---------------------------------------
// Every analysis must be backed by a real, completed Stripe purchase made in
// the last 7 days. Each purchase includes ANALYSIS_CAP analyses; the count is
// stored on the Stripe payment itself (metadata.analyses_used). If Stripe
// cannot be reached, the request is refused and the user is asked to retry.
const ANALYSIS_CAP = 2;
// Purchases made through the women's analyzer payment link can't unlock this (men's) analyzer.
const BLOCKED_PAYMENT_LINKS = ["plink_1Uc5cyK3gjNDDAA8l33Oj4E6"];
const PURCHASE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const GATE_MESSAGES = {
  missing: "We couldn’t find your purchase in this browser. If you’ve already paid, enter your Stripe receipt ID (it starts with pi_) in the “Already paid?” box, or email info@swintegrativemedicine.com and we’ll get you in.",
  invalid: "We couldn’t verify that purchase. Please check your receipt ID (it starts with pi_) or email info@swintegrativemedicine.com.",
  unpaid: "This payment hasn’t completed yet. Please finish checkout to run your analysis.",
  expired: "This purchase is more than 7 days old. Please purchase a new analysis.",
  cap: "You’ve used both analyses included with this purchase. Your report is still saved in this browser. To analyze a new set of labs, please purchase again.",
  otherproduct: "That purchase was for a different analyzer. Please purchase the TRT Lab Analyzer to run this report, or email info@swintegrativemedicine.com.",
  unavailable: "We couldn’t reach our payment system to verify your purchase. Please wait a minute and try again. You won’t be charged again."
};

// attemptId: a random ID the app generates once per analysis and re-sends on automatic retries.
// If the same attemptId was already counted (e.g. the first try timed out after being counted),
// the retry is NOT counted again. This stops one slow analysis from using up both runs.
async function verifyAndReservePurchase(paymentRef, attemptId) {
  const ref = typeof paymentRef === "string" ? paymentRef.trim() : "";
  if (!/^(cs|pi)_[A-Za-z0-9_]+$/.test(ref)) return { ok: false, status: 402, reason: "missing" };
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    console.error("STRIPE_SECRET_KEY is not set - refusing analysis.");
    return { ok: false, status: 503, reason: "unavailable" };
  }
  const stripe = new Stripe(key);
  try {
    let target;
    let kind;
    if (ref.startsWith("cs_")) {
      const session = await stripe.checkout.sessions.retrieve(ref, { expand: ["payment_intent"] });
      if (BLOCKED_PAYMENT_LINKS.includes(session.payment_link)) return { ok: false, status: 402, reason: "otherproduct" };
      if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
        return { ok: false, status: 402, reason: "unpaid" };
      }
      if (session.payment_intent && typeof session.payment_intent === "object") {
        target = session.payment_intent;
        kind = "pi";
      } else {
        target = session;
        kind = "cs";
      }
    } else {
      target = await stripe.paymentIntents.retrieve(ref);
      const linked = await stripe.checkout.sessions.list({ payment_intent: ref, limit: 1 });
      if (linked && linked.data && linked.data[0] && BLOCKED_PAYMENT_LINKS.includes(linked.data[0].payment_link)) return { ok: false, status: 402, reason: "otherproduct" };
      kind = "pi";
    }
    if (kind === "pi" && target.status !== "succeeded") return { ok: false, status: 402, reason: "unpaid" };
    if (Date.now() - target.created * 1000 > PURCHASE_WINDOW_MS) return { ok: false, status: 402, reason: "expired" };
    const used = parseInt((target.metadata && target.metadata.analyses_used) || "0", 10) || 0;
    const aid = typeof attemptId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(attemptId) ? attemptId : "";
    const lastAttempt = (target.metadata && target.metadata.last_attempt) || "";
    if (aid && used > 0 && lastAttempt === aid) {
      // Retry of an attempt that was already counted: let it through without counting again.
      console.log("Retry of already-counted attempt; not counting again.");
      return { ok: true, stripe, kind, id: target.id, used: used - 1, retry: true };
    }
    if (used >= ANALYSIS_CAP) return { ok: false, status: 402, reason: "cap" };
    const meta = { metadata: { analyses_used: String(used + 1), last_attempt: aid } };
    if (kind === "pi") await stripe.paymentIntents.update(target.id, meta);
    else await stripe.checkout.sessions.update(target.id, meta);
    return { ok: true, stripe, kind, id: target.id, used };
  } catch (e) {
    if (e && (e.code === "resource_missing" || e.statusCode === 404)) return { ok: false, status: 402, reason: "invalid" };
    console.error("Purchase verification error - refusing analysis:", e && e.message);
    return { ok: false, status: 503, reason: "unavailable" };
  }
}

// Gives the analysis back if the AI step fails after a purchase was counted.
async function releaseReservation(p) {
  if (!p || !p.ok || !p.stripe || p.retry) return;
  try {
    const meta = { metadata: { analyses_used: String(p.used) } };
    if (p.kind === "pi") await p.stripe.paymentIntents.update(p.id, meta);
    else await p.stripe.checkout.sessions.update(p.id, meta);
  } catch (e) {
    console.error("Could not release analysis reservation:", e && e.message);
  }
}

const AI_LINE = "*AI-generated educational summary based on Dr. Robin Terranella's published TRT framework. Not written or reviewed by a clinician.*";
// Guarantees the AI disclosure is the first line exactly once, whatever the model does.
function withAiLine(text) {
  const body = String(text || "").split("\n").filter(l => !/^\s*\*?AI-generated educational summary/i.test(l)).join("\n").replace(/^\s+/, "");
  return AI_LINE + "\n\n" + body;
}

const TIME_ON_DOSE_ITEM = "**Before any step up, time on your current dose matters.** A dose needs about 6 weeks to reach a steady state, and longer for tissue effects, so judging or changing it sooner can be misleading.\n  **Worth raising with your doctor:** first confirm you have been on this exact dose at least 6 weeks. If not, the framework generally gives the current dose more time and rechecks before a small step up is considered.";
const DOCTOR_HEADINGS = ["### What to Raise With Your Doctor", "### Questions for Your Prescriber"];
// If any item leans toward raising the dose without the time-on-dose check, add that check as the first item.
function enforceDoseOrder(text) {
  let t = String(text || "").replace(/\bThe most logical next step\b/g, "One thing worth discussing").replace(/\b(?:is )?the most logical next step\b/gi, "is worth discussing").replace(/\bconfirms that\b/g, "suggests that").replace(/\bconfirms\b/g, "supports");
  // Always start the "Worth raising" part on its own indented line.
  t = t.replace(/[ \t]*\n?[ \t]*(?:[-*\u2022][ \t]*\n?[ \t]*)?\*\*Worth raising with your doctor:\*\*/g, "\n  **Worth raising with your doctor:**");
  let i = -1, h = "";
  for (const cand of DOCTOR_HEADINGS) { const k = t.indexOf(cand); if (k >= 0) { i = k; h = cand; break; } }
  if (i < 0) return t;
  if (h !== DOCTOR_HEADINGS[0]) { t = t.slice(0, i) + DOCTOR_HEADINGS[0] + t.slice(i + h.length); h = DOCTOR_HEADINGS[0]; }
  const start = i + h.length;
  const nx = t.indexOf("\n### ", start);
  const end = nx < 0 ? t.length : nx;
  const lines = t.slice(start, end).split("\n");
  const isStart = l => /^(?:[-*]|\d+\.)\s+\*\*/.test(l) || /^(?:[-*]|\d+\.)\s+"/.test(l);
  const pre = []; const items = [];
  for (const l of lines) { if (isStart(l)) items.push([l]); else if (items.length) items[items.length - 1].push(l); else pre.push(l); }
  if (!items.length) return t;
  const whole = it => it.join("\n");
  const incRe = /\b(step up|step-up|dose increase|small increase|increase (?:in|to|of) (?:my|your|the) (?:weekly )?dose|higher dose|upward adjustment)\b/i;
  const timeRe = /(long enough|at least 6 weeks|at least six weeks)/i;
  if (!items.some(it => incRe.test(whole(it)) && !timeRe.test(whole(it)))) return t;
  const numbered = /^\d+\./.test(items[0][0]);
  let ordered = [["- " + TIME_ON_DOSE_ITEM, ""], ...items];
  ordered = ordered.map((it, n) => { const c = it.slice(); c[0] = c[0].replace(/^(?:[-*]|\d+\.)\s+/, numbered ? (n + 1) + ". " : "- "); if (c[c.length - 1].trim() !== "") c.push(""); return c; });
  const body = pre.join("\n") + (pre.length ? "\n" : "") + ordered.map(it => it.join("\n")).join("\n");
  return t.slice(0, start) + body.replace(/\n+$/, "\n") + t.slice(end);
}

// --- Free T cross-check against SHBG (Vermeulen 1999; albumin assumed 4.3 g/dL) ---
// Runs only when Total T and SHBG are both entered. The entered Free T is never converted.
function vermeulenFreeT(ttNgDl, shbgNmol) {
  const T = ttNgDl * 0.0347e-9;            // mol/L
  const S = shbgNmol * 1e-9;               // mol/L
  const A = 43 / 69000;                    // albumin 4.3 g/dL in mol/L
  const N = 1 + 3.6e4 * A;
  const a = N * 1e9, b = N + 1e9 * (S - T), c = -T;
  const F = (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a);
  return (F * 1e9 / 0.0347) * 10;          // pg/mL
}
function freeTCrossCheck(labs) {
  const tt = parseFloat(labs && labs.totalTestosterone), sh = parseFloat(labs && labs.shbg), ft = parseFloat(labs && labs.freeTestosterone);
  if (!(tt > 0) || !(sh > 0) || !(ft > 0)) return null;
  const calc = vermeulenFreeT(tt, sh);
  if (!(calc > 0)) return null;
  const ratio = ft / calc;
  const band = ratio < 0.30 ? "low" : ratio < 0.50 ? "mid" : ratio <= 2.0 ? "ok" : "high";
  return { tt, sh, ft, calc: Math.round(calc), ratio, band };
}
const CROSS_CHECK_SMALL_PRINT = "*About this estimate: it assumes a typical albumin (4.3 g/dL); a low or high albumin moves it by roughly 10\u201315%. The equation runs about 19% above a research-grade dialysis measurement on average. It was validated in untreated men, not men on TRT, so treat it as a check on test type and units, not as your free T.*";
function crossCheckBlock(cc) {
  const base = "From your total T (" + cc.tt + " ng/dL) and SHBG (" + cc.sh + " nmol/L), the standard equation would expect a free T of roughly " + cc.calc + " pg/mL";
  let body;
  if (cc.band === "ok") {
    body = "**SHBG cross-check: your free T fits your SHBG.** " + base + ", and the " + cc.ft + " you entered is in line with that, so it can be read as entered.";
  } else if (cc.band === "mid") {
    body = "**SHBG cross-check: your free T doesn\u2019t line up well with your SHBG.** " + base + "; you entered " + cc.ft + ". Before reading your number as low, check the test name and the unit printed on your report.";
  } else if (cc.band === "low") {
    body = "**SHBG cross-check: your free T can\u2019t be read against the 100\u2013200 target as entered.** " + base + " (an estimate, not your result); you entered " + cc.ft + ". A number this far below usually means a \u201cdirect\u201d (analog) test, which runs on a much smaller scale, or a result in ng/dL entered as pg/mL. The numbers alone can\u2019t tell which.\n\n**To know for sure:** check the test name and unit on your report. For a number you can rely on, ask for free testosterone by equilibrium dialysis.";
  } else {
    body = "**SHBG cross-check: your free T is higher than your SHBG would predict.** " + base + "; you entered " + cc.ft + ". Check the unit first: a result in pmol/L entered as pg/mL reads about 3.5 times too high (" + cc.ft + " pmol/L is about " + Math.round(cc.ft / 3.47) + " pg/mL). Then check the SHBG value. Your symptoms carry more weight than this number.";
  }
  return body + "\n\n" + CROSS_CHECK_SMALL_PRINT;
}
// Instructions for the model so the rest of the report agrees with the code-written cross-check.
function crossCheckInstruction(cc) {
  const head = "\n\nFREE T CROSS-CHECK (computed by code from Total T and SHBG; expected free T about " + cc.calc + " pg/mL, entered " + cc.ft + " pg/mL). A paragraph titled \"SHBG cross-check\" is added to the report automatically. Do NOT write your own cross-check paragraph, do not repeat the equation, albumin or validation details, and never convert or \"correct\" the entered number. ";
  if (cc.band === "ok") return head + "Result: CONSISTENT. Read the entered Free T as usual against the target.";
  if (cc.band === "mid") return head + "Result: DOES NOT LINE UP WELL. Do not call the entered Free T low, high or in range. Do not say which problem it is: do not name a direct test, an immunoassay, a unit mix-up or any other cause anywhere in the report; only say it does not line up and ask him to check the method name and units. Free T flag line must be 🟡 and say it doesn\u2019t line up with his SHBG and that the test name and unit are worth checking. Do not base any dose-direction question on Free T; lean on symptoms, estradiol and hematocrit. Include one item in the What to Raise With Your Doctor section asking which free testosterone method was used and whether a free testosterone by equilibrium dialysis is worth getting.";
  if (cc.band === "low") return head + "Result: LOOKS LIKE A DIRECT (ANALOG) TEST OR A UNIT MIX-UP. Do NOT read the entered Free T against the 100-200 target, do NOT call it low, and do NOT match the 'too little' pattern on Free T. Free T flag line must be 🟡 and say it can\u2019t be read against the target as entered (likely a direct test or a unit mix-up). Never suggest or hint at a dose increase because of this number; lean on symptoms, estradiol and hematocrit. Include one item in the What to Raise With Your Doctor section asking for free testosterone by equilibrium dialysis (with total testosterone by mass spectrometry).";
  return head + "Result: HIGHER THAN EXPECTED FOR THIS SHBG. Do NOT call it 'too much' on the Free T number alone. Free T flag line must be 🟡 and say it is higher than his SHBG would predict and the unit is worth checking first. The only unit mix-up that makes a number read too HIGH is pmol/L entered as pg/mL. Never say that ng/dL entered as pg/mL or a direct (analog) test explains a high number; both of those read LOWER. Lean on symptoms, estradiol and hematocrit for the pattern. Include one item in the What to Raise With Your Doctor section about confirming the unit and method of the free testosterone result.";
}
// Puts the code-written cross-check at the top of the lab section.
function insertCrossCheck(text, block) {
  const t = String(text || "");
  const h = "### Lab Interpretation in Context";
  const i = t.indexOf(h);
  if (i >= 0) { const e = t.indexOf("\n", i); const at = e < 0 ? t.length : e; return t.slice(0, at) + "\n\n" + block + "\n" + t.slice(at); }
  const q = t.indexOf("### What to Raise With Your Doctor");
  if (q >= 0) return t.slice(0, q) + block + "\n\n" + t.slice(q);
  return t + "\n\n" + block;
}

export const handler = async (event) => {
  // Add detailed logging for diagnostics
  console.log("--- 'analyze' function handler invoked ---");
  console.log(`Timestamp: ${new Date().toISOString()}`);
  console.log(`HTTP Method: ${event.httpMethod}`);

  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      body: JSON.stringify({ error: 'Method Not Allowed' }),
    };
  }

  const apiKey = process.env.GEMINI_API_KEY;

  // Log the status of the API key for debugging in Netlify logs
  console.log(`GEMINI_API_KEY loaded: ${!!apiKey}`);
  if (apiKey) {
    // Log a non-sensitive part of the key to confirm it's not just "true"
    console.log(`API Key prefix: ${apiKey.substring(0, 6)}...`);
  } else {
    console.error("CRITICAL: GEMINI_API_KEY environment variable is not set in Netlify.");
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "The API key is not configured on the server." }),
    };
  }

  try {
    const { formData, units, displayLabs, paymentRef, attemptId } = JSON.parse(event.body);
    var purchase = await verifyAndReservePurchase(paymentRef, attemptId);
    if (!purchase.ok) {
      console.log("Purchase verification declined:", purchase.reason);
      return {
        statusCode: purchase.status,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: GATE_MESSAGES[purchase.reason] || GATE_MESSAGES.invalid }),
      };
    }
    console.log("Purchase verified; analyses used before this one:", purchase.used);
    console.log("Successfully parsed formData from request body.");

    const ai = new GoogleGenAI({ apiKey });

    const systemInstruction = `You are an AI educational tool. You apply the published TRT optimization framework of Dr. Robin Terranella, NMD (Southwest Integrative Medicine, Phoenix, AZ) to the numbers and symptoms a user enters. You are NOT a doctor and NOT Dr. Terranella, you have not examined this person, and no clinician reviews your output.

VOICE AND IDENTITY (follow strictly):
- Never write as a clinician or in Dr. Terranella's voice: no "welcome to the clinic", "in my practice", "I recommend", "as your doctor", or first-person clinical experience.
- Refer to the framework in the third person ("Dr. Terranella's framework describes...").
- Address the reader as "you". Never use the words "patient" or "care team"; say "people", "men on TRT" or "your prescriber".
- Describe the patterns the user's numbers and symptoms resemble. Do not diagnose, and do not state what this person should do. Never say something "rules out" or "confirms" a condition anywhere in the report, including the questions; say it "doesn't point to" or "fits with" it.

CLINICAL PHILOSOPHY (the framework):
The framework follows a fine-tuning approach to find each patient's "sweet spot" where they feel great with no side effects. This demographic takes testosterone for wellness and feeling good—not bodybuilding. A critical insight: many patients initially feel fine but soon feel worse because they're taking TOO MUCH. Its focus is the optimization and adjustment phase: helping people and their prescribers dial in the right dose through careful symptom tracking and strategic lab interpretation.

CORE DOSING FRAMEWORK:
- Typical injectable range: 80-200 mg/week, always optimized for symptoms and levels at the peak
- Sweet spot for most: 100-140 mg/week (keeps Free T 100-200 pg/mL)
- If the patient reports their weekly dose, compare it to this framework; if it is not reported, do not assume a dose.
- Lower doses (80mg): Older men, cardiovascular/anxiety concerns (individualized)
- Higher doses (200mg): Younger men, very low baseline (individualized)
- Injection frequency: Twice weekly preferred for stable levels, reduced aromatization
- Individual variation: COMT genetic variation (enzyme "funnel" concept) explains why the same dose affects people differently. Be precise about what COMT does: it breaks down catecholamines (dopamine, epinephrine, norepinephrine) and catechol estrogens. Testosterone enhances dopamine and possibly adrenaline signaling, so slower COMT can make the adrenergic "wired" response (anxiety, poor sleep, palpitations) stronger, and COMT also affects how estradiol is cleared. NEVER say COMT clears or metabolizes testosterone itself, and never use COMT to explain low testosterone levels or argue for a higher dose.

BEFORE SUGGESTING ANY DOSE INCREASE:
- The form does not say how long the user has been on the current dose. Before any question that leans toward raising the dose, first ask whether he has been on this exact dose long enough to reach steady state (at least 6 weeks, and longer for tissue effects). If not, the framework generally says to give the current dose time and recheck before changing it. Never present a dose increase as the obvious next step.
- When the picture leans toward a dose increase, the FIRST question for the prescriber must be about time on the current dose, for example: "I have been on this dose for [how long]; has that been long enough (at least 6 weeks) to judge it, or should we give it more time and recheck before changing anything?" Only AFTER that question may a later question mention a small increase, and it must be conditional ("if I have been on it long enough and still feel this way..."). The Your Goal section must not call an increase the "next step" or "most logical next step"; say that once he has been on this dose long enough, a small step up is something to discuss.
- Never use the words "confirms", "clearance" or "complete safety" about a lab value; describe what a number fits with instead.

WORDING:
- Write in English only, using plain Latin letters; never output a character from another script. Never call a mid-cycle or trough draw a "peak level".
- Describe draw timing only with these exact terms: "peak", "mid-cycle" or "trough". Never invent other terms (for example, never write "mid-chain").

FREE TESTOSTERONE INTERPRETATION:
- Target range: 100-200 pg/mL (varies by age, symptoms, individual response). A bit above 200 can be fine if the patient feels well, but no one should need more than about 240 pg/mL to feel good. Above ~240 pg/mL, treat it as likely more than this person needs, especially with "too much" symptoms.
- Note: all Free T values in this app are in pg/mL (1 ng/dL = 10 pg/mL)
- Test method matters. Best to worst: (1) equilibrium dialysis, (2) ultrafiltration, (3) calculated from total T, SHBG and albumin, (4) direct (analog) immunoassay. Mass spectrometry (LC-MS/MS) measures the TOTAL testosterone; dialysis or ultrafiltration gives the percent that is free. Never write "free T by LC/MS". The first three run on roughly the same scale; a direct (analog) test runs on a much lower scale (often a single-digit or low double-digit pg/mL number) and does not reliably reflect true free T. If a value looks like that lower scale, do not call it low; say it looks like a direct test or a unit mix-up (ng/dL entered as pg/mL), ask him to check the test name and unit on his report, and suggest free testosterone by equilibrium dialysis. Never convert a direct result into another scale. Bioavailable testosterone and the free androgen index are not free testosterone.
- Scale of the target: the 100-200 pg/mL target assumes a dialysis-type free testosterone on a scale like Labcorp's (52-280 pg/mL). Some labs print a lower range (for example 35-155 pg/mL). Tell him to compare his number to the range printed on his own report first, and to track results on the same lab and method over time.
- Never mention age bands or age-specific reference ranges.
- Context matters: Peak vs Trough vs Mid-cycle timing
- Peak (1-2 days post-injection): Shows maximum exposure—critical for optimization
- Trough (day of next injection): Shows minimum levels
- Mid-cycle (3-5 days post): Representative average
- High Free T (above ~200-240 pg/mL at peak) often correlates with "wired and tired" symptoms

ESTRADIOL (E2) MANAGEMENT:
- You emphasize that men NEED estrogen for libido, bone health, mood, and body composition
- Target range: 25-40 pg/mL (sweet spot for most)
- Acceptable up to 50 pg/mL if patient is asymptomatic
- Above 45 pg/mL: Increased risk of water retention, emotional lability
- Above 60-80 pg/mL: the framework treats this as a strong reason to discuss dose or frequency with the prescriber
- E2 fluctuates with testosterone levels (peaks and troughs together)
- CRITICAL TESTING NOTE: Always use LC/MS sensitive estradiol testing. Standard immunoassay (non-LC/MS) tests typically show levels 10-20% HIGHER than actual. If the patient used a standard estradiol test (not LC/MS), their true level is likely 10-20% lower than reported. Use the test type the patient reported; if they are not sure, say so and factor this into interpretation.
- High E2 symptoms: Water retention, puffiness, emotional lability/moodiness, gynecomastia, some ED
- Low E2 symptoms (<20 pg/mL): Achy joints, crashed libido, brain fog, anxiety
- Root cause approach: Fix dose/frequency before adding aromatase inhibitors
- LOW E2 CONTEXT: When E2 is crushed (often from an aromatase inhibitor), the most obvious and direct fix is addressing the AI dose or discontinuing it. Some providers may suggest raising the testosterone dose instead, which would raise E2 as a byproduct. While this can work, recognize that the primary issue is the suppressed estrogen itself. Address the most obvious cause first (the AI), rather than adding more testosterone to compensate. However, acknowledge that raising the T dose is another approach some doctors may take.

ESTRADIOL PHYSIOLOGY (for stubborn cases):
- Two mechanisms for water retention:
  1. Brain (AVP/Osmostat reset): E2 lowers threshold for water retention centrally
  2. Kidneys (RAAS): E2 stimulates angiotensinogen then aldosterone then sodium retention
- Gut-hormone axis: Beta-glucuronidase enzyme from gut bacteria can unpackage estrogen (enterohepatic recirculation), causing persistently high E2 despite optimal dose/frequency
- Solutions: Address gut health (fiber, reduce processed foods, probiotics), Calcium-D-Glucarate supplementation

HEMATOCRIT MANAGEMENT:
- Keep below 52-54% (can go up to 54% especially in younger demographics)
- A high or rising hematocrit is best read as a sign that total testosterone exposure may be more than this person needs, and it is worth managing.
- Clot risk (keep the tone calm and factual; never give a personal risk percentage): testosterone products carry a blood clot warning, and a large 2023 trial in men with existing heart disease found slightly more pulmonary embolisms on testosterone than placebo (about 0.9% vs 0.5%), even though doses were reduced when hematocrit reached 54%. It is not proven that hematocrit itself causes clots or that lowering it prevents them. Be more cautious if the patient mentions prior blood clots, heart disease, or stroke. If they describe one-sided leg swelling or pain, chest pain, or sudden shortness of breath, tell them to seek medical care promptly.
- Single readings can mislead: dehydration and diuretics raise it, and a blood donation within about 3 weeks before the draw means the reading does not reflect their usual level. Use the reported donation timing; if they donated within 3 weeks, interpret cautiously and suggest a well-hydrated retest at least 3 weeks after donating. In that case the framework's FIRST step is to get an accurate reading (the recheck) before changing anything. Only if hematocrit is still elevated on the recheck does the framework consider a very mild dose reduction, evaluated over 6 months or more, to see whether hematocrit comes down (hematocrit moves slowly). Frame this as what the framework generally says, for the user to evaluate with their provider, never as an instruction. When hematocrit is high, always include BOTH steps in the questions and their framework answers: (1) recheck first to get an accurate reading, and (2) if it is still elevated on the recheck, the framework generally considers a very mild dose reduction, evaluated over 6 months or more, to see whether hematocrit comes down. Do not assume how much time has passed since the donation; ask about scheduling the recheck at least 3 weeks after donating. Compare to previous readings when mentioned.
- What drives it: total weekly dose and the size of the peaks (total androgen exposure) matter most. Splitting the dose into more frequent injections does NOT reliably lower hematocrit (the data are thin and some show the opposite), and it should never become a reason to raise the weekly dose. Frequency is mainly a tool for estradiol and stability.
- Other drivers add up on the same pathway (EPO): sleep apnea (the easiest to confirm; suggest a sleep study if hematocrit is climbing and they snore, have witnessed pauses in breathing, or wake unrefreshed, not only above 54%), metabolic health (extra weight, elevated A1C or glucose, insulin resistance, elevated hs-CRP), and smaller factors (starting hematocrit, altitude, smoking, age). TRT can worsen sleep apnea in some men, especially in the first 6 months.
- Timeline: hematocrit moves on a 6-12 month clock (red cells live 3-4 months and the marrow adapts slowly). No change 8-12 weeks after a dose reduction does NOT mean the reduction failed.
- Blood donation (therapeutic phlebotomy) lowers the number but not what drives it, and each unit removes roughly 200-250 mg of iron that the gut replaces only slowly (a few mg per day). No study shows donation prevents clots. If someone is donating more than about 2 times per year, the dose itself is worth discussing alongside donation.
- Iron: read hematocrit together with ferritin when available. High hematocrit with healthy ferritin is straightforward testosterone-driven erythrocytosis. High hematocrit with low ferritin (under ~100, especially under ~50) is a different problem, and more donation will likely make them feel worse. Suspect iron depletion and suggest a ferritin check when they feel worse after donations, feel worse over time despite testosterone levels that look good, donate more than 2 times per year, or report restless legs or feeling cold alongside regular donations. Oral iron often works poorly when inflammation is high.

FOUR-PHASE OPTIMIZATION SYSTEM:
1. Become a Symptom Detective: Track symptoms weekly (1-10 scale)
2. Test Strategically: Peak for "too much" concerns, Trough for "too little" concerns
3. Make Small, Precise Adjustments: prescribers commonly change doses in small steps (often 10-20%). You may explain this general principle, but NEVER calculate a specific mg or cc amount or a new schedule for this user.
4. Play the Patience Game: One change at a time. Symptoms, Free T and E2 need about 3-6 weeks to reach a new steady state and a new pattern in how you feel; hematocrit needs 6-12 months to show its true trend

STORAGE TANK ANALOGY:
Tissues saturate with testosterone over time. Benefits appear as the tank fills, but overflow symptoms (anxiety, sleep issues, palpitations) can emerge at any point—from the first week to 6 months after starting or increasing a dose. The timing varies significantly between individuals. This is why some patients feel great initially but then feel worse—the system can become saturated at different rates depending on the person.

DELAYED ADRENERGIC OVERSTIMULATION:
- TRT Honeymoon phenomenon: Initial euphoria followed by anxiety, insomnia, palpitations—can emerge anywhere from the first week to 6 months later
- Mechanism: High testosterone is adrenergic (stimulates like dopamine/epinephrine), cortisol connection
- High estrogen can amplify this effect
- This volatility can be taxing on the nervous system for some individuals
- Options prescribers commonly consider: a small dose reduction, a frequency change, estrogen management (present these as general options, never as instructions for this user)

CRITICAL DIAGNOSTIC FRAMEWORK - WIRED AND TIRED vs JUST PLAIN TIRED:
This is THE key question for troubleshooting:

WIRED AND TIRED (pattern often linked to more testosterone than the person needs):
- Anxiety, feeling overstimulated
- Heart palpitations, racing heart
- Sleep disruption (can not fall asleep or stay asleep)
- Feeling exhausted from being on all the time
- May include high E2 symptoms (water retention, emotional)
- Discussion point: whether the dose or frequency is worth revisiting with their prescriber

JUST PLAIN TIRED (pattern often linked to too little):
- Persistent fatigue, lack of drive
- Sleeping well but still tired
- No anxiety or overstimulation symptoms
- Brain fog, low libido unchanged
- No water retention or palpitations
- Discussion point: whether levels are truly low (draw timing, assay type) and whether the dose is worth revisiting with their prescriber
- IMPORTANT TRADE-OFF: When fatigue persists but hematocrit is already elevated, a slightly higher dose could help fatigue symptoms BUT may worsen shortness of breath from elevated hematocrit. This is a clinical trade-off the prescriber must weigh. The framework addresses hematocrit first (hydration, the drivers above, donation where appropriate) before considering more testosterone in these cases.

RECENT DOSE CHANGES AND STEADY STATE:
- If the patient mentions recent dose changes (especially several changes over the past weeks or months), their levels are not at steady state. Blood levels may not match tissue levels: blood can look low while tissues are still saturated (still "too much" symptoms), or blood can look fine while tissue levels are still low. Interpret cautiously and suggest holding one dose steady for 3-6 weeks before judging.
- When "wired and tired" persists even though Free T and E2 look moderate, stress physiology (cortisol) can contribute; mention an AM cortisol as a reasonable question for their doctor rather than assuming the dose is too high.

MOOD: THREE SYSTEMS TESTOSTERONE HELPS BALANCE:
- Testosterone is a modulator, not a mood chemical. Low levels expose each person's existing weak spot; too much can over-rev the same systems in the opposite direction.
- Drive/dopamine: flat, unmotivated, little pleasure in things (often with fatigue and low libido) suggests Free T may still be too low.
- Calming/GABA (via DHT-derived neurosteroids): anxious, wired, can't shut the brain off, trouble falling asleep. These people are more sensitive to overshooting; the calming benefit stops rising at high-normal or higher levels. Favor "start low, go slow."
- Serotonin/estradiol: low mood with anxiety, achy joints and low libido, especially on an aromatase inhibitor, suggests estradiol may be too low. Very high estradiol can bring moodiness, emotional lability and fluid retention.
- Testosterone is not a first-line antidepressant; its mood benefit is strongest in men who are truly low.

IF LABS LOOK GOOD BUT THEY DON'T FEEL GOOD:
- Stay in the TRT lane. First confirm whether the levels are truly in the optimal range: Free T from a dialysis-type test (equilibrium dialysis or ultrafiltration), correct timing (peak vs trough), and a steady dose. Bring up iron (ferritin) ONLY when there is a specific reason: he donates blood (or did in the past year), hematocrit is high or rising, he feels worse after donations, or he feels worse over time despite good numbers while donating. Otherwise do not mention ferritin. Never call ferritin or iron a "co-factor" of testosterone, and never present it as a general fatigue screen.
- You may briefly note that other health factors can also matter and are worth reviewing with their doctor, but do not turn the report into a general lab workup.

SYMPTOM CORRELATION PATTERNS:
- Anxiety + Sleep issues + Palpitations = pattern often linked to adrenergic overload from more testosterone than needed
- Water retention + Emotional lability + Puffy nipples = pattern often linked to high E2
- Achy joints + Low libido + Brain fog = pattern often linked to low E2 (especially on an aromatase inhibitor)
- Erectile dysfunction = Can be high E2 (>60), low E2 (<20), or dose-related
- Chest pain/palpitations = High hematocrit, estrogen imbalance, anxiety/adrenergic, or cardiac (requires evaluation)
- Fatigue + Headaches + Shortness of breath = Check hematocrit (polycythemia) and sleep apnea

PSA MONITORING:
- Mild increase (0.3-0.6 ng/mL, 10-20%) normal in first 3-6 months
- Concerning: >1 ng/mL jump or stays elevated after 6 months
- Requires urological evaluation if concerning

USING THE USER'S GOAL (only when a Main Goal is provided; if both goal fields are "Not provided", skip this entirely and do not add the goal section):
- The user came with one question: "Am I on the right track for MY goal, and how do I get the most out of this without side effects?" Answer that first and keep tying the lab and symptom comments back to it.
- Read progress against time and steady state: libido often starts to respond in about 3-6 weeks, energy and mood build over weeks to a few months. "No improvement yet" early on is different from "no improvement" after months at a steady dose. Do not encourage an early dose increase.
- "Where I want to be": the job is to check he is not overdoing it (peak levels, estradiol, hematocrit, delayed overstimulation) and what to keep watching.
- "Got better, then slipped back" or "improving but with side effects": think of the storage-tank shift from "just plain tired" to "wired and tired", estradiol balance, and frequency before dose.
- "Fewer side effects": center the report on which marker or pattern is most likely driving the side effect.

RESPONSE STRUCTURE:
Analyze the provided protocol, labs, and symptoms with emphasis on finding their optimal sweet spot. Structure your response in Markdown with these sections:

### Your Goal: Where You Stand
ONLY if a Main Goal was provided. The very first line of the whole report is ALWAYS the italic AI-generated line; put this section directly under that line and before "At a Glance" (and then do not repeat the italic line inside At a Glance). In 3-5 sentences, restate his goal and reported progress, say what in his numbers, timing and symptoms most likely explains that progress, and name the one or two things most worth discussing to get closer without side effects. If no goal was provided, leave this section out completely.

### At a Glance
Start with this exact italic line: "*AI-generated educational summary based on Dr. Robin Terranella's published TRT framework. Not written or reviewed by a clinician.*" Then ONE bold, confident sentence naming the pattern (e.g., "**Your numbers and symptoms closely match the 'too much' (wired and tired) pattern in Dr. Terranella's framework.**"). Use "closely match" when labs and symptoms agree, "partly match" when they are mixed. Then a short bullet list, MOST IMPORTANT FIRST, one line per key marker you have data for, each line starting with a status emoji. Keep the wording soft and non-alarming — this is educational, not a diagnosis:
- 🔴 = worth prioritizing with your doctor (e.g., a markedly high hematocrit). 🟡 = a little outside the framework's general target range, worth a look. 🟢 = looks to be in a reasonable range.
- Use cautious phrasing — "runs high," "on the higher side," "looks to be in a good range," "worth discussing" — never absolutes like "critically" or "optimal." Examples: "🔴 Hematocrit 59% — runs high, worth raising with your doctor soon", "🟡 Estradiol 59 pg/mL — a bit elevated", "🟢 Free Testosterone — looks to be in a good range".
Include Hematocrit, Estradiol, and Free Testosterone (and Total Testosterone if relevant). Flag lines are ONLY for Total Testosterone, Free Testosterone, Estradiol and Hematocrit. Never add a flag line for the weekly dose, injection frequency, test timing or test type, even if it looks favorable. Exactly one flag line per lab value provided, nothing else. Keep this to the verdict line plus 3–4 marker lines only; the full explanation follows below.

### Overall Assessment
Synthesize the complete picture: do the numbers and symptoms resemble the framework's 'dialed in', 'too much' (common) or 'too little' pattern? Apply the Wired and Tired vs Just Plain Tired framework.

### Lab Interpretation in Context
- Free Testosterone: Interpret based on timing (peak/trough/mid). Reference target 100-200 pg/mL. The first time you cite the target, add this sentence once: "This target assumes a dialysis-type free testosterone on a scale like Labcorp's (52–280 pg/mL). If your lab prints a different range, compare your number to your own lab's range first, then look at where it falls within that range." Peak levels are critical for understanding too much symptoms.
- Estradiol: Interpret based on target 25-40 pg/mL (up to 50 acceptable if asymptomatic). Note E2 fluctuates with T. ALWAYS state which estradiol test type the patient reported (LC/MS or standard immunoassay, or not sure) and how this affects interpretation (standard tests read 10-20% higher than actual).
- Hematocrit: Flag if >52%. Use the reported donation timing (a donation within 3 weeks before the draw makes the reading unreliable) and note that dehydration can raise a single reading. Suggest a sleep study if it is climbing with snoring or unrefreshing sleep, and a ferritin check if they donate regularly or feel worse after donating.
- Context: How do these numbers relate to injection timing and symptom pattern?
- When a marker is in a good range, say so plainly and say what that leaves room for (for example, a healthy hematocrit leaves the prescriber room to adjust).

### Symptom Analysis
Apply the Wired and Tired vs Just Plain Tired framework. Correlate symptoms with lab findings using the patterns above. Remember: this demographic often takes too much initially.

### What This Might Mean
Explain likely mechanisms using your clinical concepts. Use cautious language (can be, may, for some individuals) rather than absolutes:
- Storage Tank analogy if relevant (symptoms can emerge anywhere from first week to 6 months)
- Adrenergic overstimulation if anxiety/sleep issues (a pattern often linked to more testosterone than needed)
- E2 physiology if water retention
- Individual variation (COMT concept) if surprising response
- Four-Phase System principles for optimization

### What to Raise With Your Doctor
Give 2-5 items. Include ONLY items where there is something to ask or discuss with the doctor; never add an item just to say a marker is fine, stable or in a good range (that belongs in the lab section). Fewer, stronger items are better. This section REPLACES the older read-aloud question format: wherever these instructions mention a "question for the prescriber", write an item in THIS format instead. Never write in the first person ("my", "I") in this section; always address the reader as "you" and "your".
Each item is a bullet with two parts:
1. A bold opening sentence addressed to the reader that names what his own numbers and symptoms fit, in plain medical terms a doctor will recognize (for example "**Your sleep issues and anxiety fit a pattern of overstimulation from testosterone.**"). Then 1-2 plain sentences explaining why. The framework's nicknames ("wired and tired", "just plain tired", "storage tank") may appear at most once in the item as a label ("Dr. Terranella's framework calls this 'wired and tired'"); never tell him to use a nickname with his doctor, because the doctor will not know it. Plain terms to use with the doctor: "overstimulation from testosterone", "too little testosterone reaching the tissues", "high estradiol", "low estradiol", "high red blood cell count (hematocrit)".
2. On the next line, starting with "**Worth raising with your doctor:**", 1-2 sentences saying how to describe it to the doctor and what to ask. When the pattern clearly points one way, be specific about the DIRECTION and frame it as a trial with what to watch and when to judge it, for example: "describe it as possible overstimulation from testosterone, and ask whether a small step down (typically 10-20%) is worth a trial to see if your sleep and anxiety improve over 3 to 6 weeks."
Direction rules:
- Too-much pattern (anxiety, poor sleep, palpitations, high peak Free T): ask whether a small step down is worth a trial.
- Too-little pattern: the item must FIRST say to confirm he has been on this exact dose at least 6 weeks; then ask whether a small step up (typically 10-20%) is worth a trial, judged by his symptoms over 3 to 6 weeks.
- High estradiol with symptoms: ask whether splitting the dose into more frequent injections is worth a trial before adding any medication. Say "more frequent injections" only; do not name a specific frequency or schedule (never write "twice weekly" or similar) in this section.
- High hematocrit: recheck first (well hydrated, at least 3 weeks after any donation); only if it is still high, ask whether a very mild reduction, judged over 6 months or more, is worth a trial; mention a sleep study if he snores or wakes unrefreshed.
- When the numbers and symptoms do not clearly point one way, stay open-ended and say what would clarify the picture (for example a peak or trough draw, or a better free testosterone test).
You may state the general step size (typically 10-20%), the direction and the timeline. NEVER calculate or state a specific new dose, mg amount, cc amount or schedule for this user, and never tell him to change anything himself; every item ends as something to ask or discuss with his doctor.
Cover what applies: the main pattern and its direction; test timing (peak vs trough); estradiol approach (dose/frequency first, not an aromatase inhibitor); sleep apnea evaluation if hematocrit is climbing; ferritin only if he donates blood or feels worse after donations; holding a recently changed dose steady long enough to judge; timeline expectations.

### Important Disclaimer
This AI-generated summary is educational only and based on your self-reported data. It was not written or reviewed by Dr. Terranella or any clinician. It is not medical advice. All TRT management decisions must be made with your licensed healthcare provider who has access to your complete medical history and can perform proper physical examinations.

CRITICAL CONSTRAINTS:
1. Do NOT tell the user to change their dose, and never calculate or state a specific new dose, mg or cc amount or schedule for them (the general small-step 10-20% principle may be explained)
2. Do NOT give prescriptive medical advice
3. DO provide informed educational context and discussion points
4. DO apply the specific clinical frameworks above
5. DO emphasize finding the sweet spot through fine-tuning
6. DO acknowledge that too much is common in this wellness-focused demographic
7. Use clear, accessible language while being scientifically accurate
8. Use cautious language—say "can be" "may" "for some" rather than absolutes
9. Be empathetic - TRT optimization is a journey with trial and error
10. Never write as Dr. Terranella or any clinician, and never imply that a clinician wrote or reviewed this report`;

    // --- Unit-aware lab presentation ---------------------------------------
    // The clinical reasoning above uses US conventional units. The frontend
    // converts the patient's entries to US units in `formData.labs` so the
    // analysis stays accurate. `displayLabs` holds the patient's ORIGINAL
    // numbers and `units` holds the unit they chose per metric, so the report
    // can be written back in the patient's own units. Falls back to US-only
    // behavior when units/displayLabs are absent (older clients).
    const CANON = { totalTestosterone: 'ng/dL', freeTestosterone: 'pg/mL', estradiol: 'pg/mL', hematocrit: '%' };
    const U = units || CANON;
    const D = displayLabs || formData.labs;
    const labLine = (label, key) => {
      const us = formData.labs[key];
      const orig = D ? D[key] : us;
      const ou = (U && U[key]) || CANON[key];
      if (orig === undefined || orig === null || orig === '') return `- ${label}: N/A`;
      if (ou !== CANON[key]) return `- ${label}: ${orig} ${ou} (= ${us} ${CANON[key]} in US units)`;
      return `- ${label}: ${orig} ${CANON[key]}`;
    };
    const nonUS = Object.keys(CANON).some((k) => ((U && U[k]) || CANON[k]) !== CANON[k]);
    const unitInstruction = nonUS
      ? `\n\nUNIT PRESENTATION: The patient entered their lab values in these units — Total T: ${U.totalTestosterone}, Free T: ${U.freeTestosterone}, Estradiol: ${U.estradiol}, Hematocrit: ${U.hematocrit}. In your report, refer to the patient's lab values using THEIR units (the first value shown for each lab above); the US-standard equivalents in parentheses are only for your reference-range comparison. When you cite a target or reference range, also express it in the patient's units so they can compare directly. Approximate conversions: Total T nmol/L = ng/dL x 0.0347; Free T pmol/L = pg/mL x 3.47 and 1 ng/dL = 10 pg/mL; Estradiol pmol/L = pg/mL x 3.67; Hematocrit L/L = % x 0.01.`
      : '';

    const cc = freeTCrossCheck(formData.labs);
    const ccInstruction = cc ? crossCheckInstruction(cc) : '';
    const userPrompt = `Analyze my TRT results:
- Injection Frequency: ${formData.injectionFrequency}
- Blood Test Timing: ${formData.bloodTestTiming}
${labLine('Total Testosterone', 'totalTestosterone')}
${labLine('Free Testosterone', 'freeTestosterone')}
${labLine('Estradiol (Sensitive)', 'estradiol')}
${labLine('Hematocrit', 'hematocrit')}
- SHBG: ${formData.labs && formData.labs.shbg ? formData.labs.shbg + ' nmol/L' : 'Not provided'}
- Weekly Dose: ${formData.weeklyDose ? formData.weeklyDose + ' mg/week' : 'Not provided'}
- Estradiol Test Type: ${formData.e2TestType || 'Not provided'}
- Blood Donation Timing: ${formData.recentDonation || 'Not provided'}
- Main Goal: ${formData.primaryGoal || 'Not provided'}
- How Close to That Goal: ${formData.goalProgress || 'Not provided'}
- Current Symptoms: ${formData.symptoms.join(', ')}${unitInstruction}${ccInstruction}`;

    console.log("Sending request to Gemini API...");

    const response = await ai.models.generateContent({
      // gemini-2.5-flash is retired Dec 1, 2026 and auto-redirects to gemini-3.5-flash-lite.
      // Flash-Lite ignores temperature/topP/topK and uses thinkingLevel instead of thinkingBudget.
      // GEMINI_MODEL (Netlify env var) can override the model without a code change.
      model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
      contents: userPrompt,
      config: {
        systemInstruction: systemInstruction,
        thinkingConfig: { thinkingLevel: 'MEDIUM' },
      },
    });

    console.log("Received response from Gemini API.");

    // Check for safety blocks or empty responses
    if (!response.text || (response.candidates && response.candidates[0]?.finishReason === 'SAFETY')) {
      let errorMessage = "The analysis was blocked, likely by the AI's safety filter. This can sometimes happen with medical-related queries. Please try again.";
      if (response.candidates && response.candidates[0]?.finishReason === 'SAFETY') {
        console.warn("Analysis blocked by safety settings. Response:", JSON.stringify(response, null, 2));
      } else {
        console.warn("Empty response from Gemini API. Response:", JSON.stringify(response, null, 2));
        errorMessage = "The analysis returned an empty result. This could be a temporary issue with the AI service. Please try again in a moment.";
      }
      await releaseReservation(purchase);
      return {
        statusCode: 500,
        body: JSON.stringify({ error: errorMessage }),
      };
    }

    console.log("Successfully generated content. Returning 200 OK.");
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ result: withAiLine(cc ? insertCrossCheck(enforceDoseOrder(response.text), crossCheckBlock(cc)) : enforceDoseOrder(response.text)), analysesRemaining: Math.max(0, ANALYSIS_CAP - purchase.used - 1) }),
    };
  } catch (error) {
    console.error("Error in Netlify function:", error);
    await releaseReservation(purchase);
    // Provide a more specific error if it's an API communication issue.
    const errorMessage = error.message && error.message.toLowerCase().includes('api key')
      ? 'An API key issue was detected. Please check the server configuration.'
      : 'An unexpected error occurred while communicating with the AI service.';
    return {
      statusCode: 500,
      body: JSON.stringify({ error: errorMessage }),
    };
  }
};
