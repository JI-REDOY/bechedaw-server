import { v2 as cloudinary } from 'cloudinary';
import { env } from './env.js';

export const isCloudinaryConfigured = Boolean(
  env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET,
);

if (isCloudinaryConfigured) {
  cloudinary.config({
    cloud_name: env.CLOUDINARY_CLOUD_NAME,
    api_key: env.CLOUDINARY_API_KEY,
    api_secret: env.CLOUDINARY_API_SECRET,
  });
}

export async function uploadBufferToCloudinary(
  buffer: Buffer,
  folder = 'bechedaw/listings',
  resourceType: 'image' | 'auto' = 'image',
): Promise<{ url: string; publicId: string }> {
  if (!isCloudinaryConfigured) {
    throw new Error('Cloudinary credentials are not configured in environment variables.');
  }

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: resourceType },
      (error, result) => {
        if (error || !result) return reject(error || new Error('Upload failed'));
        resolve({ url: result.secure_url, publicId: result.public_id });
      },
    );
    stream.end(buffer);
  });
}

export function getSignedCloudinaryUrl(url: string): string {
  if (!isCloudinaryConfigured || !url.includes('res.cloudinary.com/')) {
    return url;
  }

  // Matches: https://res.cloudinary.com/<cloud>/<resourceType>/upload/(v<digits>/)?<rest>
  const match = url.match(
    /res\.cloudinary\.com\/[^/]+\/(image|raw|video)\/upload\/(?:v\d+\/)?(.+)$/,
  );
  if (!match) return url;

  const resourceType = match[1] as 'image' | 'raw' | 'video';
  const rest = decodeURIComponent(match[2].split('?')[0]);

  if (resourceType === 'raw') {
    return cloudinary.utils.private_download_url(rest, '', {
      resource_type: 'raw',
      type: 'upload',
    });
  }

  const lastDot = rest.lastIndexOf('.');
  if (lastDot === -1) return url;
  const publicId = rest.slice(0, lastDot);
  const format = rest.slice(lastDot + 1).toLowerCase();

  return cloudinary.utils.private_download_url(publicId, format, {
    resource_type: resourceType,
    type: 'upload',
  });
}

/**
 * SSRF guard: user-supplied document URLs may only point at public HTTPS hosts —
 * never localhost, private networks, or cloud metadata endpoints.
 */
function assertSafeRemoteUrl(rawUrl: string) {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid document URL.');
  }
  if (parsed.protocol !== 'https:') throw new Error('Only HTTPS document URLs are allowed.');
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const blocked =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) ||
    (host.includes(':') &&
      (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')));
  if (blocked) throw new Error('Document host is not allowed.');
}

export async function proxyDocumentResponse(
  res: import('express').Response,
  rawUrl: string,
  fallbackName = 'nid-document',
) {
  const signedUrl = getSignedCloudinaryUrl(rawUrl);
  assertSafeRemoteUrl(signedUrl);
  const upstream = await fetch(signedUrl, { signal: AbortSignal.timeout(15_000) });

  if (!upstream.ok) {
    throw new Error(`Document fetch failed (${upstream.status})`);
  }

  const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
  const isPdf = contentType.includes('pdf') || rawUrl.toLowerCase().includes('.pdf');
  const ext = isPdf
    ? 'pdf'
    : contentType.includes('png')
      ? 'png'
      : contentType.includes('webp')
        ? 'webp'
        : 'jpg';

  const arrayBuffer = await upstream.arrayBuffer();
  res.setHeader('Content-Type', isPdf ? 'application/pdf' : contentType);
  res.setHeader('Content-Disposition', `inline; filename="${fallbackName}.${ext}"`);
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(Buffer.from(arrayBuffer));
}

export { cloudinary };
