import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiKeysService } from './api-keys.service';

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private apiKeys: ApiKeysService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const apiKey = request.headers['x-api-key'] || request.headers['X-Api-Key'];
    const apiSecret = request.headers['x-api-secret'] || request.headers['X-Api-Secret'];
    if (!apiKey) throw new UnauthorizedException('Missing X-Api-Key header');
    const result = await this.apiKeys.validate(
      Array.isArray(apiKey) ? apiKey[0] : apiKey,
      Array.isArray(apiSecret) ? apiSecret[0] : apiSecret,
    );
    request.user = {
      sub: 0,
      organizationId: result.organizationId,
      role: 'org_admin',
      apiKeyId: result.apiKeyId,
    };
    return true;
  }
}
