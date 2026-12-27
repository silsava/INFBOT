/**
 * Song Downloader - Download audio from YouTube
 */

const axios = require('axios');
const yts = require('yt-search');
const APIs = require('../../utils/api');
const { toAudio } = require('../../utils/converter');
const { knightDownload, getMediaApiConfig, UA } = require('../../utils/mediaApi');

const YT_ID = /(?:youtube\.com\/(?:watch\?.*?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i;

function extractYouTubeId(input) {
  const text = String(input || '').trim();
  const match = text.match(YT_ID);
  if (match?.[1]) return match[1];
  return /^[a-zA-Z0-9_-]{11}$/.test(text) ? text : null;
}

function toYouTubeUrl(input) {
  const id = extractYouTubeId(input);
  return id ? `https://www.youtube.com/watch?v=${id}` : String(input || '').trim();
}

async function resolveVideo(query) {
  const id = extractYouTubeId(query);
  if (id) {
    try {
      const info = await yts({ videoId: id });
      if (info?.title) {
        return {
          url: info.url || `https://www.youtube.com/watch?v=${id}`,
          title: info.title,
          thumbnail: info.thumbnail || info.image || null,
          timestamp: info.timestamp || info.duration?.timestamp || '',
        };
      }
    } catch (_) {}
  } else {
    const search = await yts(query);
    if (search?.videos?.length) return search.videos[0];
  }

  return id ? {
    url: `https://www.youtube.com/watch?v=${id}`,
    title: 'YouTube Audio',
    thumbnail: null,
    timestamp: '',
  } : null;
}

async function fetchBuffer(url, referer) {
  if (!/^https?:\/\//i.test(url || '')) throw new Error('Invalid download URL');
  const response = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 120000,
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
    validateStatus: status => status >= 200 && status < 400,
    headers: {
      'User-Agent': UA,
      Accept: '*/*',
      ...(referer ? { Referer: referer } : {}),
    },
  });
  const buffer = Buffer.from(response.data);
  if (!buffer.length) throw new Error('Empty audio response');
  return buffer;
}

function detectFormat(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer.toString('ascii', 4, 8) === 'ftyp') return { name: 'M4A/MP4', ext: 'm4a' };
  if (buffer.toString('ascii', 0, 3) === 'ID3' ||
      (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return { name: 'MP3', ext: 'mp3' };
  if (buffer.toString('ascii', 0, 4) === 'OggS') return { name: 'OGG/Opus', ext: 'ogg' };
  if (buffer.toString('ascii', 0, 4) === 'RIFF') return { name: 'WAV', ext: 'wav' };
  if (buffer.readUInt32BE(0) === 0x1a45dfa3) return { name: 'WebM', ext: 'webm' };
  return null;
}

async function tryKnight(url) {
  const { base } = getMediaApiConfig();
  if (!base) throw new Error('Knight API not configured');
  const result = await knightDownload('/api/download/ytaudio', {
    format: '128kbps',
    url: toYouTubeUrl(url),
  }, { timeout: 180000, attemptsPerBase: 2 });
  return { ...result, base };
}

async function tryPrince(url) {
  const { prince, princeKey } = getMediaApiConfig();
  if (!prince) throw new Error('Prince API not configured');
  const endpoint = new URL('/api/download/ytmp3', prince);
  endpoint.searchParams.set('apikey', princeKey);
  endpoint.searchParams.set('url', toYouTubeUrl(url));
  const { data, status } = await axios.get(endpoint.toString(), {
    timeout: 120000,
    validateStatus: () => true,
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  });
  if (status >= 400 || data?.success === false) throw new Error(data?.message || `HTTP ${status}`);
  const result = data?.result || data;
  const download = result?.downloadUrl || result?.download || result?.dl_url || result?.dl;
  if (!download) throw new Error('Prince API returned no download URL');
  return { download, title: result?.title, thumbnail: result?.thumbnail };
}

async function tryHector(url) {
  const { data, status } = await axios.get(
    'https://yt-dl.officialhectormanuel.workers.dev',
    {
      params: { url: toYouTubeUrl(url) },
      timeout: 90000,
      validateStatus: value => true,
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    }
  );
  if (status >= 400 || data?.status === false) throw new Error(data?.message || `HTTP ${status}`);
  if (!data?.audio) throw new Error('Hector API returned no audio URL');
  return { download: data.audio, title: data.title, thumbnail: data.thumbnail };
}

async function tryBackup(apiMethod, url) {
  const result = await apiMethod(url);
  const download = result?.download || result?.downloadUrl || result?.audio || result?.dl || result?.url;
  if (!download) throw new Error('No download URL');
  return { download, title: result?.title, thumbnail: result?.thumbnail };
}

module.exports = {
  name: 'song',
  aliases: ['play', 'music', 'yta', 'mp3'],
  category: 'media',
  description: 'Download audio from YouTube',
  usage: '.song <song name or YouTube link>',

  async execute(sock, msg, args, extra) {
    const chatId = extra?.from || msg.key.remoteJid;
    const query = args.join(' ').trim();

    if (!query) {
      return sock.sendMessage(chatId, {
        text: 'Usage: .song <song name or YouTube link>',
      }, { quoted: msg });
    }

    try {
      await extra?.react?.('🔍');
      const video = await resolveVideo(query);
      if (!video?.url) {
        await extra?.react?.('❌');
        return sock.sendMessage(chatId, { text: 'No results found.' }, { quoted: msg });
      }

      const caption = `🎵 *Downloading:* ${video.title || 'YouTube Audio'}\n⏱ Duration: ${video.timestamp || '—'}`;
      if (video.thumbnail && /^https?:\/\//i.test(video.thumbnail)) {
        try {
          await sock.sendMessage(chatId, { image: { url: video.thumbnail }, caption }, { quoted: msg });
        } catch (error) {
          console.warn('[song] Thumbnail send failed:', error.message);
          await sock.sendMessage(chatId, { text: caption }, { quoted: msg });
        }
      } else {
        await sock.sendMessage(chatId, { text: caption }, { quoted: msg });
      }

      const sources = [
        ['Knight API', () => tryKnight(video.url)],
        ['Prince API', () => tryPrince(video.url)],
        ['Hector', () => tryHector(video.url)],
        ['EliteProTech', () => tryBackup(APIs.getEliteProTechDownloadByUrl, video.url)],
        ['Yupra', () => tryBackup(APIs.getYupraDownloadByUrl, video.url)],
        ['Okatsu', () => tryBackup(APIs.getOkatsuDownloadByUrl, video.url)],
        ['Izumi', () => tryBackup(APIs.getIzumiDownloadByUrl, video.url)],
      ];

      let downloaded = null;
      let buffer = null;
      let lastError = null;

      for (const [name, method] of sources) {
        try {
          downloaded = await method();
          const url = downloaded?.download;
          if (!url || /googlevideo\.com|youtube\.com\/videoplayback/i.test(url)) {
            throw new Error('Unavailable or IP-locked download URL');
          }
          buffer = await fetchBuffer(url, downloaded.referer);
          if (!detectFormat(buffer)) throw new Error('Response is not recognized as audio');
          break;
        } catch (error) {
          lastError = `${name}: ${error.message}`;
          console.warn(`[song] ${lastError}`);
        }
      }

      if (!buffer) throw new Error(lastError || 'All download sources failed');

      const format = detectFormat(buffer);
      let finalBuffer = buffer;
      if (format?.ext !== 'mp3') {
        finalBuffer = await toAudio(buffer, format.ext);
        if (!finalBuffer?.length) throw new Error('Audio conversion returned an empty file');
      }

      const title = (downloaded.title || video.title || 'song')
        .replace(/[^\w\s-]/g, '')
        .trim() || 'song';

      await sock.sendMessage(chatId, {
        audio: finalBuffer,
        mimetype: 'audio/mpeg',
        fileName: `${title}.mp3`,
        ptt: false,
      }, { quoted: msg });
      await extra?.react?.('✅');
    } catch (error) {
      console.error('[song] Error:', error);
      await extra?.react?.('❌');
      const message = /too long|max duration|451/i.test(error.message)
        ? `❌ ${error.message}`
        : '❌ Failed to download song. Please try again later.';
      await sock.sendMessage(chatId, { text: message }, { quoted: msg });
    }
  },
};
