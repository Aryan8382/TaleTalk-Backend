import { BadRequestException } from '@nestjs/common';
import { promises as dnsPromises } from 'dns';

/**
 * Checks whether an IP address is a private, loopback, or cloud-metadata address.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  // IPv4 Loopback
  if (/^127\./.test(ip)) return true;
  // IPv4 Zero / Broadcast
  if (ip === '0.0.0.0' || ip === '255.255.255.255') return true;
  // RFC 1918 Private networks
  if (/^10\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  // Link-local / Cloud Metadata (169.254.x.x)
  if (/^169\.254\./.test(ip)) return true;
  // Carrier-grade NAT (100.64.0.0/10)
  if (/^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./.test(ip)) return true;

  // IPv6 checks
  const lower = ip.toLowerCase();
  if (
    lower === '::1' ||
    lower === '::' ||
    lower.startsWith('fe80:') ||
    lower.startsWith('fc00:') ||
    lower.startsWith('fd00:')
  ) {
    return true;
  }

  return false;
}

// Known public dynamic DNS and wildcard rebinding domain patterns
const REBINDING_DOMAIN_SUFFIXES = [
  '.nip.io',
  '.sslip.io',
  '.xip.io',
  '.vcap.me',
  '.localtest.me',
  '.lvh.me',
  '.myip.io',
];

/**
 * Synchronously validates that a URL string has safe protocol, hostname, and port.
 */
export function validateSafeUrl(urlString: string): string {
  if (!urlString || typeof urlString !== 'string') {
    throw new BadRequestException('A valid URL must be provided');
  }

  let parsed: URL;
  try {
    parsed = new URL(urlString.trim());
  } catch {
    throw new BadRequestException('Invalid URL format');
  }

  // Only allow HTTP and HTTPS protocols
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BadRequestException(`Protocol "${parsed.protocol}" is not permitted. Only HTTP and HTTPS are allowed.`);
  }

  const hostname = parsed.hostname.toLowerCase().trim();

  // Block obvious localhost / internal hostnames
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '0.0.0.0' ||
    hostname === '::1' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.lan') ||
    hostname === 'metadata.google.internal' ||
    hostname === 'instance-data'
  ) {
    throw new BadRequestException('Webhook URL points to a prohibited internal or loopback address (SSRF Protection).');
  }

  // Block dynamic DNS rebinding domains commonly used for SSRF exploits
  if (REBINDING_DOMAIN_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    throw new BadRequestException('Webhook URL domain is prohibited (SSRF Rebinding Protection).');
  }

  // Check if hostname is an IP literal
  if (isPrivateOrReservedIp(hostname)) {
    throw new BadRequestException('Webhook URL points to a prohibited private/internal network IP (SSRF Protection).');
  }

  // Block private ports commonly used for internal services
  const port = parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80);
  const dangerousPorts = [22, 25, 3306, 5432, 6379, 27017, 9200, 11211, 2375, 2376];
  if (dangerousPorts.includes(port)) {
    throw new BadRequestException(`Port ${port} is restricted for security.`);
  }

  return parsed.toString();
}

/**
 * Asynchronously validates that a URL is safe and resolves its domain name via DNS,
 * ensuring no resolved IP address points to loopback, private RFC-1918, or cloud metadata.
 */
export function validateSafeUrlAsync(urlString: string): Promise<string> {
  const safeUrl = validateSafeUrl(urlString);
  const parsed = new URL(safeUrl);
  const hostname = parsed.hostname.toLowerCase().trim();

  // If already verified IP literal, no need for DNS resolution
  if (/^[0-9.]+$/.test(hostname) || hostname.includes(':')) {
    return Promise.resolve(safeUrl);
  }

  return dnsPromises
    .lookup(hostname, { all: true })
    .then((addresses) => {
      if (!addresses || addresses.length === 0) {
        throw new BadRequestException('Webhook hostname could not be resolved by DNS.');
      }
      for (const record of addresses) {
        if (isPrivateOrReservedIp(record.address)) {
          throw new BadRequestException(
            `Webhook hostname resolved to a prohibited private/internal IP address (${record.address}). SSRF blocked.`,
          );
        }
      }
      return safeUrl;
    })
    .catch((err) => {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException(`Webhook hostname resolution failed: ${err.message}`);
    });
}
