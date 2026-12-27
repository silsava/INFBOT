const axios = require('axios');
const config = require('../config');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

function getMediaApiConfig() {
  return {
    base: process.env.KNIGHT_API_URL || config.knightApiUrl || '',
    key: process.env.KNIGHT_API_KEY || config.knightApiKey || '',
    prince: process.env.PRINCE_API_URL || config.princeApiUrl || '',
    princeKey: process.env.PRINCE_API_KEY || config.princeApiKey || '',
  };
}

function maskKey(key) {
  const value = String(key || '');
  if (!value) return 'none';
  return value.length <= 6 ? '*'.repeat(value.length) : `${value.slice(0, 3)}***${value.slice(-3)}`;
}

async function knightDownload(endpoint, params, options = {}) {
  const { base, key } = getMediaApiConfig();
  if (!base) throw new Error('Knight API URL is not configured');

  const normalizedBase = base.replace(/\/$/, '');
  const url = new URL(endpoint.startsWith('/') ? endpoint : `/${endpoint}`, normalizedBase);
  url.searchParams.set('apikey', key);
  Object.entries(params || {}).forEach(([name, value]) => {
    if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
  });

  const attempts = options.attemptsPerBase || 2;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await axios.get(url.toString(), {
        timeout: options.timeout || 180000,
        validateStatus: () => true,
        headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*' },
      });
      if (response.status >= 400) throw new Error(`Knight API HTTP ${response.status}`);

      const data = response.data?.result || response.data?.data || response.data;
      const download = data?.download || data?.downloadUrl || data?.download_url ||
        data?.dl || data?.audio || data?.url;
      if (!download) throw new Error(response.data?.message || 'Knight API returned no download URL');

      return {
        download,
        title: data?.title,
        thumbnail: data?.thumbnail,
        base: normalizedBase,
      };
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, 1200 * attempt));
    }
  }
  throw lastError || new Error('Knight API failed');
}

module.exports = { UA, getMediaApiConfig, maskKey, knightDownload };
