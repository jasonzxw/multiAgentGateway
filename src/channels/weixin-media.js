import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DEFAULT_WORKSPACE_DIR } from '../config.js';

export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
export const DEFAULT_WEIXIN_INBOX_DIR = path.join(DATA_DIR, 'inbox', 'weixin');
export const DEFAULT_WEIXIN_DELIVERABLES_DIR = path.join(DATA_DIR, 'deliverables');
export const DEFAULT_WORKSPACE_ROOT = DEFAULT_WORKSPACE_DIR;
export const DEFAULT_LONG_REPLY_THRESHOLD = 1500;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MB safety cap
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB iLink safe upload cap
const MAX_AUTO_FILES_PER_REPLY = 5;

const IMAGE_UPLOAD_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const VIDEO_UPLOAD_EXTS = new Set(['.mp4']);
const AUTO_SEND_EXTS = new Set([
  '.md', '.txt', '.pdf', '.docx', '.doc', '.xlsx', '.xls', '.csv', '.pptx',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.zip', '.html', '.json', '.mp4',
]);
const BLOCKED_OUTBOUND_PATTERNS = [
  /(^|\/)\.env(\.|$)/i,
  /\.local\.json$/i,
  /(^|\/)\.sessions\.json$/i,
  /(^|\/)\.weixin-cursor/i,
  /(^|\/)\.system_generated(\/|$)/i,
  /transcript(_full)?\.jsonl$/i,
  /\.(pem|key|p12|jks)$/i,
];

/**
 * Normalize iLink AES-128 key across its real-world encodings:
 * 1. 32-char hex string (typical for image_item.aeskey)
 * 2. Base64 of 16 raw bytes (typical for media.aes_key)
 * 3. Base64 of a 32-char ASCII hex string (also seen in media.aes_key)
 */
export function parseIlinkAesKey(rawKey) {
  const val = String(rawKey || '').trim();
  if (!val) return null;

  // Case 1: 32-char hex string -> 16 raw bytes
  if (/^[0-9a-fA-F]{32}$/.test(val)) {
    return Buffer.from(val, 'hex');
  }

  // Case 2 & 3: Base64 encoded
  const decoded = Buffer.from(val, 'base64');
  if (decoded.length === 16) {
    return decoded;
  }
  if (decoded.length === 32) {
    const asAscii = decoded.toString('ascii');
    if (/^[0-9a-fA-F]{32}$/.test(asAscii)) {
      return Buffer.from(asAscii, 'hex');
    }
  }

  throw new Error(`无法识别的 iLink aes_key 格式（解码长度 ${decoded.length} 字节）`);
}

export function decryptAes128Ecb(ciphertext, rawKey) {
  const keyBuf = Buffer.isBuffer(rawKey) ? rawKey : parseIlinkAesKey(rawKey);
  if (!keyBuf || keyBuf.length !== 16) {
    throw new Error('AES-128-ECB 密钥必须为 16 字节');
  }
  const decipher = crypto.createDecipheriv('aes-128-ecb', keyBuf, null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encryptAes128Ecb(plaintext, rawKey) {
  const keyBuf = Buffer.isBuffer(rawKey) ? rawKey : parseIlinkAesKey(rawKey);
  const cipher = crypto.createCipheriv('aes-128-ecb', keyBuf, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function detectExtensionFromMagic(buf, fallback = '.bin') {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return fallback;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return '.gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return '.webp';
  }
  if (buf.subarray(0, 4).toString('ascii') === '%PDF') return '.pdf';
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return '.zip';
  return fallback;
}

export function sanitizeFilename(name, fallback = 'attachment') {
  const base = path.basename(String(name || '').trim()).replace(/[/\\:*?"<>|\x00-\x1f]/g, '_');
  return base || fallback;
}

export function buildCdnDownloadUrl(media, cdnBaseUrl = DEFAULT_CDN_BASE_URL) {
  if (!media || typeof media !== 'object') return '';
  if (media.full_url && /^https?:\/\//i.test(String(media.full_url).trim())) {
    return String(media.full_url).trim();
  }
  const param = String(media.encrypt_query_param || media.encrypted_query_param || '').trim();
  if (!param) return '';
  return `${cdnBaseUrl.replace(/\/+$/, '')}/download?encrypted_query_param=${encodeURIComponent(param)}`;
}

/**
 * Inspect an iLink item_list (including optional ref_msg.message_item) and extract
 * normalized media descriptors for files, images, videos, and non-transcribed audio.
 */
export function extractMediaDescriptors(msg) {
  const items = Array.isArray(msg?.item_list) ? msg.item_list : [];
  const descriptors = [];

  function inspectItem(item, fromQuote = false) {
    if (!item || typeof item !== 'object') return;

    // type 2: image_item
    if (item.type === 2 || item.image_item) {
      const img = item.image_item || {};
      const media = img.media || {};
      const aesKey = img.aeskey || media.aes_key || media.aeskey || '';
      const url = buildCdnDownloadUrl(media);
      if (url) {
        descriptors.push({
          kind: 'image',
          label: fromQuote ? '引用图片' : '图片',
          fileName: '',
          defaultExt: '.jpg',
          url,
          aesKey,
          fromQuote,
        });
      }
      return;
    }

    // type 4: file_item
    if (item.type === 4 || item.file_item) {
      const file = item.file_item || {};
      const media = file.media || {};
      const aesKey = file.aeskey || media.aes_key || media.aeskey || '';
      const url = buildCdnDownloadUrl(media);
      if (url) {
        descriptors.push({
          kind: 'file',
          label: fromQuote ? '引用文件' : '文件',
          fileName: file.file_name || file.fileName || '',
          defaultExt: '.bin',
          url,
          aesKey,
          fromQuote,
        });
      }
      return;
    }

    // type 5: video_item
    if (item.type === 5 || item.video_item) {
      const video = item.video_item || {};
      const media = video.media || {};
      const aesKey = video.aeskey || media.aes_key || media.aeskey || '';
      const url = buildCdnDownloadUrl(media);
      if (url) {
        descriptors.push({
          kind: 'video',
          label: fromQuote ? '引用视频' : '视频',
          fileName: '',
          defaultExt: '.mp4',
          url,
          aesKey,
          fromQuote,
        });
      }
      return;
    }

    // type 3: voice_item (only download audio if no ASR text is provided)
    if ((item.type === 3 || item.voice_item) && !item.voice_item?.text) {
      const voice = item.voice_item || {};
      const media = voice.media || {};
      const aesKey = voice.aeskey || media.aes_key || media.aeskey || '';
      const url = buildCdnDownloadUrl(media);
      if (url) {
        descriptors.push({
          kind: 'voice',
          label: fromQuote ? '引用语音' : '语音',
          fileName: '',
          defaultExt: '.silk',
          url,
          aesKey,
          fromQuote,
        });
      }
      return;
    }

    // Quoted attachment inside a text item's ref_msg
    if (!fromQuote && item.ref_msg?.message_item) {
      inspectItem(item.ref_msg.message_item, true);
    }
  }

  for (const item of items) {
    inspectItem(item, false);
  }
  return descriptors;
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Download and AES-128-ECB decrypt an iLink media attachment into the local workspace inbox.
 */
export async function downloadWeixinMedia(
  descriptor,
  { inboxDir = DEFAULT_WEIXIN_INBOX_DIR, fetchImpl = fetch, timeoutMs = 60_000, now = new Date() } = {},
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let rawBytes;
  try {
    const res = await fetchImpl(descriptor.url, { method: 'GET', signal: controller.signal });
    if (!res.ok) {
      throw new Error(`CDN 下载失败 (HTTP ${res.status}): ${res.statusText}`);
    }
    const arrayBuf = await res.arrayBuffer();
    rawBytes = Buffer.from(arrayBuf);
  } finally {
    clearTimeout(timer);
  }

  if (rawBytes.length === 0) {
    throw new Error('CDN 返回空文件');
  }
  if (rawBytes.length > MAX_DOWNLOAD_BYTES) {
    throw new Error(`文件过大 (${formatBytes(rawBytes.length)})，超过 50MB 安全限制`);
  }

  let plaintext = rawBytes;
  if (descriptor.aesKey) {
    plaintext = decryptAes128Ecb(rawBytes, descriptor.aesKey);
  }

  const dateFolder = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const timePrefix = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}-${crypto.randomBytes(2).toString('hex')}`;
  const targetDir = path.join(inboxDir, dateFolder);
  fs.mkdirSync(targetDir, { recursive: true });

  let safeName;
  if (descriptor.fileName) {
    safeName = sanitizeFilename(descriptor.fileName, `${descriptor.kind}${descriptor.defaultExt}`);
  } else {
    const detectedExt = detectExtensionFromMagic(plaintext, descriptor.defaultExt);
    safeName = `${descriptor.kind}${detectedExt}`;
  }

  const savedPath = path.join(targetDir, `${timePrefix}-${safeName}`);
  fs.writeFileSync(savedPath, plaintext);

  return {
    kind: descriptor.kind,
    label: descriptor.label,
    originalName: descriptor.fileName || safeName,
    savedPath,
    sizeBytes: plaintext.length,
    sizeLabel: formatBytes(plaintext.length),
  };
}

export function classifyOutboundMedia(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_UPLOAD_EXTS.has(ext)) {
    return { kind: 'image', uploadMediaType: 1, itemType: 2 };
  }
  if (VIDEO_UPLOAD_EXTS.has(ext)) {
    return { kind: 'video', uploadMediaType: 2, itemType: 5 };
  }
  return { kind: 'file', uploadMediaType: 3, itemType: 4 };
}

function isPathInside(candidatePath, rootDir) {
  if (!rootDir) return false;
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidatePath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Extract safe, existing local deliverable/media files referenced via `file://...`
 * in Antigravity's final reply so they can be automatically pushed to WeChat.
 */
export function extractOutboundLocalFiles(
  replyText,
  {
    allowedRoots = [DEFAULT_WORKSPACE_ROOT],
    inboxDir = DEFAULT_WEIXIN_INBOX_DIR,
    maxFiles = MAX_AUTO_FILES_PER_REPLY,
  } = {},
) {
  const text = String(replyText || '');
  if (!text) return [];

  const candidates = [];
  const seen = new Set();

  const tryAcceptPath = (rawPathInput) => {
    if (candidates.length >= maxFiles) return;
    let rawPath = String(rawPathInput || '').split('#')[0].split('?')[0].trim();
    if (!rawPath) return;
    try {
      rawPath = decodeURIComponent(rawPath);
    } catch {
      // Keep rawPath as-is if malformed percent-encoding
    }
    const resolved = path.resolve(rawPath);
    if (seen.has(resolved)) return;
    seen.add(resolved);

    if (BLOCKED_OUTBOUND_PATTERNS.some((re) => re.test(resolved))) return;
    if (isPathInside(resolved, inboxDir)) return;
    if (!allowedRoots.some((root) => isPathInside(resolved, root))) return;

    const ext = path.extname(resolved).toLowerCase();
    if (!AUTO_SEND_EXTS.has(ext)) return;

    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_UPLOAD_BYTES) return;
      candidates.push(resolved);
    } catch {
      return;
    }
  };

  // 1. Match markdown links `[name](file:///abs/path#L1)` and bare `file:///abs/path`
  const fileUrlRegex = /file:\/\/(\/[^\s)\]`"'<>]+)/g;
  let match;
  while ((match = fileUrlRegex.exec(text)) !== null) {
    tryAcceptPath(match[1]);
    if (candidates.length >= maxFiles) break;
  }

  // 2. Also match backtick-quoted absolute deliverable paths (e.g. Codex replies `/path/to/report.md`)
  if (candidates.length < maxFiles) {
    const backtickPathRegex = /`(\/[^`\r\n]+?\.[a-zA-Z0-9]{1,8})`/g;
    while ((match = backtickPathRegex.exec(text)) !== null) {
      tryAcceptPath(match[1]);
      if (candidates.length >= maxFiles) break;
    }
  }

  return candidates;
}

/**
 * Encrypt a local file (AES-128-ECB), request iLink CDN upload parameters via `getuploadurl`,
 * upload the ciphertext to WeChat CDN, and return the ready-to-send `item_list` entry.
 */
export async function uploadWeixinMedia(
  filePath,
  {
    baseUrl,
    botToken,
    toUserId,
    callIlinkApiFn,
    cdnBaseUrl = DEFAULT_CDN_BASE_URL,
    channelVersion = '1.0.0',
    fetchImpl = fetch,
    timeoutMs = 60_000,
  },
) {
  const resolved = path.resolve(filePath);
  const plaintext = fs.readFileSync(resolved);
  if (plaintext.length === 0) {
    throw new Error(`文件为空，无法上传: ${path.basename(resolved)}`);
  }
  if (plaintext.length > MAX_UPLOAD_BYTES) {
    throw new Error(`文件超过 25MB 限制 (${formatBytes(plaintext.length)}): ${path.basename(resolved)}`);
  }

  const mediaMeta = classifyOutboundMedia(resolved);
  const rawsize = plaintext.length;
  const rawfilemd5 = crypto.createHash('md5').update(plaintext).digest('hex');
  const aesKeyRaw = crypto.randomBytes(16);
  const aesKeyHex = aesKeyRaw.toString('hex');
  const ciphertext = encryptAes128Ecb(plaintext, aesKeyRaw);
  const filesize = ciphertext.length;
  const filekey = crypto.randomBytes(16).toString('hex');

  const uploadMeta = await callIlinkApiFn(
    {
      baseUrl,
      botToken,
      endpoint: '/ilink/bot/getuploadurl',
      method: 'POST',
      body: {
        filekey,
        media_type: mediaMeta.uploadMediaType,
        to_user_id: toUserId,
        rawsize,
        rawfilemd5,
        filesize,
        no_need_thumb: true,
        aeskey: aesKeyHex,
        base_info: { channel_version: channelVersion },
      },
      timeoutMs: 20_000,
    },
    fetchImpl,
  );

  if (uploadMeta?.ret && uploadMeta.ret !== 0) {
    throw new Error(`getuploadurl 返回错误 ret=${uploadMeta.ret} errmsg=${uploadMeta.errmsg || ''}`);
  }

  const uploadUrl = uploadMeta?.upload_full_url
    ? String(uploadMeta.upload_full_url).trim()
    : uploadMeta?.upload_param
      ? `${cdnBaseUrl.replace(/\/+$/, '')}/upload?encrypted_query_param=${encodeURIComponent(uploadMeta.upload_param)}&filekey=${encodeURIComponent(filekey)}`
      : '';

  if (!uploadUrl) {
    throw new Error(`getuploadurl 未返回有效的 upload_full_url 或 upload_param`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let encryptedParam = '';
  try {
    const cdnRes = await fetchImpl(uploadUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: ciphertext,
      signal: controller.signal,
    });
    if (!cdnRes.ok) {
      const errBody = await cdnRes.text().catch(() => '');
      throw new Error(`CDN 上传失败 (HTTP ${cdnRes.status}): ${errBody || cdnRes.statusText}`);
    }
    encryptedParam = (cdnRes.headers?.get?.('x-encrypted-param') || '').trim();
  } finally {
    clearTimeout(timer);
  }

  if (!encryptedParam) {
    throw new Error('CDN 上传成功但响应头缺少 x-encrypted-param');
  }

  const aesKeyBase64 = Buffer.from(aesKeyHex, 'utf8').toString('base64');
  const fileName = path.basename(resolved);
  const mediaObj = {
    encrypt_query_param: encryptedParam,
    aes_key: aesKeyBase64,
    encrypt_type: 1,
  };

  let item;
  if (mediaMeta.kind === 'image') {
    item = {
      type: 2,
      image_item: {
        media: mediaObj,
        mid_size: filesize,
      },
    };
  } else if (mediaMeta.kind === 'video') {
    item = {
      type: 5,
      video_item: {
        media: mediaObj,
        video_size: filesize,
      },
    };
  } else {
    item = {
      type: 4,
      file_item: {
        media: mediaObj,
        file_name: fileName,
        len: String(rawsize),
      },
    };
  }

  return {
    kind: mediaMeta.kind,
    fileName,
    rawsize,
    filesize,
    item,
  };
}

/**
 * When a WeChat reply exceeds `threshold` characters, save the full Markdown content
 * as a `.md` file deliverable and return a concise summary bubble for the chat stream.
 */
export function buildWeixinSummaryAndMarkdown(
  replyText,
  {
    threshold = DEFAULT_LONG_REPLY_THRESHOLD,
    outDir = DEFAULT_WEIXIN_DELIVERABLES_DIR,
    topic = '',
    agent = '',
    summaryMaxChars = 560,
    now = new Date(),
  } = {},
) {
  const fullText = String(replyText || '').trim();
  if (!fullText || !threshold || threshold <= 0 || fullText.length <= threshold) {
    return { folded: false, text: fullText, mdFilePath: '' };
  }

  const lines = fullText.split(/\r?\n/);
  let badgeLine = '';
  let bodyLines = lines;
  if (lines[0] && /^\[(?:AG|GPT|[^\]\n]{1,24})(?:\s*·\s*[^\]\n]{1,32})?\]$/.test(lines[0].trim())) {
    badgeLine = lines[0].trim();
    bodyLines = lines.slice(1);
  }
  const cleanBody = bodyLines.join('\n').trim();

  // Build concise mobile-friendly excerpt (prefer non-code lines first)
  const previewLines = [];
  let inCodeBlock = false;
  let charCount = 0;
  for (const rawLine of bodyLines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock || !trimmed) continue;
    if (charCount + trimmed.length > summaryMaxChars && previewLines.length >= 3) break;
    previewLines.push(trimmed);
    charCount += trimmed.length + 1;
    if (previewLines.length >= 10) break;
  }

  let excerpt = previewLines.join('\n').trim();
  if (!excerpt) {
    excerpt = cleanBody.slice(0, summaryMaxChars).trim();
  }
  if (excerpt.length > summaryMaxChars) {
    excerpt = `${excerpt.slice(0, summaryMaxChars).trim()}…`;
  }

  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const rawSlug = sanitizeFilename(
    topic || (agent === 'codex' ? 'gpt-reply' : 'reply'),
    'reply',
  ).slice(0, 24);
  const targetDir = path.join(outDir, `${yyyy}${mm}${dd}`);
  fs.mkdirSync(targetDir, { recursive: true });
  const fileName = `${hh}${mi}${ss}-${rawSlug}.md`;
  const mdFilePath = path.join(targetDir, fileName);
  fs.writeFileSync(mdFilePath, `${cleanBody || fullText}\n`, 'utf8');

  const summaryParts = [];
  if (badgeLine) summaryParts.push(badgeLine);
  summaryParts.push(excerpt);
  summaryParts.push('');
  summaryParts.push(`📄 完整内容（共 ${fullText.length} 字）已打包为附件「${fileName}」，请点开下方文件查看。`);

  return {
    folded: true,
    text: summaryParts.join('\n'),
    mdFilePath,
  };
}
