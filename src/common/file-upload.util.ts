import { BadRequestException } from '@nestjs/common';
import { extname } from 'path';
import { randomBytes } from 'crypto';

// Whitelist of allowed MIME types for WhatsApp Wiz media
export const ALLOWED_MIME_TYPES = new Set([
  // Images
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  // Audio
  'audio/aac',
  'audio/mp4',
  'audio/mpeg',
  'audio/amr',
  'audio/ogg',
  'audio/wav',
  // Video
  'video/mp4',
  'video/3gpp',
  // Documents
  'application/pdf',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/msword',
  'application/vnd.ms-excel',
  'text/plain',
]);

// Whitelist of allowed file extensions
export const ALLOWED_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.aac',
  '.m4a',
  '.mp3',
  '.amr',
  '.ogg',
  '.wav',
  '.mp4',
  '.3gp',
  '.pdf',
  '.csv',
  '.docx',
  '.xlsx',
  '.doc',
  '.xls',
  '.txt',
]);

export interface UploadedFileType {
  originalname: string;
  mimetype: string;
  size?: number;
  filename?: string;
}

/**
 * Multer file filter to block dangerous files (HTML, SVG, EXE, JS, PHP) and enforce whitelist
 */
export function secureFileFilter(
  _req: any,
  file: UploadedFileType,
  callback: (error: Error | null, acceptFile: boolean) => void,
) {
  const ext = extname(file.originalname || '').toLowerCase();
  const mime = (file.mimetype || '').toLowerCase();

  // Explicitly block high-risk executable, script, or markup extensions
  const dangerousExtensions = [
    '.html',
    '.htm',
    '.svg',
    '.exe',
    '.bat',
    '.cmd',
    '.sh',
    '.php',
    '.js',
    '.ts',
    '.vbs',
    '.py',
    '.jar',
  ];
  if (
    dangerousExtensions.includes(ext) ||
    mime.includes('html') ||
    mime.includes('javascript') ||
    mime.includes('svg')
  ) {
    return callback(
      new BadRequestException(
        `File extension "${ext || mime}" is prohibited for security reasons.`,
      ),
      false,
    );
  }

  if (!ALLOWED_EXTENSIONS.has(ext) || !ALLOWED_MIME_TYPES.has(mime)) {
    return callback(
      new BadRequestException(
        `Unsupported file type (${ext || mime}). Only standard images, documents, audio, and video files are permitted.`,
      ),
      false,
    );
  }

  callback(null, true);
}

/**
 * Dedicated CSV filter for contact imports
 */
export function secureCsvFilter(
  _req: any,
  file: UploadedFileType,
  callback: (error: Error | null, acceptFile: boolean) => void,
) {
  const ext = extname(file.originalname || '').toLowerCase();
  const mime = (file.mimetype || '').toLowerCase();

  if (ext !== '.csv') {
    return callback(
      new BadRequestException('Only .csv files are permitted for contact import.'),
      false,
    );
  }

  const allowedCsvMimes = [
    'text/csv',
    'text/plain',
    'application/vnd.ms-excel',
    'application/csv',
    'application/octet-stream',
  ];
  if (!allowedCsvMimes.includes(mime)) {
    return callback(new BadRequestException('Invalid CSV MIME type.'), false);
  }

  callback(null, true);
}

/**
 * Generate cryptographically unguessable, safe filenames preventing path traversal or enumeration
 */
export function generateSafeFilename(file: UploadedFileType): string {
  const ext = extname(file.originalname || '').toLowerCase();
  const safeExt = ALLOWED_EXTENSIONS.has(ext) ? ext : '.bin';
  // 32-character cryptographically secure hex token gives 128-bit unguessable randomness
  const secureRandomToken = randomBytes(16).toString('hex');
  return `${Date.now()}-${secureRandomToken}${safeExt}`;
}
