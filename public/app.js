// DubMeter frontend: hash router + three views. No build step.
const $app = document.getElementById('app');
let catalog = null;
let pollTimer = null;
let routeToken = 0;

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (cents) => (cents == null ? '-' : `$${(cents / 100).toFixed(2)}`);
const perMin = (centsPerSec) => `$${((centsPerSec * 60) / 100).toFixed(2)}/min`;
const fmtT = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const secs = (s) => (s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);
const ago = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const langName = (code) => catalog?.languages[code]?.name || code;
const bandPill = (band) => `<span class="pill b-${band}">${{ new: 'NEW', partial: 'PARTIAL', memory: 'MEMORY' }[band]}</span>`;
const statusPill = (s) => `<span class="pill s-${s}">${esc(String(s).replace('_', ' '))}</span>`;

// ---------- per-browser access (no logins) ----------
const store = {
  get: (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch { return {}; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};
const myClients = () => store.get('dm.clients'); // { clientId: { token, company } }
function rememberClient(id, token, company) {
  const all = myClients();
  all[id] = { ...all[id], token: token ?? all[id]?.token, company: company ?? all[id]?.company, at: all[id]?.at || Date.now() };
  store.set('dm.clients', all);
}
function rememberJob(jobId, clientId) {
  const all = store.get('dm.jobs');
  all[jobId] = clientId;
  store.set('dm.jobs', all);
}
function tokenForPath(path) {
  let m = path.match(/^\/api\/clients\/(\w+)/);
  if (m) return myClients()[m[1]]?.token;
  m = path.match(/^\/api\/jobs\/(\w+)/);
  if (m) return myClients()[store.get('dm.jobs')[m[1]]]?.token;
}
const accessLink = (id) => `${location.origin}/#/client/${id}?t=${encodeURIComponent(myClients()[id]?.token || '')}`;

async function api(path, opts = {}) {
  const headers = {};
  if (opts.body && !(opts.body instanceof FormData)) headers['content-type'] = 'application/json';
  const token = tokenForPath(path);
  if (token) headers['x-client-token'] = token;
  const res = await fetch(path, {
    ...opts,
    headers,
    body: opts.body && !(opts.body instanceof FormData) ? JSON.stringify(opts.body) : opts.body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  return json;
}

function toast(msg, err = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = `toast${err ? ' err' : ''}`;
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.add('hidden'), 4500);
}

async function busy(btn, fn) {
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner"></span> ${label}`;
  try {
    await fn();
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
  }
}

function poll(fn, ms) {
  clearInterval(pollTimer);
  pollTimer = setInterval(fn, ms);
}

// ---------- router ----------
async function route() {
  clearInterval(pollTimer);
  const token = ++routeToken;
  let hash = location.hash.replace(/^#/, '') || '/';
  // Access link: #/client/<id>?t=<token> -> store the token, then drop it from the URL.
  const link = hash.match(/^\/client\/(\w+)\?t=([^&]+)/);
  if (link) {
    rememberClient(link[1], decodeURIComponent(link[2]));
    history.replaceState(null, '', `#/client/${link[1]}`);
    hash = `/client/${link[1]}`;
  }
  try {
    if (!catalog) catalog = await api('/api/catalog');
    let m;
    if ((m = hash.match(/^\/client\/([\w]+)/))) await clientView(m[1], token);
    else if ((m = hash.match(/^\/job\/([\w]+)/))) await jobView(m[1], token);
    else await homeView();
  } catch (e) {
    $app.innerHTML = `<div class="card"><h2>Something went wrong</h2><p class="muted">${esc(e.message)}</p></div>`;
  }
}
window.addEventListener('hashchange', route);
route();

// ---------- home ----------
async function homeView() {
  const clients = Object.entries(myClients()).map(([id, c]) => ({ id, ...c })).sort((a, b) => (b.at || 0) - (a.at || 0));
  const r = catalog.perSecondCents['hi-IN'];
  const langs = Object.entries(catalog.languages);
  $app.innerHTML = `
  <section class="hero">
    <div class="eyebrow">English → Hindi · Tamil · Bengali · Telugu</div>
    <h1>Dubbing for India's audience, billed by the finished second.</h1>
    <p class="muted">For course creators, SaaS teams and channels in the US, UK and beyond. Upload an episode, see a quote line by line,
    and pay only for approved audio. Lines you've already dubbed in earlier episodes come from your dub memory at a fraction of the price.</p>
  </section>

  <div class="card callout" style="margin-bottom:1rem">
    <h3>Try it with our sample episodes</h3>
    <p class="small" style="margin:.3rem 0 .5rem">Two short English lessons from a fictional US academy. Both start with the same intro.
      Download them: <b><a href="/samples/northwind-ep1-lists.wav" download>Episode 1: Lists</a> · <a href="/samples/northwind-ep2-for-loops.wav" download>Episode 2: For loops</a></b></p>
    <ol class="small" style="margin:0;padding-left:1.2rem;line-height:1.7">
      <li>Start as a client below. Pay in Checkout with <span class="mono">4242 4242 4242 4242</span>, any future date, any CVC, and a non-Indian billing address (e.g. 510 Townsend St, San Francisco, CA 94103, US).</li>
      <li>Upload Episode 1 with names and terms <span class="mono">Northwind Academy, Priya, Python</span>. Approve the quote, review, then deliver.</li>
      <li>Upload Episode 2: the repeated intro and outro come back as <b>MEMORY</b> at a fraction of the price.</li>
      <li>On your dashboard press <b>Close the month</b> to see the invoice, credits and card charge.</li>
    </ol>
  </div>

  <div class="grid g3">
    <div class="card rule"><h3>Memory you can check</h3><p class="muted small">Repeated lines (intros, outros, sponsor reads) are matched by text hash and edit distance, with no AI deciding.
      Every discounted line shows the episode and line it matched.</p></div>
    <div class="card rule"><h3>Never above the quote</h3><p class="muted small">Each line is billed for its delivered audio length, capped at the source length you were quoted.
      The software can't charge more than the quote.</p></div>
    <div class="card rule"><h3>Rejected lines are never billed</h3><p class="muted small">QC rejects aren't metered. If a line fails after the invoice is paid,
      a Stripe credit note is issued automatically and the line leaves memory.</p></div>
  </div>

  <div class="grid g2 section">
    <div class="card">
      <h2>Pricing</h2>
      <p class="muted small">Same rates for every language. Metered per second in Stripe Billing, invoiced monthly.</p>
      <table>
        <tr><th>Band</th><th>What it means</th><th class="num">Rate</th></tr>
        ${Object.entries(catalog.bands).map(([k, b]) => `<tr><td>${bandPill(k)}</td><td class="small">${esc(b.blurb)}</td><td class="num">${perMin(r[k])}</td></tr>`).join('')}
        <tr><td><span class="pill s-review">RUSH</span></td><td class="small">24-hour turnaround, added on top</td><td class="num">+${perMin(catalog.rushCents)}</td></tr>
      </table>
      <div class="callout section small"><b>${esc(catalog.packs.season.name)}:</b> ${esc(catalog.packs.season.description)}.
        Bought once in Checkout, stored as Stripe credit grants, and spent automatically on your monthly invoices.</div>
    </div>

    <form class="card" id="onboard">
      <h2>Start as a client</h2>
      <div class="grid g2">
        <div><label>Company</label><input type="text" name="company" required value="Northwind Academy" /></div>
        <div><label>Billing email</label><input type="email" name="email" required value="billing@northwind.example" /></div>
      </div>
      <label>Country</label>
      <select name="country">
        ${[['US', 'United States'], ['GB', 'United Kingdom'], ['CA', 'Canada'], ['AU', 'Australia'], ['AE', 'United Arab Emirates'], ['SG', 'Singapore'], ['DE', 'Germany']]
          .map(([c, n]) => `<option value="${c}">${n}</option>`).join('')}
      </select>
      <label>Target languages</label>
      <div class="checks">${langs.map(([code, l], i) => `<label class="check"><input type="checkbox" name="languages" value="${code}" ${i < 2 ? 'checked' : ''}/> ${l.name}</label>`).join('')}</div>
      <label>How do you want to pay?</label>
      <label class="choice"><input type="radio" name="pack" value="season" checked /> <b>${esc(catalog.packs.season.name)}</b>: ${esc(catalog.packs.season.description)}</label>
      <label class="choice"><input type="radio" name="pack" value="none" /> <b>Pay as you go</b>: save a card, billed monthly for usage</label>
      <div class="row section"><button class="primary" type="submit">Continue to Stripe Checkout →</button></div>
    </form>
  </div>

  ${clients.length ? `<div class="card section"><h2>Your clients</h2>
    <p class="muted small">Only clients created in this browser are listed. Use "Copy access link" on a dashboard to open one elsewhere.</p>
    <table>${clients.map((c) => `<tr><td><a href="#/client/${c.id}">${esc(c.company || c.id)}</a></td></tr>`).join('')}</table></div>` : ''}`;

  document.getElementById('onboard').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    busy(e.submitter, async () => {
      const { id, token, company, checkoutUrl } = await api('/api/clients', {
        method: 'POST',
        body: { company: f.get('company'), email: f.get('email'), country: f.get('country'), languages: f.getAll('languages'), pack: f.get('pack') },
      });
      rememberClient(id, token, company);
      location.href = checkoutUrl;
    });
  });
}

// ---------- client dashboard ----------
async function clientView(id, token) {
  const render = async () => {
    const d = await api(`/api/clients/${id}`);
    if (token !== routeToken) return;
    const { client, billing, jobs, memory, activity } = d;
    rememberClient(client.id, undefined, client.company);
    for (const j of jobs) rememberJob(j.id, client.id);
    const keepForm = document.getElementById('newjob');
    const clockTxt = billing.clock ? new Date(billing.clock.frozenTime * 1000).toUTCString().replace(' GMT', ' UTC') : '';
    const html = `
    <div class="row spread">
      <div><h1>${esc(client.company)}</h1>
        <div class="row small muted">${statusPill(client.status)} <span>${esc(client.email)}</span> <span>· ${esc(client.country || '')}</span>
        <span>· customer <span class="mono">${esc(client.stripeCustomerId || '')}</span></span>
        <button class="sm" id="copy-link" type="button">🔗 Copy access link</button></div></div>
      <div class="small muted" style="text-align:right">Test clock<br><b class="mono">${esc(clockTxt)}</b>
        ${billing.clock?.status === 'advancing' ? '<br><span class="spinner"></span> advancing…' : ''}</div>
    </div>

    <div class="grid g4 section">
      <div class="card stat"><div class="label">Prepaid credit</div><div class="value">${money(billing.creditBalanceCents)}</div><div class="sub">Stripe credit grants (metered)</div></div>
      <div class="card stat"><div class="label">This month so far</div><div class="value">${money(billing.preview?.subtotal)}</div><div class="sub">Invoice preview · due after credit ${money(billing.preview?.amountDue)}</div></div>
      <div class="card stat"><div class="label">Dub memory</div><div class="value">${memory.active}</div><div class="sub">approved lines reusable</div></div>
      <div class="card stat"><div class="label">Jobs</div><div class="value">${jobs.length}</div><div class="sub">${jobs.filter((j) => j.status === 'paid').length} paid</div></div>
    </div>

    <div class="grid g2 section">
      <div>
        <div id="newjob-slot"></div>
        <div class="card"><h2>Jobs</h2>
          ${jobs.length ? `<table><tr><th>Episode</th><th>Languages</th><th>Status</th><th class="num">Quote</th><th class="num">Billed</th></tr>
          ${jobs.map((j) => `<tr><td><a href="#/job/${j.id}">${esc(j.title)}</a>${j.rush ? ' <span class="pill s-review">rush</span>' : ''}</td>
            <td class="small">${j.languages.map(langName).join(', ')}</td><td>${statusPill(j.status)}</td>
            <td class="num">${money(j.quoteCents)}</td><td class="num">${money(j.billedCents)}</td></tr>`).join('')}</table>`
          : '<p class="muted">No jobs yet. Upload your first episode.</p>'}
        </div>
      </div>
      <div>
        <div class="card"><div class="row spread"><h2>Upcoming invoice</h2>
          <button id="close" class="primary" ${!client.subscriptionId || billing.clock?.status === 'advancing' ? 'disabled' : ''}>Close the month ⏩</button></div>
          <p class="muted small">Live from <span class="mono">invoices.createPreview</span>. "Close the month" advances this customer's Stripe test clock
            so the real invoice is generated, credits are applied and the card is charged.</p>
          ${billing.preview ? `<table>${billing.preview.lines.map((l) => `<tr><td class="small">${esc(l.description)}</td><td class="num">${money(l.amount)}</td></tr>`).join('') || '<tr><td class="muted small">No usage yet this period</td><td></td></tr>'}
            <tr class="total"><td>Subtotal</td><td class="num">${money(billing.preview.subtotal)}</td></tr>
            <tr><td class="small muted">Amount due after prepaid credit</td><td class="num">${money(billing.preview.amountDue)}</td></tr></table>`
          : `<p class="muted small">${esc(billing.previewError || (billing.clock?.status === 'advancing' ? 'Closing the month…' : 'No subscription yet.'))}</p>`}
        </div>
        <div class="card"><h2>Invoices</h2>
          ${billing.invoices.length ? `<table><tr><th>Invoice</th><th>Status</th><th class="num">Total</th><th class="num">Charged</th></tr>
          ${billing.invoices.map((i) => `<tr><td>${i.hostedUrl ? `<a href="${esc(i.hostedUrl)}" target="_blank" rel="noopener">${esc(i.number || i.id)}</a>` : esc(i.number || i.id)}
            <div class="small muted">${esc(i.billingReason || '')}</div></td><td>${statusPill(i.status)}</td><td class="num">${money(i.total)}</td><td class="num">${money(i.amountPaid)}</td></tr>`).join('')}</table>`
          : '<p class="muted small">None yet.</p>'}
        </div>
        <div class="card"><h2>Activity</h2><p class="muted small">What Stripe told us (webhooks) and what the app did.</p>
          <div class="feed">${activity.map((a) => `<div class="item"><div><span class="src ${a.source === 'webhook' ? 'src-webhook' : ''}">${esc(a.source)}</span><time>${ago(a.at)}</time></div><div>${esc(a.message)}</div></div>`).join('') || '<p class="muted small">Nothing yet.</p>'}</div>
        </div>
      </div>
    </div>`;
    $app.innerHTML = html;

    // Keep the upload form (and any chosen file) across refreshes.
    const slot = document.getElementById('newjob-slot');
    if (keepForm) slot.replaceWith(keepForm);
    else slot.outerHTML = newJobForm(client);
    if (!keepForm) bindNewJob(client);
    document.getElementById('copy-link')?.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(accessLink(id)); toast('Access link copied. Anyone with it can open this client.'); }
      catch { prompt('Copy this access link:', accessLink(id)); }
    });
    document.getElementById('close')?.addEventListener('click', (e) =>
      busy(e.currentTarget, async () => {
        await api(`/api/clients/${id}/close-month`, { method: 'POST' });
        toast('Test clock advancing. Watch the activity feed for the invoice webhooks.');
        render();
      }));
  };
  await render();
  poll(render, 5000);
}

function newJobForm(client) {
  const disabled = client.status !== 'active';
  return `<form class="card" id="newjob">
    <h2>New dubbing job</h2>
    ${disabled ? '<p class="callout small">Finish Stripe Checkout to activate this account before ordering.</p>' : ''}
    <label>Episode title</label><input type="text" name="title" placeholder="Ep 2: Arrays and loops" required />
    <label>Video or audio (English, up to 18 MB)</label><input type="file" name="media" accept="video/*,audio/*" required />
    <p class="small muted" style="margin:.35rem 0 0">No file handy? Download a sample: <a href="/samples/northwind-ep1-lists.wav" download>Episode 1: Lists</a> · <a href="/samples/northwind-ep2-for-loops.wav" download>Episode 2: For loops</a></p>
    <label>Names and terms <span class="muted small">(brand, people, products, so they're heard and spelled the same every episode)</span></label>
    <input type="text" name="terms" placeholder="Northwind Academy, Priya, Python" value="${esc((client.terms || []).join(', '))}" />
    <label>Languages</label>
    <div class="checks">${Object.entries(catalog.languages).map(([code, l]) => `<label class="check"><input type="checkbox" name="languages" value="${code}" ${client.languages.includes(code) ? 'checked' : ''}/> ${l.name}</label>`).join('')}</div>
    <label class="check" style="margin-top:.8rem;display:inline-flex"><input type="checkbox" name="rush" /> Rush (24h) +${perMin(catalog.rushCents)}</label>
    <div class="row section"><button class="primary" type="submit" ${disabled ? 'disabled' : ''}>Upload and get a quote</button></div>
  </form>`;
}

function bindNewJob(client) {
  document.getElementById('newjob').addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    fd.set('rush', e.target.rush.checked ? 'true' : 'false');
    busy(e.submitter, async () => {
      const { id } = await api(`/api/clients/${client.id}/jobs`, { method: 'POST', body: fd });
      rememberJob(id, client.id);
      location.hash = `#/job/${id}`;
    });
  });
}

// ---------- job ----------
const STEPS = ['transcribing', 'quoted', 'dubbing', 'review', 'delivered', 'paid'];
const STEP_LABEL = { transcribing: 'Transcribe', quoted: 'Quote', dubbing: 'Dub', review: 'Studio QC', delivered: 'Billed', paid: 'Paid' };

async function jobView(id, token) {
  let job, client;
  let curLang = null; // whose lines are shown
  let listen = null; // '' = original audio, else a language code

  const load = async () => {
    ({ job, client } = await api(`/api/jobs/${id}`));
  };

  const render = () => {
    if (token !== routeToken) return;
    const si = STEPS.indexOf(job.status);
    const working = ['transcribing', 'dubbing'].includes(job.status);
    curLang ??= job.languages[0];
    listen ??= curLang;
    $app.innerHTML = `
      <div class="small"><a href="#/client/${client.id}">← ${esc(client.company)}</a></div>
      <div class="row spread"><h1>${esc(job.title)}</h1><div>${statusPill(job.status)}</div></div>
      <div class="steps">${STEPS.map((s, i) => `<span class="${i < si ? 'done' : i === si ? 'now' : ''}">${STEP_LABEL[s]}</span>`).join('')}</div>
      ${job.status === 'failed' ? `<div class="card"><h2>Job failed</h2><p class="muted">${esc(job.error)}</p></div>` : ''}
      ${working ? `<div class="card"><h2><span class="spinner"></span> ${job.status === 'transcribing' ? 'Transcribing the English audio' : 'Translating and voicing with Sarvam'}</h2>
        <div class="log">${job.log.map((l) => `<div>${ago(l.at)} · ${esc(l.message)}</div>`).join('')}</div></div>` : ''}
      ${job.status === 'quoted' ? quoteSection(job) : ''}
      ${['review', 'delivered', 'paid'].includes(job.status) ? playerSection(job, listen) + linesSection(job, curLang) + billedSection(job) : ''}
    `;
    bind();
  };

  const bind = () => {
    document.getElementById('approve')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      await api(`/api/jobs/${id}/approve-quote`, { method: 'POST' });
      await refresh();
    }));
    document.querySelectorAll('[data-lang-tab]').forEach((b) => b.addEventListener('click', () => {
      listen = b.dataset.langTab;
      if (listen) curLang = listen;
      render();
    }));
    bindLines();
    syncPlayer();
  };

  const bindLines = () => {
    document.querySelectorAll('[data-decide]').forEach((b) => b.addEventListener('click', () => busy(b, async () => {
      await api(`/api/jobs/${id}/decide`, { method: 'POST', body: { lang: curLang, idx: Number(b.dataset.idx), decision: b.dataset.decide } });
      await refresh(true);
    })));
    document.getElementById('approve-passing')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      await api(`/api/jobs/${id}/decide`, { method: 'POST', body: { approvePassing: true } });
      await refresh(true);
    }));
    document.getElementById('deliver')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      await api(`/api/jobs/${id}/deliver`, { method: 'POST' });
      toast('Delivered. Meter events sent to Stripe.');
      await refresh();
    }));
    document.querySelectorAll('[data-dispute]').forEach((b) => b.addEventListener('click', () => {
      const reason = prompt('What is wrong with this line?', 'Mistranslated product name');
      if (reason == null) return;
      busy(b, async () => {
        const { credit } = await api(`/api/jobs/${id}/dispute`, { method: 'POST', body: { lang: curLang, idx: Number(b.dataset.idx), reason } });
        toast(`${credit.type === 'credit_note' ? 'Credit note' : 'Balance credit'} of ${money(credit.cents)} issued in Stripe.`);
        await refresh(true);
      });
    }));
  };

  // keepPlayer: re-render only the lines table so the video keeps playing.
  const refresh = async (keepPlayer = false) => {
    await load();
    if (keepPlayer && document.getElementById('lines')) {
      document.getElementById('lines').outerHTML = linesSection(job, curLang);
      bindLines();
    } else {
      render();
    }
  };

  await load();
  render();
  poll(async () => {
    if (!['transcribing', 'dubbing', 'delivered'].includes(job.status)) return;
    const before = job.status;
    await load();
    if (job.status !== before || ['transcribing', 'dubbing'].includes(job.status)) render();
  }, 2500);
}

function quoteSection(job) {
  const q = job.quote;
  const segs = job.segments;
  return `<div class="grid g2">
    <div class="card"><h2>Your quote</h2>
      <p class="muted small">Priced from live Stripe prices on the source length of each line. You are billed on the delivered audio, never above this.</p>
      <table><tr><th>Language</th><th>Band</th><th class="num">Seconds</th><th class="num">Rate</th><th class="num">Amount</th></tr>
      ${job.languages.map((lang) => Object.entries(q.byLang[lang].bands).filter(([, b]) => b.seconds).map(([band, b]) =>
        `<tr><td>${langName(lang)}</td><td>${bandPill(band)}</td><td class="num">${b.seconds}</td><td class="num">${perMin(b.rateCents)}</td><td class="num">${money(b.cents)}</td></tr>`).join('')).join('')}
      ${job.rush ? `<tr><td colspan="2">Rush surcharge</td><td class="num">${q.seconds}</td><td class="num">${perMin(q.rushRateCents)}</td><td class="num">${money(q.rushCents)}</td></tr>` : ''}
      <tr class="total"><td colspan="4">Maximum you can be billed</td><td class="num">${money(q.totalCents)}</td></tr></table>
      <div class="row section"><button class="primary" id="approve">Approve quote and start dubbing</button></div>
    </div>
    <div class="card"><h2>Line by line</h2>
      <p class="muted small">Matched against your approved dub memory by SHA-256 hash and edit distance.</p>
      <table><tr><th>Time</th><th>Line</th><th>${esc(langName(job.languages[0]))}</th></tr>
      ${segs.map((s) => { const l = job.langs[job.languages[0]].lines[s.idx]; return `<tr><td class="mono">${fmtT(s.start)}</td>
        <td>${esc(s.text)}${l.band !== 'new' ? `<div class="match">${l.band === 'memory' ? `hash <span class="mono">${s.hash.slice(0, 10)}…</span> =` : `${Math.round(l.score * 100)}% similar to`} "${esc(l.matchedText)}"</div>` : ''}</td>
        <td>${bandPill(l.band)}</td></tr>`; }).join('')}</table>
    </div></div>`;
}

function playerSection(job, lang) {
  const L = job.langs[lang];
  return `<div class="card"><div class="player">
    <div><video id="video" src="${esc(job.videoUrl)}" controls playsinline></video></div>
    <div>
      <h2>Listen</h2>
      <div class="tabs">
        <button data-lang-tab="" class="${lang === '' ? 'on' : ''}" id="orig-tab">Original</button>
        ${job.languages.map((l) => `<button data-lang-tab="${l}" class="${l === lang ? 'on' : ''}">${langName(l)}</button>`).join('')}
      </div>
      <p class="muted small">The dub track is stitched from Sarvam clips at each line's original timestamp. Press play on the video.</p>
      ${L?.mixUrl ? `<audio id="dub" src="${esc(L.mixUrl)}" preload="auto"></audio>` : ''}
      ${job.status === 'paid'
        ? `<div class="row">${job.languages.map((l) => `<a class="btn" href="/api/jobs/${job.id}/download/${l}?t=${encodeURIComponent(myClients()[job.clientId]?.token || '')}">⬇ ${langName(l)} master</a>`).join('')}</div>`
        : `<p class="small muted">🔒 Final masters unlock when the invoice is paid.</p>`}
    </div></div></div>`;
}

function linesSection(job, lang) {
  if (!lang) return '<div id="lines"></div>';
  const L = job.langs[lang];
  const review = job.status === 'review';
  const pending = L.lines.filter((l) => l.decision === 'pending').length;
  const allPending = job.languages.reduce((a, g) => a + job.langs[g].lines.filter((l) => l.decision === 'pending').length, 0);
  return `<div class="card" id="lines">
    <div class="row spread"><h2>${langName(lang)} lines</h2>
      ${review ? `<div class="row"><span class="small muted">${allPending} pending across all languages</span>
        <button id="approve-passing">Approve all with QC ≥ 4</button>
        <button class="primary" id="deliver" ${allPending ? 'disabled' : ''}>Deliver and bill</button></div>` : ''}
    </div>
    ${review ? '<p class="muted small">Studio QC: Gemini back-translates each line and flags drift. A reviewer decides. Rejected lines are never metered.</p>' : ''}
    <table><tr><th>Time</th><th>Source</th><th>Dub script</th><th>Band</th><th class="num">${job.status === 'review' ? 'Audio' : 'Billed'}</th><th>${review ? 'Decision' : 'Status'}</th></tr>
    ${L.lines.map((l) => {
      const s = job.segments[l.idx];
      const qcWarn = l.qc && l.qc.score < 4;
      return `<tr class="${l.decision === 'rejected' || l.credit ? 'rejected' : ''}">
        <td class="mono">${fmtT(s.start)}</td>
        <td class="small">${esc(s.text)}${l.band !== 'new' ? `<div class="match">${l.band === 'memory' ? 'reused from' : `${Math.round(l.score * 100)}% match to`} "${esc(l.matchedText)}"</div>` : ''}</td>
        <td><div class="dub">${esc(l.translation)}</div>
          ${l.qc ? `<div class="qc ${qcWarn ? 'warn' : ''}">QC ${l.qc.score}/5${l.qc.back ? ` · "${esc(l.qc.back)}"` : ''}${l.qc.issue ? ` · ${esc(l.qc.issue)}` : ''}</div>` : ''}
          ${l.audioUrl ? `<audio controls preload="none" src="${esc(l.audioUrl)}" style="height:28px;margin-top:.3rem;max-width:220px"></audio>` : ''}</td>
        <td>${bandPill(l.band)}</td>
        <td class="num small">${review ? `${(l.deliveredSeconds ?? 0).toFixed(1)}s` : l.decision === 'approved' ? `${l.billedSeconds}s<div class="muted">quoted ${l.quotedSeconds}s</div>` : '-'}</td>
        <td>${review
          ? `<div class="row" style="gap:.3rem"><button class="sm ok ${l.decision === 'approved' ? 'on' : ''}" data-decide="approved" data-idx="${l.idx}">✓</button>
             <button class="sm danger ${l.decision === 'rejected' ? 'on' : ''}" data-decide="rejected" data-idx="${l.idx}">✕</button></div>`
          : l.credit ? `<span class="pill s-rejected">credited ${money(l.credit.cents)}</span>`
          : l.decision === 'approved' ? (job.status === 'paid' ? `<button class="sm danger" data-dispute data-idx="${l.idx}">Report issue</button>` : statusPill('approved'))
          : statusPill(l.decision)}</td></tr>`;
    }).join('')}
    </table>
    ${review && pending ? `<p class="small muted">${pending} ${langName(lang)} line(s) still need a decision.</p>` : ''}
  </div>`;
}

function billedSection(job) {
  if (!job.billed) return '<div id="billed"></div>';
  const b = job.billed;
  return `<div class="grid g2 section" id="billed">
    <div class="card"><h2>Quote vs billed</h2>
      <table><tr><th>Language</th><th>Band</th><th class="num">Quoted</th><th class="num">Billed</th></tr>
      ${job.languages.map((lang) => Object.entries(b.byLang[lang].bands).filter(([band, x]) => x.seconds || job.quote.byLang[lang].bands[band].seconds).map(([band, x]) =>
        `<tr><td>${langName(lang)}</td><td>${bandPill(band)}</td><td class="num">${money(job.quote.byLang[lang].bands[band].cents)}</td><td class="num">${money(x.cents)}</td></tr>`).join('')).join('')}
      ${job.rush ? `<tr><td colspan="2">Rush</td><td class="num">${money(job.quote.rushCents)}</td><td class="num">${money(b.rushCents)}</td></tr>` : ''}
      <tr class="total"><td colspan="2">Total</td><td class="num">${money(job.quote.totalCents)}</td><td class="num">${money(b.totalCents)}</td></tr></table>
      ${job.status === 'delivered' ? '<p class="callout small section">Usage is on this month\'s invoice. Go to the client dashboard and press <b>Close the month</b> to invoice and charge it.</p>' : ''}
      ${job.status === 'paid' ? '<p class="callout green small section">✓ Paid. Stripe sent <span class="mono">invoice.paid</span> and the masters were unlocked.</p>' : ''}
    </div>
    <div class="card"><h2>Meter events sent</h2><p class="muted small">One event per language and band. The identifier makes retries safe, so a line is never billed twice.</p>
      <table><tr><th>Event</th><th class="num">Value</th></tr>
      ${b.meterEvents.map((m) => `<tr><td class="mono">${esc(m.event)}<div class="muted">${esc(m.identifier)}</div></td><td class="num">${m.seconds}s</td></tr>`).join('')}</table>
    </div></div>`;
}

// Keep the dub audio in step with the (muted) video.
function syncPlayer() {
  const v = document.getElementById('video');
  const a = document.getElementById('dub');
  if (!v) return;
  const origActive = document.getElementById('orig-tab')?.classList.contains('on');
  if (!a || origActive) {
    v.muted = false;
    return;
  }
  v.muted = true;
  const sync = () => {
    if (Math.abs(a.currentTime - v.currentTime) > 0.25) a.currentTime = v.currentTime;
  };
  v.addEventListener('play', () => { sync(); a.play().catch(() => {}); });
  v.addEventListener('pause', () => a.pause());
  v.addEventListener('seeked', sync);
  v.addEventListener('ratechange', () => { a.playbackRate = v.playbackRate; });
  v.addEventListener('timeupdate', sync);
}
