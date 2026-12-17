import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';

export interface EncryptedPayload {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: number;
}

/**
 * AES-256-GCM symmetric encryption service for tenant Meta access tokens
 * and webhook secrets stored at rest.
 */
@Injectable()
export class CryptoService {
  private readonly keyVersion = 1;

  constructor(private readonly config: ConfigService) {}

  private getKeyBuffer(): Buffer {
    const raw = (this.config.get<string>('META_TOKEN_ENCRYPTION_KEY') || '').trim();
    if (!raw) {
      throw new Error(
        'META_TOKEN_ENCRYPTION_KEY is not configured. Refusing to encrypt or decrypt sensitive tokens.',
      );
    }
    // Accept 64-char hex (32 bytes) or 44-char base64 (32 bytes)
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      return Buffer.from(raw, 'hex');
    }
    const b64 = Buffer.from(raw, 'base64');
    if (b64.length === 32) {
      return b64;
    }
    throw new Error(
      'META_TOKEN_ENCRYPTION_KEY must be a 32-byte key encoded as 64 hex chars or base64.',
    );
  }

  isConfigured(): boolean {
    try {
      this.getKeyBuffer();
      return true;
    } catch {
      return false;
    }
  }

  encrypt(plaintext: string): EncryptedPayload {
    if (!plaintext) {
      throw new Error('Cannot encrypt empty secret');
    }
    const key = this.getKeyBuffer();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      ciphertext: encrypted.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
      keyVersion: this.keyVersion,
    };
  }

  decrypt(payload: EncryptedPayload): string {
    const key = this.getKeyBuffer();
    const iv = Buffer.from(payload.iv, 'base64');
    const authTag = Buffer.from(payload.authTag, 'base64');
    const encrypted = Buffer.from(payload.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString('utf8');
  }
}
