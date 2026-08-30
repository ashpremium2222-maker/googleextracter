(() => {
  const form = document.getElementById('extract-form');
  const urlInput = document.getElementById('url-input');
  const inputShell = document.getElementById('input-shell');
  const extractBtn = document.getElementById('extract-btn');
  const clearBtn = document.getElementById('clear-btn');
  const errorBanner = document.getElementById('error-banner');
  const loadingState = document.getElementById('loading-state');
  const resultSection = document.getElementById('result-section');
  const resultName = document.getElementById('result-name');
  const resultFlag = document.getElementById('result-flag');
  const fieldPhone = document.getElementById('field-phone');
  const fieldAddress = document.getElementById('field-address');
  const fieldReviews = document.getElementById('field-reviews');
  const fieldRating = document.getElementById('field-rating');
  const fieldWebsite = document.getElementById('field-website');
  const outputText = document.getElementById('output-text');
  const copyBtn = document.getElementById('copy-btn');

  const NOT_AVAILABLE = 'Not Available';
  let isRequestInFlight = false;
  let currentController = null;

  // A quick client-side sanity check before we even hit the server —
  // catches obvious typos and non-Maps links early with a friendly nudge.
  function looksLikeMapsUrl(value) {
    let u;
    try {
      u = new URL(value);
    } catch {
      return false;
    }
    const host = u.hostname.toLowerCase();
    const shortLinkHosts = ['goo.gl', 'maps.app.goo.gl', 'g.page', 'app.goo.gl', 'share.google', 'g.co'];
    if (shortLinkHosts.includes(host)) return true;
    if (host.includes('google.')) {
      return host.startsWith('maps.') || u.pathname.startsWith('/maps') || u.searchParams.has('cid');
    }
    return false;
  }

  function setError(message) {
    if (!message) {
      errorBanner.hidden = true;
      errorBanner.textContent = '';
      inputShell.classList.remove('invalid');
      return;
    }
    errorBanner.hidden = false;
    errorBanner.textContent = message;
    inputShell.classList.add('invalid');
  }

  function setLoading(loading) {
    isRequestInFlight = loading;
    extractBtn.disabled = loading;
    extractBtn.classList.toggle('is-loading', loading);
    inputShell.classList.toggle('scanning', loading);
    urlInput.disabled = loading;
    loadingState.hidden = !loading;
    if (loading) {
      resultSection.hidden = true;
    }
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  function renderField(el, value, { isLink = false } = {}) {
    if (value === null || value === undefined || value === '') {
      el.textContent = NOT_AVAILABLE;
      el.classList.add('unavailable');
      return;
    }
    el.classList.remove('unavailable');
    if (isLink) {
      const safeHref = escapeHtml(value);
      el.innerHTML = `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${safeHref}</a>`;
    } else {
      el.textContent = value;
    }
  }

  function formatPhones(phones) {
    if (!phones || phones.length === 0) return null;
    return phones.join('  •  ');
  }

  function formatRating(rating, reviewCount) {
    if (rating === null || rating === undefined) return null;
    return `${rating.toFixed(1)}/5`;
  }

  function buildPlainText(data) {
    const phoneLine = data.phones && data.phones.length ? data.phones.join(', ') : NOT_AVAILABLE;
    const ratingLine = data.rating !== null && data.rating !== undefined ? `${data.rating.toFixed(1)}/5` : NOT_AVAILABLE;
    const reviewLine = data.reviewCount !== null && data.reviewCount !== undefined ? data.reviewCount.toLocaleString('en-US') : NOT_AVAILABLE;

    return [
      `Business Name: ${data.name || NOT_AVAILABLE}`,
      `Phone Number: ${phoneLine}`,
      `Location: ${data.address || NOT_AVAILABLE}`,
      `Google Review Count: ${reviewLine}`,
      `Google Rating: ${ratingLine}`,
      `Website: ${data.website || NOT_AVAILABLE}`,
    ].join('\n');
  }

  function renderResult(data) {
    resultName.textContent = data.name || 'Business name unavailable';
    resultFlag.textContent = 'Extracted';

    renderField(fieldPhone, formatPhones(data.phones));
    renderField(fieldAddress, data.address);
    renderField(fieldReviews, data.reviewCount !== null && data.reviewCount !== undefined ? data.reviewCount.toLocaleString('en-US') : null);
    renderField(fieldRating, formatRating(data.rating));
    renderField(fieldWebsite, data.website, { isLink: true });

    outputText.textContent = buildPlainText(data);
    resultSection.hidden = false;
    resultSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function extract(url) {
    currentController = new AbortController();
    const res = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      signal: currentController.signal,
    });

    let payload = null;
    try {
      payload = await res.json();
    } catch {
      // fall through to generic error below
    }

    if (!res.ok) {
      const message = (payload && payload.message) || 'Something went wrong while extracting this listing. Please try again.';
      throw new Error(message);
    }
    return payload;
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isRequestInFlight) return; // hard guard against duplicate submits

    const value = urlInput.value.trim();
    setError(null);

    if (!value) {
      setError('Paste a Google Maps or Business Profile link first.');
      urlInput.focus();
      return;
    }

    if (!looksLikeMapsUrl(value)) {
      setError("That doesn't look like a Google Maps or Business Profile link. Copy the link from the listing's Share button and try again.");
      urlInput.focus();
      return;
    }

    setLoading(true);
    try {
      const data = await extract(value);
      renderResult(data);
    } catch (err) {
      if (err.name !== 'AbortError') {
        setError(err.message || 'Something went wrong. Please try again.');
      }
    } finally {
      setLoading(false);
    }
  });

  urlInput.addEventListener('input', () => setError(null));

  clearBtn.addEventListener('click', () => {
    if (currentController) currentController.abort();
    form.reset();
    setError(null);
    setLoading(false);
    resultSection.hidden = true;
    urlInput.focus();
  });

  copyBtn.addEventListener('click', async () => {
    const text = outputText.textContent;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback for browsers/contexts without Clipboard API access.
      const range = document.createRange();
      range.selectNodeContents(outputText);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.execCommand('copy');
      selection.removeAllRanges();
    }
    copyBtn.classList.add('copied');
    setTimeout(() => copyBtn.classList.remove('copied'), 1600);
  });
})();
