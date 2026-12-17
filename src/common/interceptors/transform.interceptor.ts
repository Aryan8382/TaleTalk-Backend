import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

export function transformValue(value: any, seen = new WeakSet<object>()): any {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Date || Buffer.isBuffer(value)) return value;
  if (Array.isArray(value)) return value.map((v) => transformValue(v, seen));
  if (typeof value === 'object') {
    if (seen.has(value)) return undefined;
    seen.add(value);
    if (typeof (value as any).toJSON === 'function') {
      return transformValue((value as any).toJSON(), seen);
    }
    const out: Record<string, any> = {};
    for (const key of Object.keys(value)) {
      out[key] = transformValue((value as Record<string, any>)[key], seen);
    }
    return out;
  }
  return value;
}

@Injectable()
export class TransformInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const res = context.switchToHttp().getResponse();
    return next.handle().pipe(
      map((data) => {
        if (res?.headersSent || data === res) {
          return data;
        }
        return transformValue(data);
      }),
    );
  }
}
