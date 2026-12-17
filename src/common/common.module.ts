import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { RolesGuard } from './guards/roles.guard';
import { CryptoService } from './crypto.service';

@Global()
@Module({
  providers: [PrismaService, JwtAuthGuard, RolesGuard, CryptoService],
  exports: [PrismaService, JwtAuthGuard, RolesGuard, CryptoService],
})
export class CommonModule {}
