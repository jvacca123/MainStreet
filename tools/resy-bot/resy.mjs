// Minimal client for Resy's unofficial web API. It can change without notice.
export class ResyError extends Error {
  constructor(message, status = 0, retryAfterMs = 0) {
    super(message);
    this.status = status; // 0 = no HTTP response (network failure or timeout)
    this.retryAfterMs = retryAfterMs;
  }
}

export class Resy {
  constructor({ apiKey, token, email, password, baseUrl = 'https://api.resy.com' }) {
    if (!apiKey) throw new Error('RESY_API_KEY is not set (see README)');
    if (!token && !(email && password)) {
      throw new Error('Set RESY_AUTH_TOKEN, or RESY_EMAIL and RESY_PASSWORD');
    }
    Object.assign(this, { apiKey, token, email, password, baseUrl });
  }

  async request(method, path, { query, form, timeoutMs = 5000 } = {}) {
    const url = new URL(path, this.baseUrl);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    const headers = {
      Authorization: `ResyAPI api_key="${this.apiKey}"`,
      Accept: 'application/json',
      'User-Agent': 'personal-resy-bot/1.0', // Resy returns 500 when this is missing
    };
    if (this.token) {
      headers['X-Resy-Auth-Token'] = this.token;
      headers['X-Resy-Universal-Auth'] = this.token;
    }
    let res, text;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: form && new URLSearchParams(form),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      throw new ResyError(`${method} ${path}: ${err.cause?.message ?? err.message}`);
    }
    this.lastDateHeader = res.headers.get('date');
    if (!res.ok) {
      const retryAfter = Number(res.headers.get('retry-after')) * 1000 || 0;
      throw new ResyError(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`, res.status, retryAfter);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new ResyError(`${method} ${path}: response was not JSON`);
    }
  }

  async login() {
    if (!this.password || !this.email) throw new ResyError('Auth token expired; copy a new one from your browser', 401);
    const form = { email: this.email, password: this.password };
    this.token = undefined;
    let data;
    try {
      data = await this.request('POST', '/4/auth/password', { form });
    } catch (err) {
      if (err.status !== 404) throw err;
      data = await this.request('POST', '/3/auth/password', { form });
    }
    if (!data.token) throw new ResyError('Login succeeded but returned no token');
    this.token = data.token;
  }

  /** Returns the account, logging in first if there is no valid token. */
  async user() {
    if (!this.token) await this.login();
    try {
      return await this.request('GET', '/2/user');
    } catch (err) {
      if (err.status !== 401 && err.status !== 419) throw err;
      await this.login();
      return this.request('GET', '/2/user');
    }
  }

  /** Accepts a numeric venue id or a resy.com venue URL. */
  async venueId(venue) {
    if (/^\d+$/.test(String(venue))) return Number(venue);
    const m = String(venue).match(/cities\/([^/?#]+)\/(?:venues\/)?([^/?#]+)/);
    if (!m) throw new Error('config.venue must be a numeric id or a resy.com venue URL');
    const data = await this.request('GET', '/3/venue', { query: { url_slug: m[2], location: m[1] } });
    if (!data.id?.resy) throw new Error(`No Resy venue found for ${venue}`);
    return data.id.resy;
  }

  async find({ venueId, date, partySize }) {
    const data = await this.request('GET', '/4/find', {
      query: { lat: 0, long: 0, day: date, party_size: partySize, venue_id: venueId },
    });
    return (data.results?.venues ?? []).flatMap((v) => v.slots ?? []).map((s) => ({
      token: s.config.token,
      type: s.config.type ?? '',
      start: s.date.start, // "YYYY-MM-DD HH:MM:SS", restaurant local time
    }));
  }

  async bookToken(slot, { date, partySize }) {
    const data = await this.request('GET', '/3/details', {
      query: { config_id: slot.token, day: date, party_size: partySize },
    });
    if (!data.book_token?.value) throw new ResyError('Details returned no book token');
    return data.book_token.value;
  }

  book(bookToken, paymentId) {
    const form = { book_token: bookToken, source_id: 'resy.com-venue-details' };
    if (paymentId) form.struct_payment_method = JSON.stringify({ id: paymentId });
    return this.request('POST', '/3/book', { form, timeoutMs: 15000 });
  }
}

export function defaultPaymentId(user) {
  const methods = user.payment_methods ?? [];
  return (methods.find((m) => m.is_default) ?? methods[0])?.id ?? user.payment_method_id;
}
