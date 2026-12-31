import React, { useState, useCallback, useEffect } from 'react';
import ReactDOM from 'react-dom/client';
// --- TYPES (as plain JS Objects) ---
const InjectionFrequency = {
  ONCE_A_WEEK: 'Once a week',
  TWICE_A_WEEK: 'Twice a week',
  THREE_TIMES_A_WEEK: 'Three times a week or more',
  OTHER: 'Other',
};
const BloodTestTiming = {
  PEAK: 'Peak (1-2 days after injection)',
  MID: 'Mid-cycle (3-5 days after injection)',
  TROUGH: 'Trough (day of next injection, before injecting)',
  UNSURE: 'Unsure',
};
// --- LAB UNITS (international support) ---
const LAB_UNITS = {
  totalTestosterone: { canonical: 'ng/dL', options: ['ng/dL', 'nmol/L'] },
  freeTestosterone: { canonical: 'pg/mL', options: ['pg/mL', 'ng/dL', 'pmol/L', 'nmol/L'] },
  estradiol: { canonical: 'pg/mL', options: ['pg/mL', 'pmol/L'] },
  hematocrit: { canonical: '%', options: ['%', 'L/L'] },
};
const DEFAULT_UNITS = {
  totalTestosterone: 'ng/dL',
  freeTestosterone: 'pg/mL',
  estradiol: 'pg/mL',
  hematocrit: '%',
};
// Convert a patient-entered value (in their chosen unit) to the US canonical unit the analyzer expects.
const toCanonicalUS = (key, value, unit) => {
  if (value === '' || value === null || value === undefined) return value;
  const n = parseFloat(value);
  if (isNaN(n)) return value;
  let out = n;
  if (key === 'totalTestosterone' && unit === 'nmol/L') out = n * 28.85;      // -> ng/dL
  else if (key === 'freeTestosterone' && unit === 'ng/dL') out = n * 10;      // -> pg/mL
  else if (key === 'freeTestosterone' && unit === 'pmol/L') out = n * 0.2885; // -> pg/mL
  else if (key === 'freeTestosterone' && unit === 'nmol/L') out = n * 288.5;  // -> pg/mL
  else if (key === 'estradiol' && unit === 'pmol/L') out = n / 3.671;         // -> pg/mL
  else if (key === 'hematocrit' && unit === 'L/L') out = n * 100;             // -> %
  return Math.round(out * 100) / 100;
};
// Build the request payload: US-canonical labs for analysis + original values/units so the report echoes the patient's units.
const buildAnalysisPayload = (formData) => {
  const units = formData.units || DEFAULT_UNITS;
  const canonicalLabs = {};
  Object.keys(formData.labs).forEach((k) => {
    canonicalLabs[k] = toCanonicalUS(k, formData.labs[k], units[k] || DEFAULT_UNITS[k]);
  });
  return { formData: { ...formData, labs: canonicalLabs }, units, displayLabs: formData.labs };
};
// --- ANALYTICS (Google Analytics 4) ---
// Loads gtag.js itself so no index.html change is needed.
(function loadGA4() {
  if (typeof window === 'undefined' || (window as any).__ga4Loaded) return;
  (window as any).__ga4Loaded = true;
  const s = document.createElement('script');
  s.async = true;
  s.src = 'https://www.googletagmanager.com/gtag/js?id=G-YETQBRMWSM';
  document.head.appendChild(s);
  (window as any).dataLayer = (window as any).dataLayer || [];
  (window as any).gtag = function gtag() { (window as any).dataLayer.push(arguments); };
  (window as any).gtag('js', new Date());
  // The Stripe session ID in the return address unlocks a paid report, so strip it before GA sees the URL.
  const cleanUrl = new URL(window.location.href);
  cleanUrl.searchParams.delete('session_id');
  (window as any).gtag('config', 'G-YETQBRMWSM', { page_location: cleanUrl.toString() });
})();
const trackEvent = (eventName, properties = {}) => {
  console.log(`[Analytics] Event: ${eventName}`, properties);
  // Send to Google Analytics 4 (gtag loaded above). No-op if gtag isn't present.
  if (typeof window !== 'undefined' && typeof (window as any).gtag === 'function') {
    (window as any).gtag('event', eventName, { ...properties, ab_price: AB_PRICE });
  }
};
// --- SECURE ANALYSIS SERVICE ---
const analyzeLabResults = async (formData, maxRetries = 3) => {
  // One ID per analysis, re-sent on automatic retries so the server never counts a retry as a second analysis.
  const attemptId = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random().toString(36).slice(2, 10);
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`[Analysis] Attempt ${attempt} of ${maxRetries}...`);
      const response = await fetch('/.netlify/functions/analyze', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ...buildAnalysisPayload(formData), attemptId, paymentRef: (() => { try { return localStorage.getItem('paymentRef') || ''; } catch (e) { return ''; } })() }),
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        console.error("Backend function error:", errorData);

        if (errorData.error) {
          const lowerError = errorData.error.toLowerCase();
          if (lowerError.includes('api key')) {
            return "Error: The server reported a problem with the API key. Please double-check that the GEMINI_API_KEY is correctly set in your Netlify site settings. Ensure there are no extra spaces or characters copied by mistake.";
          }
          if (lowerError.includes('safety settings')) {
            return "Error: The analysis was blocked by the AI's safety filter. This can happen with medical data. Please adjust your inputs and retry.";
          }
        }

        if (response.status === 402 || response.status === 503) {
          if (response.status === 402) { try { localStorage.removeItem('analysesRemaining'); } catch (e) {} }
          return `Error: ${errorData.error || 'We could not verify your purchase. Please try again in a moment.'}`;
        }

        // If it's a 500 or 504 (timeout), retry
        if ((response.status === 500 || response.status === 504) && attempt < maxRetries) {
          console.log(`[Analysis] Got ${response.status}, retrying in 2 seconds...`);
          await new Promise(resolve => setTimeout(resolve, 2000));
          continue;
        }

        return `Error: The analysis service is temporarily unavailable (Status: ${response.status}). Please try again.`;
      }
      const data = await response.json();
      try { if (typeof data.analysesRemaining === 'number') localStorage.setItem('analysesRemaining', String(data.analysesRemaining)); } catch (e) {}
      if (data.error) {
        return `Error: ${data.error}`;
      }

      return data.result;
    } catch (error) {
      console.error("Error calling backend function:", error);
      if (attempt < maxRetries) {
        console.log(`[Analysis] Network error, retrying in 2 seconds...`);
        await new Promise(resolve => setTimeout(resolve, 2000));
        continue;
      }
      return "An error occurred while connecting to the analysis service. Please check your internet connection and try again.";
    }
  }
};
// --- ICON COMPONENTS ---
const ChevronLeftIcon = (props) => (
    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" {...props}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
    </svg>
);
const ChevronRightIcon = (props) => (
    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" {...props}>
        <path strokeLinecap="round" strokeLinejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" />
    </svg>
);
const SparklesIcon = (props) => (
    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" {...props}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904 9 18.75l-.813-2.846a4.5 4.5 0 0 0-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 0 0 3.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 0 0 3.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 0 0-3.09 3.09ZM18.259 8.715 18 9.75l-.259-1.035a3.375 3.375 0 0 0-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 0 0 2.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 0 0 2.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 0 0-2.456 2.456Z" />
    </svg>
);
const CreditCardIcon = (props) => (
    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" {...props}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 8.25h19.5M2.25 9h19.5m-16.5 5.25h6m-6 2.25h3m-3.5 3.75h15a2.25 2.25 0 0 0 2.25-2.25V6.75a2.25 2.25 0 0 0-2.25-2.25h-15a2.25 2.25 0 0 0-2.25 2.25v10.5A2.25 2.25 0 0 0 4.5 21Z" />
    </svg>
);
const ShieldCheckIcon = (props) => (
    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" {...props}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75 11.25 15 15 9.75m-3-7.036A11.959 11.959 0 0 1 3.598 6 11.99 11.99 0 0 0 3 9.749c0 5.592 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.286Z" />
    </svg>
);
const CheckIcon = (props) => (
    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" {...props}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75 11.25 15 15 9.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
    </svg>
);
const ClipboardIcon = (props) => (
    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" {...props}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M15.666 3.888A2.25 2.25 0 0 0 13.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a2.25 2.25 0 0 1-2.25 2.25h-1.5a2.25 2.25 0 0 1-2.25-2.25v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 0 1-2.25 2.25H6.75A2.25 2.25 0 0 1 4.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 0 1 1.927-.184" />
    </svg>
);
const ArrowPathIcon = (props) => (
    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 11.667 0l3.181-3.183m-4.991-2.696v4.992h-4.992m0 0-3.181-3.183a8.25 8.25 0 0 1 11.667 0l3.181 3.183" />
    </svg>
);
// --- UI COMPONENTS (Re-integrated) ---
const Markdown = ({ content }) => {
    const lines = content.split('\n');
    let html = '';
    let listType = null; // 'ul' | 'ol' | null
    const processInline = (text) => text.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
    const closeList = () => { if (listType) { html += listType === 'ol' ? '</ol>' : '</ul>'; listType = null; } };
    for (const raw of lines) {
        const line = raw.trim();
        const numMatch = line.match(/^(\d+)\.\s+(.*)/);
        if (line.startsWith('### ')) {
            closeList();
            html += `<h3 class="text-xl font-bold text-cyan-400 mt-6 mb-3">${processInline(line.substring(4))}</h3>`;
        } else if (line.startsWith('- ')) {
            if (listType !== 'ul') { closeList(); html += '<ul class="space-y-2 mt-2 list-outside">'; listType = 'ul'; }
            html += `<li class="ml-5 list-disc">${processInline(line.substring(2))}</li>`;
        } else if (numMatch) {
            if (listType !== 'ol') { closeList(); html += '<ol class="space-y-2 mt-2 list-outside list-decimal">'; listType = 'ol'; }
            html += `<li class="ml-5">${processInline(numMatch[2])}</li>`;
        } else if (line.length > 0) {
            closeList();
            html += `<p>${processInline(line)}</p>`;
        }
    }
    closeList();
    return <div className="space-y-2" dangerouslySetInnerHTML={{ __html: html }} />;
};
const FeedbackWidget = () => {
    const [rating, setRating] = useState(null);
    const [comment, setComment] = useState('');
    const [fbEmail, setFbEmail] = useState('');
    const [sent, setSent] = useState(false);
    const choose = (r) => {
        setRating(r);
        trackEvent('feedback_rating', { rating: r, ab_variant: AB_CARD_TIMING });
    };
    const submit = () => {
        trackEvent('feedback_comment', { rating, comment: comment.slice(0, 500), ab_variant: AB_CARD_TIMING });
        try { const body = new URLSearchParams({ 'form-name': 'feedback', rating: rating || '', comment: comment.slice(0, 1000), email: fbEmail.trim().slice(0, 200), variant: AB_CARD_TIMING }).toString(); fetch('/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }); } catch (e) {} setSent(true);
    };
    if (sent) return <p className="mt-6 text-center text-sm text-green-400">Thanks — your feedback helps improve the analyzer.</p>;
    return (
        <div className="mt-6 p-4 rounded-lg border border-cyan-500/20 bg-gray-900/40 text-center">
            <p className="text-sm text-gray-300 mb-3">Was this analysis helpful?</p>
            <div className="flex items-center justify-center gap-3">
                <button onClick={() => choose('up')} className={`px-4 py-2 rounded-lg border transition ${rating === 'up' ? 'border-green-400 text-green-300 bg-green-500/10' : 'border-gray-600 text-gray-300 hover:bg-gray-700/50'}`}>👍 Yes</button>
                <button onClick={() => choose('down')} className={`px-4 py-2 rounded-lg border transition ${rating === 'down' ? 'border-red-400 text-red-300 bg-red-500/10' : 'border-gray-600 text-gray-300 hover:bg-gray-700/50'}`}>👎 No</button>
            </div>
            {rating && (
                <div className="mt-3">
                    <p className="text-sm text-cyan-200 mb-2">{rating === 'up' ? 'Glad it helped! What was most useful — or what would make it even better?' : 'Sorry it missed the mark — tell me what was off or what you needed. I read every note.'}</p>
                    <textarea value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Type your note here — it goes straight to Dr. Terranella." rows={3} autoFocus className="w-full max-w-md mx-auto block bg-gray-800/70 border border-cyan-600/40 rounded-lg p-3 text-sm text-gray-200" />
                    <input type="email" value={fbEmail} onChange={(e) => setFbEmail(e.target.value)} placeholder="Your email (optional) — leave it if you’d like a reply when we fix this" className="w-full max-w-md mx-auto block mt-2 bg-gray-800/70 border border-gray-600 rounded-lg p-2 text-sm text-gray-200" />
                        <p className="text-xs text-gray-500 mt-1">Only used to reply to your note. Never shared.</p>
                        <button onClick={submit} className="mt-2 px-4 py-2 text-sm bg-cyan-600 hover:bg-cyan-500 text-white rounded-lg">Send to Dr. T →</button>
                </div>
            )}
        </div>
    );
};
const ResultDisplay = ({ result, onReset }) => {
    const [copied, setCopied] = useState(false);
    const handleCopy = () => {
        const guideTitle = "### Doctor Discussion Guide";
        const disclaimerTitle = "### Important Disclaimer";
        const newGuideTitle = "### Questions for Your Prescriber";
        const doctorTitle = "### What to Raise With Your Doctor";
        const startIndex = result.indexOf(doctorTitle) !== -1 ? result.indexOf(doctorTitle) : (result.indexOf(newGuideTitle) !== -1 ? result.indexOf(newGuideTitle) : result.indexOf(guideTitle));

        if (startIndex === -1) {
            console.error("Could not find the discussion guide section to copy.");
            // Fallback to copying entire text if guide isn't found
            navigator.clipboard.writeText(result);
            return;
        }
        const disclaimerIndex = result.indexOf(disclaimerTitle, startIndex);

        let textToCopy = disclaimerIndex !== -1
            ? result.substring(startIndex, disclaimerIndex)
            : result.substring(startIndex);
        // Clean up markdown for plain text
        textToCopy = textToCopy
            .replace(/###.*?\n/g, '') // Remove headings
            .replace(/\*\*/g, '')      // Remove bold markers
            .replace(/- /g, '\n- ')     // Add newline before list items
            .trim();
        navigator.clipboard.writeText(textToCopy).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
        });
    };
    if (!result) return null;
    const remaining = (() => { try { const n = parseInt(localStorage.getItem('analysesRemaining') || '', 10); return isNaN(n) ? null : n; } catch (e) { return null; } })();
    return (
        <div className="animate-fade-in">
            <style>{`@media print { html, body, #root, main, .min-h-screen { background: #fff !important; } .animate-fade-in > :nth-child(n+3), .print-hide { display: none !important; } .animate-fade-in * { color: #000 !important; background: transparent !important; box-shadow: none !important; border-color: #ccc !important; backdrop-filter: none !important; } }`}</style>
            <div className="bg-gray-900/50 backdrop-blur-xl p-6 rounded-lg shadow-2xl border border-cyan-500/20">
                <div className="flex flex-wrap justify-between items-center gap-2 mb-4">
                    <h2 className="text-2xl font-bold text-cyan-400">Analysis Report</h2>
                    <div className="flex gap-2 print-hide">
                    <button
                        onClick={() => { trackEvent('report_print_clicked'); window.print(); }}
                        className="flex items-center gap-2 px-3 py-2 text-sm bg-gray-800/70 border border-cyan-500/30 text-cyan-300 hover:bg-cyan-500/20 hover:text-cyan-200 rounded-lg transition-all duration-200"
                    >
                        Print / Save PDF
                    </button>
                    <button
                        onClick={handleCopy}
                        className="flex items-center gap-2 px-3 py-2 text-sm bg-gray-800/70 border border-cyan-500/30 text-cyan-300 hover:bg-cyan-500/20 hover:text-cyan-200 rounded-lg transition-all duration-200 disabled:opacity-50"
                        disabled={copied}
                    >
                        {copied ? <> <CheckIcon className="w-4 h-4 text-green-400" /> Copied!</> : <> <ClipboardIcon className="w-4 h-4" /> Copy Discussion Guide</>}
                    </button>
                    </div>
                </div>
                <div className="print-hide bg-cyan-500/10 border border-cyan-500/30 text-cyan-200 text-sm rounded-lg p-3 mb-4"><strong>Save this report.</strong> It’s stored only in this browser for 7 days, and starting a new analysis replaces it. Use “Print / Save PDF” to keep a copy for your doctor.</div>
                <div className="prose prose-invert max-w-none text-gray-300 leading-relaxed space-y-4">
                    <Markdown content={result} />
                </div>
            </div>
            <FeedbackWidget />
            <div className="mt-6 text-center">
                {remaining === 1 && <p className="text-sm text-cyan-300 mb-3">You have 1 more analysis included with this purchase (within 7 days). Click “Start New Analysis” to use it.</p>}
                {remaining === 0 && <p className="text-sm text-gray-400 mb-3">You’ve used both analyses included with this purchase. A new analysis will require a new purchase.</p>}
                <button
                    onClick={onReset}
                    className="flex items-center justify-center w-full sm:w-auto mx-auto gap-2 px-6 py-3 bg-gray-700/50 border border-gray-600 text-gray-300 hover:bg-gray-600/50 hover:text-white rounded-lg transition-colors duration-200"
                >
                    <ArrowPathIcon className="w-5 h-5" /> Start New Analysis
                </button>
            </div>
        </div>
    );
};
const StepIndicator = ({ currentStep, totalSteps }) => (
    <div className="flex justify-center items-center space-x-2 sm:space-x-4 mb-8">
        {Array.from({ length: totalSteps }, (_, i) => {
            const step = i + 1;
            const isActive = step === currentStep;
            const isCompleted = step < currentStep;
            return (
                <React.Fragment key={step}>
                    <div className="flex items-center">
                        <div className={`w-10 h-10 rounded-full flex items-center justify-center text-lg font-bold transition-all duration-300 border ${isActive ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500 animate-glow' : isCompleted ? 'bg-green-500/20 text-green-300 border-green-500/50' : 'bg-gray-800/50 text-gray-400 border-gray-700'}`}>
                            {isCompleted ? '✓' : step}
                        </div>
                    </div>
                    {step < totalSteps && <div className={`h-1 flex-1 transition-all duration-300 ${isCompleted ? 'bg-green-500' : 'bg-gray-700'}`} />}
                </React.Fragment>
            );
        })}
    </div>
);
const SymptomsList = [
  'Anxiety', 'Sleep disturbance', 'Heart palpitations', 'High blood pressure',
  'Chest pain', 'Low libido', 'Erectile dysfunction', 'Fatigue',
  'Mood swings', 'Acne', 'Water retention', 'None of the above'
];
const SymptomsSelector = ({ selectedSymptoms, onChange }) => {
    const handleSymptomToggle = (symptom) => {
        let newSelection;
        if (symptom === 'None of the above') {
            newSelection = selectedSymptoms.includes(symptom) ? [] : ['None of the above'];
        } else {
            if (selectedSymptoms.includes(symptom)) {
                newSelection = selectedSymptoms.filter((s) => s !== symptom);
            } else {
                newSelection = [...selectedSymptoms.filter(s => s !== 'None of the above'), symptom];
            }
        }
        onChange(newSelection);
    };
    return (
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            {SymptomsList.map(symptom => (
                <button
                    key={symptom}
                    type="button"
                    onClick={() => handleSymptomToggle(symptom)}
                    className={`px-4 py-3 rounded-lg text-sm font-medium transition-all duration-200 border focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-gray-900 focus:ring-cyan-500 ${selectedSymptoms.includes(symptom) ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500' : 'bg-gray-800/50 text-gray-300 border-gray-700 hover:bg-gray-700/70 hover:border-gray-600'}`}
                >
                    {symptom}
                </button>
            ))}
        </div>
    );
};
// --- A/B TEST: card-timing (A = pay after details [control], B = pay first) ---
const AB_CARD_TIMING = (() => {
  try {
    const p = new URLSearchParams(window.location.search).get('v');
    if (p === 'A' || p === 'B') { return p; } // manual preview override only, not persisted
    return 'A'; // Variant A (pay-second) locked in as winner — was a 50/50 A/B split
  } catch (e) { return 'A'; }
})();
// --- PAYMENT SCREEN: trust + personal preview (pay-screen test) ---
const DR_PHOTO_URL = ''; // paste a photo URL here to show Dr. T's photo on the payment screen
const YOUTUBE_URL = ''; // paste the YouTube channel URL here
// Price-display A/B test: 'A' = price only on the payment screen (current), 'B' = price also shown on the intro.
// 50/50, remembered per browser; ?pv=A or ?pv=B forces a variant for previewing.
const AB_PRICE = (() => {
  try {
    const p = new URLSearchParams(window.location.search).get('pv');
    if (p === 'A' || p === 'B') return p;
    let v = localStorage.getItem('ab_price');
    if (v !== 'A' && v !== 'B') { v = Math.random() < 0.5 ? 'A' : 'B'; localStorage.setItem('ab_price', v); }
    return v;
  } catch (e) { return 'A'; }
})();
const timingWord = (t) => !t ? '' : /^Peak/.test(t) ? 'peak' : /^Mid/.test(t) ? 'mid-cycle' : /^Trough/.test(t) ? 'trough' : '';
const payPreviewItems = (fd) => {
  const items = [];
  const L = (fd && fd.labs) || {};
  const U = (fd && fd.units) || DEFAULT_UNITS;
  const tw = timingWord(fd && fd.bloodTestTiming);
  if (L.freeTestosterone) items.push('Your Free T of ' + L.freeTestosterone + ' ' + U.freeTestosterone + (tw ? ', read for a ' + tw + ' draw' : ', read for when your blood was drawn'));
  const extra = [];
  if (L.estradiol) extra.push('estradiol of ' + L.estradiol + ' ' + U.estradiol);
  if (L.hematocrit) extra.push('hematocrit of ' + L.hematocrit + (U.hematocrit === '%' ? '%' : ' ' + U.hematocrit));
  if (extra.length) items.push('Your ' + extra.join(' and ') + ', and what they mean together');
  const n = (fd && fd.symptoms && fd.symptoms.length) || 0;
  items.push(n ? 'Which pattern your ' + n + ' symptom' + (n === 1 ? ' fits' : 's fit') + ' in Dr. Terranella’s framework' : 'Which pattern your numbers fit in Dr. Terranella’s framework');
  if (fd && fd.primaryGoal) items.push('Where you stand on your goal: ' + String(fd.primaryGoal).toLowerCase());
  items.push('4–5 questions to bring to your prescriber');
  return items;
};
// --- MAIN APP COMPONENT ---
const App = () => {
    const [appState, setAppState] = useState('INTRO');
    const [currentStep, setCurrentStep] = useState(1);
    const [analysisSession, setAnalysisSession] = useState(null);

    const [formData, setFormData] = useState({
        injectionFrequency: '',
        bloodTestTiming: '',
        labs: { totalTestosterone: '', freeTestosterone: '', estradiol: '', hematocrit: '', shbg: '' },
        units: { totalTestosterone: 'ng/dL', freeTestosterone: 'pg/mL', estradiol: 'pg/mL', hematocrit: '%' },
        symptoms: [],
        weeklyDose: '',
        e2TestType: '',
        recentDonation: '',
        primaryGoal: '',
        goalProgress: '',
    });
    const [analysisResult, setAnalysisResult] = useState('');
    const [error, setError] = useState('');
    const [bypassCode, setBypassCode] = useState('');
    const [showPaid, setShowPaid] = useState(false);
    const analyzingMessages = [
      'Correlating hematocrit with your injection frequency...',
      'Analyzing estradiol levels against reported symptoms...',
      'Applying Dr. Terranella\'s published TRT framework...',
      'Cross-referencing biomarkers with your current protocol...',
      'Writing your questions for your prescriber...',
      'Still working on your analysis, please hold tight...',
      'Almost there, finalizing your personalized report...'
    ];
    const [analyzingText, setAnalyzingText] = useState(analyzingMessages[0]);
    const TOTAL_STEPS = 3;
    const PAYMENT_URL = 'https://buy.stripe.com/cNi5kE6I9bAX2Q5emt2Fa05';
    const PAYMENT_URL_TAGGED = `${PAYMENT_URL}${PAYMENT_URL.includes('?') ? '&' : '?'}client_reference_id=ct_${AB_CARD_TIMING}_pv${AB_PRICE}`;
    const BYPASS_CODES = []; // old access codes expired and were removed; codes are now Stripe promo codes
    const endSessionAndReset = useCallback(() => {
        localStorage.removeItem('analysisSession');
        setAnalysisSession(null);
        window.location.reload();
    }, []);
    const handleResetWithConfirmation = () => {
        const userConfirmed = window.confirm(
            "Are you sure you want to start a new analysis? Your current report will be cleared from this browser session."
        );
        if (userConfirmed) {
            trackEvent('session_reset_confirmed');
            endSessionAndReset();
        } else {
            trackEvent('session_reset_cancelled');
        }
    };
    const processAnalysisResult = useCallback((result, dataToAnalyze, currentSession) => {
        if (result && result.toLowerCase().startsWith('error:')) {
            setError(result);
            setAnalysisResult('');
            setAppState('AWAITING_PAYMENT');
        } else if (result) {
            setAnalysisResult(result);
            const updatedSession = { ...currentSession, result, formData: dataToAnalyze };
            setAnalysisSession(updatedSession);
            localStorage.setItem('analysisSession', JSON.stringify(updatedSession));
            setAppState('RESULT');
        } else {
            setError("The analysis returned an empty result. This might be due to a temporary issue with the AI model or a problem with authorization. Please try again.");
            setAppState('AWAITING_PAYMENT');
        }
    }, []);

    const runAnalysis = useCallback(async (dataToAnalyze, currentSession) => {
        if (!currentSession) {
            setError("Your session has expired. Please start a new analysis.");
            endSessionAndReset();
            return;
        }
        setAppState('ANALYZING');
        try {
            const result = await analyzeLabResults(dataToAnalyze);
            processAnalysisResult(result, dataToAnalyze, currentSession);
        } catch (err) {
            setError('An unexpected error occurred during analysis. Please try again.');
            console.error(err);
            setAppState('AWAITING_PAYMENT');
        }
    }, [endSessionAndReset, processAnalysisResult]);
    useEffect(() => {
        trackEvent('page_view');
    }, []);
    useEffect(() => {
        if (appState === 'FORM') {
            trackEvent('form_step_viewed', { step: currentStep, ab_variant: AB_CARD_TIMING });
        }
    }, [appState, currentStep]);
    useEffect(() => {
        if (appState === 'ANALYZING') {
            let messageIndex = 0;
            const intervalId = setInterval(() => {
                messageIndex = (messageIndex + 1) % analyzingMessages.length;
                setAnalyzingText(analyzingMessages[messageIndex]);
            }, 2500); // Change message every 2.5 seconds
            return () => clearInterval(intervalId);
        }
    }, [appState, analyzingMessages]);
    useEffect(() => {
        const urlParams = new URLSearchParams(window.location.search);
        const stripeSessionId = urlParams.get('session_id');
        if (stripeSessionId && stripeSessionId.startsWith('cs_')) { try { localStorage.setItem('paymentRef', stripeSessionId); localStorage.removeItem('analysesRemaining'); } catch (e) {} }
        const storedSessionJSON = localStorage.getItem('analysisSession');
        if (stripeSessionId?.startsWith('cs_') && storedSessionJSON) {
            setAppState('VERIFYING_PAYMENT');
            trackEvent('purchase_completed', { ab_variant: AB_CARD_TIMING, value: 19.99, currency: 'USD' });
            window.history.replaceState({}, document.title, window.location.pathname);
            try {
                const session = JSON.parse(storedSessionJSON);
                if (session.expiry > Date.now() && !session.result) {
                    const updatedSession = { ...session, paymentConfirmed: true };
                    localStorage.setItem('analysisSession', JSON.stringify(updatedSession));
                    setAnalysisSession(updatedSession);
                    if (updatedSession.formData) {
                        setFormData(updatedSession.formData);
                        runAnalysis(updatedSession.formData, updatedSession);
                    } else {
                        // Variant B: paid before entering details -- collect them now
                        setAppState('FORM');
                    }
                    return;
                }
            } catch (e) {
                console.error("Error handling payment redirect:", e);
            }
            // The saved session is expired, unreadable, or already holds a finished report (for example a
            // returning buyer who paid through a direct link). Start a fresh paid session instead of hanging.
            const freshSession = { token: crypto.randomUUID(), expiry: Date.now() + 7 * 24 * 60 * 60 * 1000, paymentConfirmed: true, formData: null };
            localStorage.setItem('analysisSession', JSON.stringify(freshSession));
            setAnalysisSession(freshSession);
            setAppState('FORM');
        }
        else if (stripeSessionId?.startsWith('cs_')) {
            // Paid on Stripe but no saved session in this browser (different device, incognito, or checkout retry).
            trackEvent('purchase_completed', { ab_variant: AB_CARD_TIMING, value: 19.99, currency: 'USD', recovered: 'no_session' });
            window.history.replaceState({}, document.title, window.location.pathname);
            const rescueSession = { token: crypto.randomUUID(), expiry: Date.now() + 7 * 24 * 60 * 60 * 1000, paymentConfirmed: true, formData: null };
            localStorage.setItem('analysisSession', JSON.stringify(rescueSession));
            setAnalysisSession(rescueSession);
            setAppState('FORM');
        }
        else if (storedSessionJSON) {
            try {
                const session = JSON.parse(storedSessionJSON);
                if (session.expiry > Date.now()) {
                    setAnalysisSession(session);
                    if (session.formData) setFormData(session.formData);
                    if (session.result) {
                        setAnalysisResult(session.result);
                        setAppState('RESULT');
                    } else if (session.paymentConfirmed && !session.formData) {
                        // Variant B: already paid, still needs to enter details
                        setAppState('FORM');
                    } else {
                        setAppState('AWAITING_PAYMENT');
                    }
                } else {
                    localStorage.removeItem('analysisSession');
                }
            } catch (e) {
                console.error("Failed to parse analysis session:", e);
                localStorage.removeItem('analysisSession');
            }
        }
    }, [runAnalysis]);
    const handleNext = () => currentStep < TOTAL_STEPS && setCurrentStep(currentStep + 1);
    const handleBack = () => currentStep > 1 && setCurrentStep(currentStep - 1);
    const handleLabChange = (e) => setFormData(prev => ({ ...prev, labs: { ...prev.labs, [e.target.name]: e.target.value } }));
    const handleUnitChange = (key, unit) => setFormData(prev => ({ ...prev, units: { ...(prev.units || DEFAULT_UNITS), [key]: unit } }));
    const handleFrequencyChange = (e) => setFormData(prev => ({ ...prev, injectionFrequency: e.target.value }));
    const handleTimingChange = (e) => setFormData(prev => ({ ...prev, bloodTestTiming: e.target.value }));
    const handleSymptomChange = (symptoms) => setFormData(prev => ({ ...prev, symptoms }));
    const handleField = (name) => (e) => setFormData(prev => ({ ...prev, [name]: e.target.value }));

    const handleAttemptAnalysis = () => {
        if (!formData.labs.freeTestosterone || !formData.labs.estradiol || !formData.labs.hematocrit) {
            setError('Please fill in at least Free T, Estradiol, and Hematocrit values.');
            return;
        }
        {
            const U0 = formData.units || DEFAULT_UNITS;
            const warn = [];
            const tt = parseFloat(formData.labs.totalTestosterone);
            const ft = parseFloat(formData.labs.freeTestosterone);
            const e2 = parseFloat(formData.labs.estradiol);
            const hct = parseFloat(formData.labs.hematocrit);
            if (U0.totalTestosterone === 'ng/dL' && tt > 0 && tt < 60) warn.push('Total T of ' + tt + ' looks like nmol/L (UK/EU/Canada/Australia), not ng/dL');
            if (U0.freeTestosterone === 'pg/mL' && ft > 0 && ft < 2) warn.push('Free T of ' + ft + ' looks like nmol/L, not pg/mL');
            if (U0.estradiol === 'pg/mL' && e2 > 150) warn.push('Estradiol of ' + e2 + ' may be pmol/L, not pg/mL');
            if (U0.hematocrit === '%' && hct > 0 && hct < 1) warn.push('Hematocrit of ' + hct + ' looks like L/L (a fraction), not %');
            if (warn.length) {
                const proceed = window.confirm('Please double-check your units:\n\n- ' + warn.join('\n- ') + '\n\nUse the unit dropdown next to each value to match your lab report.' + '\n\nOK = continue anyway.  Cancel = go back and fix.');
                trackEvent(proceed ? 'unit_warning_continued' : 'unit_warning_back', { count: warn.length, ab_variant: AB_CARD_TIMING });
                if (!proceed) return;
            }
        }
        setError('');
        trackEvent('analysis_attempt', { ab_variant: AB_CARD_TIMING });

        // Variant B (pay-first): payment already confirmed -- run analysis now.
        if (analysisSession && analysisSession.paymentConfirmed) {
            const updatedSession = { ...analysisSession, formData };
            setAnalysisSession(updatedSession);
            localStorage.setItem('analysisSession', JSON.stringify(updatedSession));
            runAnalysis(formData, updatedSession);
            return;
        }

        // Second analysis included with a recent purchase: skip the payment screen.
        // The server re-verifies the purchase and enforces the 2-analysis cap.
        {
            let storedRef = '';
            let remainingCount = NaN;
            try { storedRef = localStorage.getItem('paymentRef') || ''; remainingCount = parseInt(localStorage.getItem('analysesRemaining') || '', 10); } catch (e) {}
            if (storedRef && remainingCount > 0) {
                const includedSession = { token: crypto.randomUUID(), expiry: Date.now() + 7 * 24 * 60 * 60 * 1000, paymentConfirmed: true, formData: formData };
                setAnalysisSession(includedSession);
                localStorage.setItem('analysisSession', JSON.stringify(includedSession));
                trackEvent('included_analysis_used', { ab_variant: AB_CARD_TIMING });
                runAnalysis(formData, includedSession);
                return;
            }
        }

        const newSession = {
            token: crypto.randomUUID(),
            expiry: Date.now() + 7 * 24 * 60 * 60 * 1000, // 7 days
            paymentConfirmed: false,
            formData: formData,
        };
        setAnalysisSession(newSession);
        localStorage.setItem('analysisSession', JSON.stringify(newSession));
        setAppState('AWAITING_PAYMENT');
    };
    const renderContent = () => {
        const U = formData.units || DEFAULT_UNITS;
        switch (appState) {
            case 'INTRO':
                return (
                    <div className="text-center animate-fade-in">
                        <h1 className="text-4xl sm:text-5xl font-bold text-center text-transparent bg-clip-text bg-gradient-to-tr from-cyan-400 to-blue-500 mb-4">TRT Lab Analyzer</h1>
                        <p className="text-lg text-gray-400 max-w-2xl mx-auto mb-3">Get an AI-powered analysis of your TRT lab results. A one-time payment unlocks your personalized report (includes 2 analyses within 7 days), designed to help you prepare for a discussion with your doctor. This is not medical advice.</p>
                        {AB_PRICE === 'B' && <p className="text-base font-semibold text-white mb-3">$19.99 one-time &middot; includes 2 analyses within 7 days</p>}
                        <p className="text-sm text-cyan-300 max-w-xl mx-auto mb-8">Have your most recent testosterone panel handy — you’ll enter your Free T, Estradiol, and Hematocrit values. Takes about 2 minutes.</p>
                        <button onClick={() => {
                            trackEvent('start_analysis_clicked', { ab_variant: AB_CARD_TIMING });
                            if (AB_CARD_TIMING === 'B') {
                                const newSession = { token: crypto.randomUUID(), expiry: Date.now() + 7 * 24 * 60 * 60 * 1000, paymentConfirmed: false, formData: null };
                                setAnalysisSession(newSession);
                                localStorage.setItem('analysisSession', JSON.stringify(newSession));
                                setAppState('AWAITING_PAYMENT');
                            } else {
                                setAppState('FORM');
                            }
                        }} className="group relative inline-flex items-center justify-center px-8 py-3 text-lg font-bold text-white bg-gradient-to-tr from-cyan-500 to-blue-600 rounded-lg shadow-lg hover:shadow-cyan-500/50 transition-shadow duration-300">
                            <SparklesIcon className="w-6 h-6 mr-3 transform transition-transform duration-300 group-hover:rotate-12" />
                            Start Analysis & Get Report
                        </button>
                    </div>
                );
            case 'FORM':
                return (
                    <div className="w-full max-w-2xl mx-auto animate-fade-in">
                        <div className="max-w-md mx-auto mb-4">
                          <div className="flex justify-between items-center mb-1.5">
                            <span className="text-xs text-cyan-300 font-medium">Step {currentStep} of {TOTAL_STEPS}</span>
                            <span className="text-xs text-cyan-200">{currentStep === TOTAL_STEPS ? 'Last step — almost done!' : currentStep === TOTAL_STEPS - 1 ? 'Almost there' : 'Just a few quick questions'}</span>
                          </div>
                          <div className="w-full h-1.5 bg-gray-700/60 rounded-full overflow-hidden">
                            <div className="h-full bg-gradient-to-r from-cyan-500 to-blue-500 rounded-full transition-all duration-300" style={{ width: ((currentStep / TOTAL_STEPS) * 100) + '%' }} />
                          </div>
                        </div>
                        <StepIndicator currentStep={currentStep} totalSteps={TOTAL_STEPS} />
                        <div className="bg-gray-900/50 backdrop-blur-xl p-6 sm:p-8 rounded-lg shadow-2xl border border-cyan-500/20">
                            {analysisSession?.paymentConfirmed && !analysisResult && <div className="bg-green-500/20 text-green-300 border border-green-500/50 p-3 rounded-lg mb-6 text-sm">Payment received — enter your labs below to unlock your report.</div>}
                            {error && <div className="bg-red-500/20 text-red-300 border border-red-500/50 p-3 rounded-lg mb-6 text-sm">{error}</div>}

                            {currentStep === 1 && (
                                <div className="animate-slide-up">
                                    <h2 className="text-2xl font-bold text-cyan-400 mb-1">Your Protocol</h2>
                                    <p className="text-gray-400 mb-6">Tell us about your current TRT regimen.</p>
                                    <div className="space-y-6">
                                        <div>
                                            <label htmlFor="injectionFrequency" className="block text-sm font-medium text-gray-300 mb-2">How often do you inject Testosterone?</label>
                                            <select id="injectionFrequency" name="injectionFrequency" value={formData.injectionFrequency} onChange={handleFrequencyChange} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition">
                                                <option value="">Select frequency...</option>
                                                {Object.values(InjectionFrequency).map(freq => <option key={freq} value={freq}>{freq}</option>)}
                                            </select>
                                        </div>
                                        <div>
                                            <label htmlFor="bloodTestTiming" className="block text-sm font-medium text-gray-300 mb-2">When was this blood test taken relative to your injection?</label>
                                            <select id="bloodTestTiming" name="bloodTestTiming" value={formData.bloodTestTiming} onChange={handleTimingChange} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition">
                                                <option value="">Select timing...</option>
                                                {Object.values(BloodTestTiming).map(time => <option key={time} value={time}>{time}</option>)}
                                            </select>
                                        </div>
                                        <div>
                                            <label htmlFor="weeklyDose" className="block text-sm font-medium text-gray-300 mb-2">Total weekly testosterone dose in mg <span className="text-gray-500">(optional)</span></label>
                                            <input type="number" min="0" id="weeklyDose" value={formData.weeklyDose || ''} onChange={handleField('weeklyDose')} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition" placeholder="e.g., 120" />
                                        </div>
                                    </div>
                                </div>
                            )}
                            {currentStep === 2 && (
                                <div className="animate-slide-up">
                                    <h2 className="text-2xl font-bold text-cyan-400 mb-1">Your Lab Results</h2>
                                    <p className="text-gray-400 mb-3">Enter your most recent bloodwork values exactly as they appear on your lab report.</p>
                                    <div className="bg-cyan-500/10 border border-cyan-500/30 text-cyan-200 text-sm rounded-lg p-3 mb-6"><strong>Outside the US?</strong> UK, EU, Canadian and Australian labs usually report in nmol/L and pmol/L. Choose your lab’s unit in the dropdown next to each value and we automatically convert everything to the US scale (ng/dL, pg/mL) before analyzing.</div>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-6">
                                        <div>
                                            <div className="flex items-center justify-between mb-2">
                                                <label htmlFor="totalTestosterone" className="block text-sm font-medium text-gray-300">Total T</label>
                                                <select aria-label="Total T units" value={U.totalTestosterone} onChange={(e) => handleUnitChange('totalTestosterone', e.target.value)} className="bg-gray-800/70 border border-gray-700 text-gray-300 text-xs rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-cyan-500">
                                                    {LAB_UNITS.totalTestosterone.options.map(o => <option key={o} value={o}>{o}</option>)}
                                                </select>
                                            </div>
                                            <input type="number" min="0" name="totalTestosterone" id="totalTestosterone" value={formData.labs.totalTestosterone} onChange={handleLabChange} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition" placeholder="optional" />
                                        </div>
                                        <div>
                                            <div className="flex items-center justify-between mb-2">
                                                <label htmlFor="freeTestosterone" className="block text-sm font-medium text-gray-300">Free T <span className="text-gray-500">(required)</span></label>
                                                <select aria-label="Free T units" value={U.freeTestosterone} onChange={(e) => handleUnitChange('freeTestosterone', e.target.value)} className="bg-gray-800/70 border border-gray-700 text-gray-300 text-xs rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-cyan-500">
                                                    {LAB_UNITS.freeTestosterone.options.map(o => <option key={o} value={o}>{o}</option>)}
                                                </select>
                                            </div>
                                            <input type="number" min="0" name="freeTestosterone" id="freeTestosterone" value={formData.labs.freeTestosterone} onChange={handleLabChange} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition" placeholder="e.g., 25.5" required />
                                        </div>
                                        <div>
                                            <div className="flex items-center justify-between mb-2">
                                                <label htmlFor="estradiol" className="block text-sm font-medium text-gray-300">Estradiol <span className="text-gray-500">(required)</span></label>
                                                <select aria-label="Estradiol units" value={U.estradiol} onChange={(e) => handleUnitChange('estradiol', e.target.value)} className="bg-gray-800/70 border border-gray-700 text-gray-300 text-xs rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-cyan-500">
                                                    {LAB_UNITS.estradiol.options.map(o => <option key={o} value={o}>{o}</option>)}
                                                </select>
                                            </div>
                                            <input type="number" min="0" name="estradiol" id="estradiol" value={formData.labs.estradiol} onChange={handleLabChange} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition" placeholder="e.g., 35" required />
                                        </div>
                                        <div>
                                            <div className="flex items-center justify-between mb-2">
                                                <label htmlFor="hematocrit" className="block text-sm font-medium text-gray-300">Hematocrit <span className="text-gray-500">(required)</span></label>
                                                <select aria-label="Hematocrit units" value={U.hematocrit} onChange={(e) => handleUnitChange('hematocrit', e.target.value)} className="bg-gray-800/70 border border-gray-700 text-gray-300 text-xs rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-cyan-500">
                                                    {LAB_UNITS.hematocrit.options.map(o => <option key={o} value={o}>{o}</option>)}
                                                </select>
                                            </div>
                                            <input type="number" min="0" name="hematocrit" id="hematocrit" value={formData.labs.hematocrit} onChange={handleLabChange} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition" placeholder="e.g., 48.5" required />
                                        </div>
                                        <div>
                                            <div className="flex items-center justify-between mb-2">
                                                <label htmlFor="shbg" className="block text-sm font-medium text-gray-300">SHBG <span className="text-gray-500">(optional)</span></label>
                                                <span className="text-gray-500 text-xs px-2 py-1">nmol/L</span>
                                            </div>
                                            <input type="number" min="0" name="shbg" id="shbg" value={formData.labs.shbg || ''} onChange={handleLabChange} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition" placeholder="optional" />
                                            <p className="text-xs text-gray-500 mt-1">If you have it, we use it to double-check your Free T.</p>
                                        </div>
                                    </div>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-6 mt-6">
                                        <div>
                                            <label htmlFor="e2TestType" className="block text-sm font-medium text-gray-300 mb-2">Estradiol test type</label>
                                            <select id="e2TestType" value={formData.e2TestType || ''} onChange={handleField('e2TestType')} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition">
                                                <option value="">Not sure</option>
                                                <option value="LC/MS (sensitive)">LC/MS (sensitive)</option>
                                                <option value="Standard immunoassay">Standard</option>
                                            </select>
                                        </div>
                                        <div>
                                            <label htmlFor="recentDonation" className="block text-sm font-medium text-gray-300 mb-2">Blood donation before this test</label>
                                            <select id="recentDonation" value={formData.recentDonation || ''} onChange={handleField('recentDonation')} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition">
                                                <option value="">Select...</option>
                                                <option value="I don't donate blood">I don't donate blood</option>
                                                <option value="Donated within 3 weeks before this test">Donated within 3 weeks before this test</option>
                                                <option value="Donated more than 3 weeks before this test">Donated more than 3 weeks before</option>
                                            </select>
                                        </div>
                                    </div>
                                </div>
                            )}
                            {currentStep === 3 && (
                                <div className="animate-slide-up">
                                    <h2 className="text-2xl font-bold text-cyan-400 mb-1">Your Symptoms</h2>
                                    <p className="text-gray-400 mb-6">Select any symptoms you're currently experiencing.</p>
                                    <p className="text-sm text-cyan-300 mb-2">Optional, but it makes your report about <b>your</b> goal:</p>
                                    <div className="mb-6 grid grid-cols-1 md:grid-cols-2 gap-4 p-4 rounded-lg border border-cyan-700/50 bg-cyan-900/10">
                                        <div>
                                            <label htmlFor="primaryGoal" className="block text-sm font-medium text-gray-300 mb-2">Your main goal <span className="text-gray-500">(optional)</span></label>
                                            <select id="primaryGoal" value={formData.primaryGoal || ''} onChange={handleField('primaryGoal')} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition">
                                                <option value="">Choose one...</option>
                                                <option value="Energy / drive / motivation">Energy / drive / motivation</option>
                                                <option value="Libido / erections">Libido / erections</option>
                                                <option value="Mood / focus / mental clarity">Mood / focus / mental clarity</option>
                                                <option value="Muscle / body composition">Muscle / body composition</option>
                                                <option value="Fewer side effects (anxiety, sleep, hematocrit, estradiol)">Fewer side effects (anxiety, sleep, hematocrit, estradiol)</option>
                                                <option value="I feel good - checking I'm on the right dose">I feel good - checking I'm on the right dose</option>
                                            </select>
                                        </div>
                                        <div>
                                            <label htmlFor="goalProgress" className="block text-sm font-medium text-gray-300 mb-2">How close are you to that goal? <span className="text-gray-500">(optional)</span></label>
                                            <select id="goalProgress" value={formData.goalProgress || ''} onChange={handleField('goalProgress')} className="w-full bg-gray-800/70 border border-gray-700 text-white rounded-lg p-3 focus:ring-2 focus:ring-cyan-500 focus:border-cyan-500 transition">
                                                <option value="">Choose one...</option>
                                                <option value="I haven't started TRT yet">I haven't started TRT yet</option>
                                                <option value="No improvement yet">No improvement yet</option>
                                                <option value="Some improvement, but not where I want to be">Some improvement, but not where I want to be</option>
                                                <option value="Most of the way there">Most of the way there</option>
                                                <option value="I'm where I want to be (checking I'm not overdoing it)">I'm where I want to be (checking I'm not overdoing it)</option>
                                                <option value="It got better, then slipped back">It got better, then slipped back</option>
                                                <option value="Goal is improving, but I have side effects">Goal is improving, but I have side effects</option>
                                            </select>
                                        </div>
                                    </div>
                                    <SymptomsSelector selectedSymptoms={formData.symptoms} onChange={handleSymptomChange} />
                                </div>
                            )}
                            <div className="flex justify-between mt-8">
                                <button onClick={handleBack} disabled={currentStep === 1} className="flex items-center gap-2 px-6 py-2 bg-gray-700/50 border border-gray-600 text-gray-300 hover:bg-gray-600/50 hover:text-white rounded-lg transition-colors duration-200 disabled:opacity-50 disabled:cursor-not-allowed">
                                    <ChevronLeftIcon className="w-4 h-4" /> Back
                                </button>
                                {currentStep < TOTAL_STEPS ? (
                                    <button onClick={handleNext} className="flex items-center gap-2 px-6 py-2 bg-cyan-600/80 text-white hover:bg-cyan-600 rounded-lg transition-colors duration-200">
                                        Next <ChevronRightIcon className="w-4 h-4" />
                                    </button>
                                ) : (
                                    <button onClick={handleAttemptAnalysis} className="flex items-center gap-2 px-6 py-2 bg-green-600/80 text-white hover:bg-green-600 rounded-lg transition-colors duration-200 shadow-lg hover:shadow-green-500/40">
                                        <SparklesIcon className="w-5 h-5" /> Get My Analysis
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>
                );
            case 'AWAITING_PAYMENT':
                return (
                    <div className="w-full max-w-lg mx-auto animate-fade-in text-center">
                        <div className="bg-gray-900/50 backdrop-blur-xl p-8 rounded-lg shadow-2xl border border-cyan-500/20">
                            <ShieldCheckIcon className="w-16 h-16 mx-auto text-cyan-400 animate-pulse-icon mb-4" />
                            <h2 className="text-2xl font-bold text-cyan-400 mb-3">{analysisSession && !analysisSession.formData ? "Unlock your personalized analysis" : "Your personalized report is one step away"}</h2>
                            {analysisSession && analysisSession.formData ? (
                                <div className="text-left bg-gray-800/40 border border-gray-700/60 rounded-lg p-4 mb-4">
                                    <p className="text-sm font-semibold text-gray-200 mb-2">Your report will cover:</p>
                                    <ul className="text-sm text-gray-300 space-y-1.5 list-disc pl-5">
                                        {payPreviewItems(analysisSession.formData).map((t, i) => <li key={i}>{t}</li>)}
                                    </ul>
                                </div>
                            ) : (
                                <p className="text-gray-400 mb-4">Next, you&rsquo;ll enter your lab values and symptoms to generate your report.</p>
                            )}
                            <p className="text-white text-lg font-bold mb-1">$19.99 one-time</p>
                            <p className="text-sm text-cyan-300 mb-6">Includes 2 analyses within 7 days of purchase.</p>

                            {error && <div className="bg-red-500/20 text-red-300 border border-red-500/50 p-3 rounded-lg mb-6 text-sm text-left">{error}</div>}
                            <a href={PAYMENT_URL_TAGGED} onClick={() => trackEvent('proceed_to_payment', { ab_variant: AB_CARD_TIMING })} className="w-full flex items-center justify-center gap-3 px-6 py-4 bg-green-600 text-white font-bold rounded-lg shadow-lg hover:bg-green-500 transition-all duration-300 transform hover:scale-105">
                                <CreditCardIcon className="w-6 h-6" /> Pay Now & Get Report
                            </a>
                            <div className="mt-5 flex items-center justify-center gap-3">
                                {DR_PHOTO_URL ? <img src={DR_PHOTO_URL} alt="Dr. Robin Terranella" className="w-12 h-12 rounded-full object-cover border border-cyan-500/40" /> : null}
                                <p className="text-sm text-gray-300 text-left">Built on <span className="font-semibold text-white">Dr. Robin Terranella&rsquo;s</span> TRT framework{YOUTUBE_URL ? <> &mdash; the same approach he teaches on <a href={YOUTUBE_URL} target="_blank" rel="noopener noreferrer" className="text-cyan-400 hover:underline">YouTube</a></> : null}.</p>
                            </div>
                            <ul className="mt-4 text-xs text-gray-400 space-y-1">
                                <li>&#10003; No account needed</li>
                                <li>&#10003; Your labs aren&rsquo;t saved on our servers; your report stays in your browser</li>
                                <li>&#10003; Problem with your report? Email <a href="mailto:info@swintegrativemedicine.com" className="text-cyan-400 hover:underline">info@swintegrativemedicine.com</a></li>
                            </ul>
                            {!showPaid && !error && <button type="button" onClick={() => setShowPaid(true)} className="mt-5 text-xs text-gray-500 hover:text-gray-300 underline">Already paid?</button>}
                            <div className={showPaid || error ? "mt-6 pt-6 border-t border-gray-700/50" : "hidden"}>
                                <p className="text-sm text-gray-400 mb-3">Already paid? Enter your access code or Stripe payment ID:</p>
                                <div className="flex gap-2">
                                    <input
                                        type="text"
                                        value={bypassCode}
                                        onChange={(e) => setBypassCode(e.target.value)}
                                        placeholder="Enter code or pi_..."
                                        className="flex-1 px-4 py-2 bg-gray-800/70 border border-gray-600 rounded-lg text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-cyan-500 focus:border-transparent"
                                    />
                                    <button
                                        onClick={async () => {
                                            const trimmedCode = bypassCode.trim().replace(/\s/g, '');
                                            if (trimmedCode.startsWith('pi_')) {
                                                try {
                                                    const response = await fetch('/.netlify/functions/verify-payment', {
                                                        method: 'POST',
                                                        headers: { 'Content-Type': 'application/json' },
                                                        body: JSON.stringify({ paymentId: trimmedCode }),
                                                    });
                                                    const data = response.ok ? await response.json() : { verified: false };
                                                    if (!data.verified) {
                                                        if (data.expired) {
                                                            setError('This payment is older than 7 days and has expired. Please purchase a new analysis.');
                                                        } else {
                                                            setError('Payment ID could not be verified. Please check and try again.');
                                                        }
                                                        return;
                                                    }
                                                    trackEvent('payment_verified');
                                                    try { localStorage.setItem('paymentRef', trimmedCode); localStorage.removeItem('analysesRemaining'); } catch (e) {}
                                                    const storedSessionJSON = localStorage.getItem('analysisSession');
                                                    if (storedSessionJSON) {
                                                        try {
                                                            const session = JSON.parse(storedSessionJSON);
                                                            const updatedSession = { ...session, paymentConfirmed: true };
                                                            localStorage.setItem('analysisSession', JSON.stringify(updatedSession));
                                                            setAnalysisSession(updatedSession);
                                                            if (updatedSession.formData) {
                                                                setFormData(updatedSession.formData);
                                                                runAnalysis(updatedSession.formData, updatedSession);
                                                            } else {
                                                                setAppState('FORM');
                                                            }
                                                        } catch (e) {
                                                            setError('Something went wrong. Please try again.');
                                                        }
                                                    } else {
                                                        setError('No analysis session found. Please fill out the form first, then enter your payment ID.');
                                                    }
                                                } catch (error) {
                                                    setError('Payment verification failed. Please try again.');
                                                }
                                            } else if (BYPASS_CODES.find(c => c.code.toUpperCase() === trimmedCode.toUpperCase() && c.expiry > Date.now())) {
                                                trackEvent('bypass_code_used', { code: trimmedCode });
                                                const storedSessionJSON = localStorage.getItem('analysisSession');
                                                if (storedSessionJSON) {
                                                    try {
                                                        const session = JSON.parse(storedSessionJSON);
                                                        const updatedSession = { ...session, paymentConfirmed: true };
                                                        localStorage.setItem('analysisSession', JSON.stringify(updatedSession));
                                                        setAnalysisSession(updatedSession);
                                                        if (updatedSession.formData) {
                                                            setFormData(updatedSession.formData);
                                                            runAnalysis(updatedSession.formData, updatedSession);
                                                        } else {
                                                            setAppState('FORM');
                                                        }
                                                    } catch (e) {
                                                        setError('Something went wrong. Please try again.');
                                                    }
                                                } else {
                                                    setError('No analysis session found. Please fill out the form first, then enter your code.');
                                                }
                                            } else if (BYPASS_CODES.find(c => c.code.toUpperCase() === trimmedCode.toUpperCase() && c.expiry <= Date.now())) {
                                                setError('This access code has expired. Please purchase a new analysis.');
                                            } else {
                                                setError('Invalid access code. Please check and try again.');
                                            }
                                        }}
                                        className="px-5 py-2 bg-cyan-600 text-white font-semibold rounded-lg hover:bg-cyan-500 transition-colors duration-200"
                                    >
                                        Verify
                                    </button>
                                </div>
                            </div>
                            <div className="text-xs text-gray-500 mt-4">
                                <p>You will be redirected to Stripe for secure payment.</p>
                                <p className="mt-2">Having trouble? <a href="mailto:info@swintegrativemedicine.com" className="text-cyan-400 hover:underline">Contact Support</a></p>
                            </div>
                        </div>
                    </div>
                );
            case 'VERIFYING_PAYMENT':
                 return (
                    <div className="text-center animate-fade-in">
                        <div className="flex items-center justify-center space-x-3">
                           <svg className="animate-spin h-8 w-8 text-cyan-400" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                               <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                               <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                           </svg>
                           <h2 className="text-2xl font-bold text-cyan-400">Verifying Payment...</h2>
                        </div>
                        <p className="text-gray-400 mt-2">Thank you for your purchase. Please wait while we confirm your transaction.</p>
                    </div>
                );
            case 'ANALYZING':
                return (
                    <div className="text-center animate-fade-in">
                         <div className="flex items-center justify-center space-x-3">
                           <svg className="animate-spin h-8 w-8 text-cyan-400" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                               <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                               <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                           </svg>
                           <h2 className="text-2xl font-bold text-cyan-400">Analyzing Your Results...</h2>
                        </div>
                        <p className="text-gray-400 mt-2 h-6 transition-opacity duration-500">{analyzingText}</p>
                    </div>
                );
            case 'RESULT':
                return <ResultDisplay result={analysisResult} onReset={handleResetWithConfirmation} />;
        }
    };
    return (
        <div className="min-h-screen bg-gray-950 text-white flex flex-col items-center justify-center p-4 sm:p-6 font-sans">
            <main className="w-full max-w-4xl mx-auto">
                {renderContent()}
            </main>
        </div>
    );
};
const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(
    <React.StrictMode>
        <App />
    </React.StrictMode>
);
