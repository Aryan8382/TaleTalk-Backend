import { Logger } from '@nestjs/common';
import {
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { transformValue } from '../common/interceptors/transform.interceptor';

@WebSocketGateway({
  cors: {
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      const rawFrontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
      const cleanFrontendUrl = rawFrontendUrl.trim().replace(/\/+$/, '');
      const allowedOrigins = [
        cleanFrontendUrl,
        `${cleanFrontendUrl}/`,
        'http://localhost:3000',
        'http://127.0.0.1:3000',
      ];
      // Allow connections with no origin (e.g. mobile apps / server-side) or matching frontend origins
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error('Cross-Origin WebSocket connection rejected'));
      }
    },
    credentials: true,
  },
  transports: ['websocket', 'polling'],
})
export class RealtimeGateway implements OnGatewayInit {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(RealtimeGateway.name);

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  afterInit(server: Server) {
    this.server = server;

    // 1. Handshake Authentication Middleware: verify JWT token before connection is established
    server.use(async (socket: Socket, next) => {
      try {
        const token =
          socket.handshake.auth?.token ||
          socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '') ||
          (socket.handshake.query?.token as string);

        if (!token) {
          return next(new Error('Authentication error: Missing token'));
        }

        const secret = this.config.get<string>('JWT_ACCESS_SECRET');
        const payload = await this.jwt.verifyAsync(token, { secret });

        if (!payload || !payload.organizationId) {
          return next(new Error('Authentication error: Invalid token payload'));
        }

        // Attach authenticated user payload to socket
        (socket as any).user = payload;
        next();
      } catch {
        return next(new Error('Authentication error: Invalid or expired token'));
      }
    });

    // 2. Connection handling with strict room binding
    server.on('connection', (socket: Socket) => {
      const user = (socket as any).user;
      if (!user || !user.organizationId) {
        socket.disconnect(true);
        return;
      }

      // Automatically join their verified organization room
      const verifiedOrgRoom = `org:${user.organizationId}`;
      socket.join(verifiedOrgRoom);
      this.logger.log(
        `Socket connected & authenticated: ${socket.id} (user #${user.sub}, org #${user.organizationId})`,
      );

      // Block Room Spoofing: only allow explicit join if organizationId matches verified JWT
      socket.on('join', (data: any) => {
        const requestedOrgId = Number(data?.organizationId);
        if (!requestedOrgId) return;

        if (user.role === 'super_admin' || requestedOrgId === Number(user.organizationId)) {
          socket.join(`org:${requestedOrgId}`);
        } else {
          this.logger.warn(
            `Security block: Socket ${socket.id} (user #${user.sub} in org #${user.organizationId}) attempted to join unauthorized room org:${requestedOrgId}`,
          );
          socket.emit('error', {
            message: 'Unauthorized: cannot join rooms outside your organization',
          });
        }
      });

      socket.on('leave', (data: any) => {
        const orgId = Number(data?.organizationId);
        if (orgId) {
          socket.leave(`org:${orgId}`);
        }
      });
    });
  }

  emitToOrg(organizationId: number, event: string, data: unknown) {
    if (!this.server) return;
    try {
      this.server.to(`org:${organizationId}`).emit(event, transformValue(data));
    } catch {
      // ignore emit errors
    }
  }
}
